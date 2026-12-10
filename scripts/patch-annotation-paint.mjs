import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const marker = "const VIEWER_ASSET_PAYLOAD = ";

function updateOnce(source, before, after) {
  assert.equal(source.split(before).length, 2, "Unexpected Viewer bridge: " + before);
  return source.replace(before, () => after);
}

export function patchBridge(source, paint) {
  assert.ok(!source.includes("function installObReaderAnnotationPaint("), "Render patch is already installed");
  let bridge = updateOnce(source, "    state.externalAnnotationRows = merged;",
    "    state.externalAnnotationRows = merged;\n    state.annotationPaint?.remember(value?.annotations ?? []);");
  bridge = updateOnce(bridge, "    state.app = app;",
    "    state.app = app;\n    state.annotationPaint?.schedule();");
  bridge = updateOnce(bridge, "  function dispose() {",
    "  function dispose() {\n    state.annotationPaint?.dispose();");
  bridge = updateOnce(bridge, '  window.addEventListener("keydown", onReadOnlyHotkey, true);',
    `  state.annotationPaint = installObReaderAnnotationPaint({
    getApp: () => state.app,
    getDocumentId: () => state.activeDocumentId,
    getAnnotationId: id => state.annotationUuidByRuntimeId.get(id),
  });
  window.addEventListener("keydown", onReadOnlyHotkey, true);`);
  return paint + "\n" + bridge;
}

function manifestHash(payload) {
  const hash = createHash("sha256");
  hash.update(`pdf-web-reader-assets\n${payload.schema}\n${payload.id}\n`);
  for (const { path, size, sha256 } of payload.files) hash.update(`${path}\t${size}\t${sha256}\n`);
  return hash.digest("hex");
}

export function patchBundle(source, paint, css) {
  const offset = source.indexOf(marker);
  assert.ok(offset >= 0, "Viewer asset payload is missing");
  const start = offset + marker.length;
  const end = source.indexOf(";\n", start);
  assert.ok(end > start, "Viewer asset payload is incomplete");
  const payload = JSON.parse(source.slice(start, end));
  assert.equal(manifestHash(payload), payload.contentHash);
  const edits = new Map([
    ["web/obsidian-bridge.js", source => patchBridge(source, paint)],
    ["web/bridge.css", source => source + "\n" + css],
  ]);
  const original = payload.files.map(file => {
    const bytes = gunzipSync(Buffer.from(file.gzipBase64, "base64"), { maxOutputLength: Math.max(1, file.size) });
    assert.equal(bytes.length, file.size, file.path);
    assert.equal(sha256(bytes), file.sha256, file.path);
    return bytes;
  });
  if (payload.startupPack) {
    const previous = Buffer.concat(original);
    assert.ok(gunzipSync(Buffer.from(payload.startupPack, "base64"), {
      maxOutputLength: previous.length,
    }).equals(previous), "Previous startup pack differs from the asset manifest");
  }
  const chunks = payload.files.map((file, index) => {
    const change = edits.get(file.path);
    if (!change) return original[index];
    edits.delete(file.path);
    const bytes = Buffer.from(change(original[index].toString("utf8")));
    file.size = bytes.length;
    file.sha256 = sha256(bytes);
    file.gzipBase64 = gzipSync(bytes, { level: 9 }).toString("base64");
    return bytes;
  });
  assert.equal(edits.size, 0, "Required Viewer assets are missing");
  payload.contentHash = manifestHash(payload);
  if (payload.startupPack) {
    const combined = Buffer.concat(chunks);
    payload.startupPack = gzipSync(combined, { level: 9 }).toString("base64");
    assert.ok(gunzipSync(Buffer.from(payload.startupPack, "base64")).equals(combined));
  }
  return source.slice(0, start) + JSON.stringify(payload) + source.slice(end);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , input, output] = process.argv;
  assert.ok(input && output && input !== output, "Pass the source main.js and a new output path");
  const [old, paint, stylesheet] = await Promise.all([
    readFile(input, "utf8"),
    readFile(new URL("../viewer-adapter/annotation-paint.js", import.meta.url), "utf8"),
    readFile(new URL("../viewer-adapter/bridge.css", import.meta.url), "utf8"),
  ]);
  const cssAt = stylesheet.indexOf("/* The native editor remains the hit target");
  assert.ok(cssAt >= 0, "Render CSS block is missing");
  await writeFile(output, patchBundle(old, paint, stylesheet.slice(cssAt)), { flag: "wx" });
}
