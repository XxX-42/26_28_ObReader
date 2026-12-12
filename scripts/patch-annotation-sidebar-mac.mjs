import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

function replaceOnce(source, before, after) {
  const start = source.indexOf(before);
  assert.ok(start >= 0 && source.indexOf(before, start + before.length) < 0, "Unexpected bridge fragment: " + before);
  return source.slice(0, start) + after + source.slice(start + before.length);
}

export function patchSidebar(source) {
  // Keep the rectangle and sibling Highlights as independent annotations. Only
  // their visual coverage is combined, via the page's existing glyph indexes.
  let bridge = replaceOnce(source,
    '  function annotationSentenceForRect(glyphs, box) {',
    '  function annotationGlyphsForRect(glyphs, box) {');
  bridge = replaceOnce(bridge,
    '    if (!hits.length) return null;\n    let start = 0, end = glyphs.length, quote = null;',
    '    return { hits, covered };\n  }\n\n  function annotationSentenceForRect(glyphs, box, coverage = annotationGlyphsForRect(glyphs, box)) {\n    if (!coverage?.hits.length) return null;\n    const { hits, covered } = coverage;\n    let start = 0, end = glyphs.length, quote = null;');
  bridge = replaceOnce(bridge,
    '  function groupSidebarSentenceBoxes(items) {\n',
    '  function sidebarMarkColor(item) {\n    const raw = item.editorPayload?.color;\n    const color = Array.isArray(raw) || ArrayBuffer.isView(raw) ? Array.from(raw).slice(0, 3) : null;\n    return color?.length === 3 && color.every(n => Number.isFinite(n) && n >= 0 && n <= 255)\n      ? "rgb(" + color.map(Math.round).join(", ") + ")" : item.kind === "Square" ? "#d33b30" : "#fff066";\n  }\n\n  function groupSidebarSentenceBoxes(items) {\n');
  bridge = replaceOnce(bridge,
    '    const groups = new Map();\n    for (const item of items) {\n      if (item.kind !== "Square" && item.kind !== "Highlight") continue;',
    '    const groups = new Map();\n    const rectanglePages = new Set(items.filter(item => item.kind === "Square").map(item => item.pageIndex));\n    const pageHighlights = new Map();\n    for (const item of items) {\n      if (item.kind !== "Square" && item.kind !== "Highlight") continue;');
  bridge = replaceOnce(bridge,
    '      const coords = ArrayBuffer.isView(raw) ? Array.from(raw) : Array.isArray(raw) ? raw : raw?.values;',
    '      let decoded = raw;\n      if (raw?.$type === "Float32ArrayLE") {\n        try { decoded = decodeExternalValue(raw); } catch { continue; }\n      }\n      const coords = ArrayBuffer.isView(decoded) ? Array.from(decoded) : Array.isArray(decoded) ? decoded : decoded?.values;');
  bridge = replaceOnce(bridge,
    '      const sx = bounds.width / viewport.width, sy = bounds.height / viewport.height;\n      for (let offset = 0; offset < coords.length; offset += stride) {',
    '      const sx = bounds.width / viewport.width, sy = bounds.height / viewport.height;\n      let highlights, mark;\n      if (item.kind === "Highlight" && rectanglePages.has(item.pageIndex)) {\n        highlights = pageHighlights.get(item.pageIndex);\n        if (!highlights) pageHighlights.set(item.pageIndex, highlights = new Map());\n        const editor = item.editorPayload;\n        const origin = editor?.origin ?? item.provenance;\n        const generated = ["ai", "generated"].includes(origin) || editor?.generatedBy === "montaigne-skill-annotations";\n        const priority = generated ? Number((item.level ?? editor?.level) === "focus") : 2;\n        mark = { color: sidebarMarkColor(item), priority };\n      }\n      for (let offset = 0; offset < coords.length; offset += stride) {');
  bridge = replaceOnce(bridge,
    '        const sentence = annotationSentenceForRect(glyphs, box);',
    '        const coverage = annotationGlyphsForRect(glyphs, box);\n        if (highlights) for (const index of coverage.hits) {\n          if (!highlights.has(index) || highlights.get(index).priority <= mark.priority) highlights.set(index, mark);\n        }\n        const sentence = annotationSentenceForRect(glyphs, box, coverage);');
  bridge = replaceOnce(bridge,
    '        if (!owners.has(glyphIndex)) owners.set(glyphIndex, index);',
    '        const prior = owners.get(glyphIndex);\n        if (prior === undefined || (group[index].kind === "Square" && group[prior].kind !== "Square")) owners.set(glyphIndex, index);');
  bridge = replaceOnce(bridge,
    '      const chars = [];\n      for (let i = sentence.start; i < sentence.end; i++) {',
    '      const chars = [];\n      const marks = pageHighlights.get(first.pageIndex);\n      for (let i = sentence.start; i < sentence.end; i++) {');
  const compact = '        } else chars.push({ character, owner: owners.get(i) ?? null });';
  if (bridge.includes(compact)) {
    bridge = replaceOnce(bridge, compact, '        } else {\n          chars.push({ character, owner: owners.get(i) ?? null });\n        }');
  }
  bridge = replaceOnce(bridge,
    '          chars.push({ character, owner: owners.get(i) ?? null });',
    '          const owner = owners.get(i) ?? null;\n          const part = { character, owner };\n          const mark = owner !== null && group[owner].kind === "Square" ? marks?.get(i) : null;\n          if (mark) part.rectHighlight = mark.color;\n          chars.push(part);');
  bridge = replaceOnce(bridge,
    '          chars[i].owner = chars[i - 1].owner;',
    '          chars[i].owner = chars[i - 1].owner;\n          if (chars[i - 1].rectHighlight && chars[i - 1].rectHighlight === chars[i + 1].rectHighlight) {\n            chars[i].rectHighlight = chars[i - 1].rectHighlight;\n          }');
  bridge = replaceOnce(bridge,
    '          let run = null, owner = null;\n          for (const part of item.sentenceChars) {',
    '          let run = null, owner = null, plainText = null, markRun = null, markColor = null;\n          for (const part of item.sentenceChars) {');
  bridge = replaceOnce(bridge,
    '              text.append(run);\n            }\n            run.textContent += part.character;',
    '              text.append(run);\n              plainText = null;\n              markRun = null;\n              markColor = null;\n            }\n            if (part.rectHighlight) {\n              if (!markRun || markColor !== part.rectHighlight) {\n                markColor = part.rectHighlight;\n                const mark = document.createElement("span");\n                mark.className = "pdfReaderSentenceHighlight";\n                mark.style.setProperty("--pdf-reader-sentence-color", markColor);\n                markRun = document.createTextNode("");\n                mark.append(markRun);\n                run.append(mark);\n              }\n              markRun.appendData(part.character);\n              plainText = null;\n            } else {\n              if (!plainText) run.append(plainText = document.createTextNode(""));\n              plainText.appendData(part.character);\n              markRun = null;\n              markColor = null;\n            }');
  return bridge;
}

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function manifestHash(payload) {
  const hash = createHash("sha256");
  hash.update(["pdf-web-reader-assets", payload.schema, payload.id].join("\n") + "\n");
  for (const { path, size, sha256 } of payload.files) hash.update([path, size, sha256].join("\t") + "\n");
  return hash.digest("hex");
}
export function patchPackage(source, paint) {
  const marker = "const VIEWER_ASSET_PAYLOAD = ";
  const from = source.indexOf(marker) + marker.length;
  const to = source.indexOf(";\n", from);
  assert.ok(from >= marker.length && to > from);
  const payload = JSON.parse(source.slice(from, to));
  assert.equal(manifestHash(payload), payload.contentHash);
  const chunks = payload.files.map(file => {
    const bytes = gunzipSync(Buffer.from(file.gzipBase64, "base64"));
    assert.equal(sha(bytes), file.sha256);
    assert.equal(bytes.length, file.size);
    return bytes;
  });
  if (payload.startupPack) assert.ok(gunzipSync(Buffer.from(payload.startupPack, "base64")).equals(Buffer.concat(chunks)));
  const index = payload.files.findIndex(file => file.path === "web/obsidian-bridge.js");
  assert.ok(index >= 0);
  const original = chunks[index].toString();
  const endOfPaint = original.indexOf("\n(() => {");
  assert.ok(original.startsWith("// Paint-only adapter") && original.includes("function installObReaderAnnotationPaint(") && endOfPaint > 0);
  const bridge = patchSidebar(original.slice(endOfPaint));
  const next = chunks[index] = Buffer.from(paint.trimEnd() + "\n" + bridge);
  payload.files[index].size = next.length;
  payload.files[index].sha256 = sha(next);
  payload.files[index].gzipBase64 = gzipSync(next, { level: 9 }).toString("base64");
  payload.contentHash = manifestHash(payload);
  if (payload.startupPack) payload.startupPack = gzipSync(Buffer.concat(chunks), { level: 9 }).toString("base64");
  return source.slice(0, from) + JSON.stringify(payload) + source.slice(to);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , input, output] = process.argv;
  assert.ok(input && output && input !== output, "Pass the deployed package and a new output path");
  const [bundle, paint] = await Promise.all([
    readFile(input, "utf8"),
    readFile(new URL("../viewer-adapter/annotation-paint.js", import.meta.url), "utf8"),
  ]);
  await writeFile(output, patchPackage(bundle, paint), { flag: "wx" });
}
