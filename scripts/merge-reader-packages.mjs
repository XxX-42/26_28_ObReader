import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const assetMarker = "const VIEWER_ASSET_PAYLOAD = ";
const startupStart = "          const memoryStartup = rootMissing && options.memoryStartup && options.onStartupReady;";
const startupEnd = "          for (let group = 0; group < groups.length; group += 1) {";
const staticVocabularyId = "ensureResource(this.app.vault.adapter.getBasePath(), 'pdf-web-reader', id)";
const manifestVocabularyId = "ensureResource(this.app.vault.adapter.getBasePath(), this.manifest.id, id)";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function verifyPayload(payload) {
  const hash = createHash("sha256");
  hash.update(`pdf-web-reader-assets\n${payload.schema}\n${payload.id}\n`);
  const chunks = payload.files.map(file => {
    const bytes = gunzipSync(Buffer.from(file.gzipBase64, "base64"), { maxOutputLength: Math.max(1, file.size) });
    assert.equal(bytes.length, file.size, file.path);
    assert.equal(sha256(bytes), file.sha256, file.path);
    hash.update(`${file.path}\t${file.size}\t${file.sha256}\n`);
    return bytes;
  });
  assert.equal(hash.digest("hex"), payload.contentHash, "Incorrect viewer manifest digest");
  const unpacked = Buffer.concat(chunks);
  const aggregate = gunzipSync(Buffer.from(payload.startupPack, "base64"), { maxOutputLength: unpacked.length });
  assert.ok(aggregate.equals(unpacked), "Startup pack does not match individual viewer assets");
}

function splitBundle(source) {
  const marker = source.indexOf(assetMarker);
  assert.ok(marker >= 0, "Missing embedded viewer assets");
  const start = marker + assetMarker.length;
  const end = source.indexOf(";\n", start);
  assert.ok(end > start, "Incomplete embedded viewer assets");
  const payload = source.slice(start, end);
  verifyPayload(JSON.parse(payload));
  const host = source.slice(0, start) + source.slice(end);
  const from = host.indexOf(startupStart);
  const to = host.indexOf(startupEnd, from);
  assert.ok(from >= 0 && to > from, "Expected startup runtime was not found");
  return { host, payload, startup: host.slice(from, to) };
}

export function mergeReaderPackages(productionSource, testSource) {
  const production = splitBundle(productionSource);
  const test = splitBundle(testSource);
  assert.ok(production.startup.includes("if (!startupPackReady)"), "Production runtime has no per-file startup fallback");

  // Keep the deployed host identity and storage paths for each vault. Check
  // the surrounding code before transplanting the verified startup runtime.
  const commonProductionHost = production.host.replace(production.startup, startupStart)
    .replaceAll("a2-montaigne-reader", "pdf-web-reader").replace(manifestVocabularyId, staticVocabularyId);
  const commonTestHost = test.host.replace(test.startup, startupStart).replace(manifestVocabularyId, staticVocabularyId);
  assert.equal(sha256(commonProductionHost), sha256(commonTestHost), "Reader hosts differ outside the known startup and identity changes");

  const testHost = test.host.replace(test.startup, production.startup).replace(staticVocabularyId, manifestVocabularyId);
  const withAssets = host => {
    const offset = host.indexOf(assetMarker) + assetMarker.length;
    const merged = host.slice(0, offset) + test.payload + host.slice(offset);
    assert.equal(splitBundle(merged).payload, test.payload, "Merged bundle did not preserve the viewer assets");
    return merged;
  };
  return { production: withAssets(production.host), test: withAssets(testHost) };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  assert.equal(args.length, 4, "Pass production main.js, test main.js, and two new output paths");
  const [productionPath, testPath, productionOutput, testOutput] = args.map(p => resolve(p));
  assert.equal(new Set([productionPath, testPath, productionOutput, testOutput].map(p => process.platform === "win32" ? p.toLowerCase() : p)).size,
    4, "Source and destination files must be distinct");
  const [production, test] = await Promise.all([readFile(productionPath, "utf8"), readFile(testPath, "utf8")]);
  const merged = mergeReaderPackages(production, test);
  await writeFile(productionOutput, merged.production, { flag: "wx" });
  await writeFile(testOutput, merged.test, { flag: "wx" });
}
