import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const marker = "const VIEWER_ASSET_PAYLOAD = ";
const bridgePath = "web/obsidian-bridge.js";

function replaceOnce(source, before, after) {
  assert.equal(source.split(before).length, 2, "Unexpected packaged Viewer source: " + before);
  return source.replace(before, () => after);
}

export function unpackBundle(source) {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "Embedded Viewer assets are missing");
  const payloadAt = start + marker.length;
  const end = source.indexOf(";\n", payloadAt);
  assert.ok(end > payloadAt, "Embedded Viewer asset payload is incomplete");
  return { payload: JSON.parse(source.slice(payloadAt, end)), payloadAt, end };
}

function assetHash(payload) {
  const digest = createHash("sha256");
  digest.update("pdf-web-reader-assets\n" + payload.schema + "\n" + payload.id + "\n");
  for (const file of payload.files) {
    digest.update(file.path + "\t" + file.size + "\t" + file.sha256 + "\n");
  }
  return digest.digest("hex");
}

const sentenceHelpers = String.raw`
  function sidebarSentenceLineBreak(left, right) {
    const a = left?.rects?.[0], b = right?.rects?.[0];
    if (!a || !b) return false;
    return b.left < a.left && (b.top + b.bottom) / 2 > a.bottom;
  }

  function sidebarSentenceNeedsSpace(left, right) {
    return /[A-Za-z0-9,;:!?."'’”]/u.test(left?.character ?? "") &&
      /[A-Za-z0-9]/u.test(right?.character ?? "") &&
      sidebarSentenceLineBreak(left, right);
  }

  function sidebarSentenceHighlightSelection(glyphs, sentence, saved, geometricHits) {
    const target = Array.from(saved).filter(character => !/\s/u.test(character));
    if (!target.length || !geometricHits.length) return geometricHits;
    const indexes = [];
    for (let i = sentence.start; i < sentence.end; i++) {
      if (!/\s/u.test(glyphs[i].character)) indexes.push(i);
    }
    const hits = new Set(geometricHits);
    let best = null, bestOverlap = 0;
    for (let offset = 0; offset + target.length <= indexes.length; offset++) {
      if (!target.every((character, i) => glyphs[indexes[offset + i]].character === character)) continue;
      const match = indexes.slice(offset, offset + target.length);
      const overlap = match.filter(index => hits.has(index)).length;
      if (overlap > bestOverlap) {
        best = match;
        bestOverlap = overlap;
      } else if (overlap === bestOverlap) {
        best = null;
      }
    }
    if (!best) return geometricHits;
    return Array.from({ length: best.at(-1) - best[0] + 1 }, (_, index) => best[0] + index);
  }

  function sidebarSentenceEndsAt(glyphs, index) {
    const glyph = glyphs[index];
    if (!glyph) return false;
    if (/[。！？!?]/u.test(glyph.character)) return true;
    if (glyph.character !== ".") return false;

    const next = glyphs[index + 1];
    if (next?.character === ".") return false;
    if (/[\p{L}\p{N}]/u.test(next?.character ?? "") && !sidebarSentenceLineBreak(glyph, next)) {
      return false;
    }
    const preceding = glyphs.slice(Math.max(0, index - 16), index + 1)
      .map(part => part.character).join("");
    // Titles and abbreviations with dotted letters continue into the next word.
    return !/\b(?:Mr|Mrs|Ms|Dr|Prof|Rev|Jr|Sr|Fig|Figs|No|vol|pp|vs)\.$/iu.test(preceding) &&
      !/\b(?:[A-Za-z]\.){2,}$/u.test(preceding);
  }
`;

export function patchBridge(source) {
  let bridge = replaceOnce(source, "  function annotationSentenceForRect(glyphs, box) {",
    sentenceHelpers + "  function annotationSentenceForRect(glyphs, box) {");
  bridge = replaceOnce(bridge, "    const terminal = /[。！？!?]/u;\n", "");
  bridge = replaceOnce(bridge, "i > 0 && terminal.test(glyphs[i - 1].character)",
    "sidebarSentenceEndsAt(glyphs, i - 1)");
  bridge = replaceOnce(bridge, "terminal.test(ch) || /[\\n\\r]/u.test(ch)",
    "sidebarSentenceEndsAt(glyphs, i) || /[\\n\\r]/u.test(ch)");
  bridge = replaceOnce(bridge,
    '    const text = glyphs.slice(start, end).map((g) => g.character).join("").replace(/\\s+/gu, " ").trim();\n' +
    "    return text && text.length <= 180 ? { start, end, text, covered, hits } : null;",
    '    const text = glyphs.slice(start, end).map((glyph, index, line) => {\n' +
    '      const space = sidebarSentenceNeedsSpace(line[index - 1], glyph) ? " " : "";\n' +
    '      return space + glyph.character;\n' +
    '    }).join("").replace(/\\s+/gu, " ").trim();\n' +
    "    return text && text.length <= 600 ? { start, end, text, covered, hits } : null;");
  bridge = replaceOnce(bridge,
    '        } else chars.push({ character, owner: owners.get(i) ?? null });',
    '        } else {\n' +
    '          if (i > sentence.start && sidebarSentenceNeedsSpace(glyphs[i - 1], glyphs[i])) {\n' +
    '            chars.push({ character: " ", owner: null });\n' +
    '          }\n' +
    '          chars.push({ character, owner: owners.get(i) ?? null });\n' +
    '        }');
  bridge = replaceOnce(bridge,
    "          selections[i] = Array.from({ length: sentence.end - sentence.start }, (_, index) => sentence.start + index);\n        }",
    "          selections[i] = Array.from({ length: sentence.end - sentence.start }, (_, index) => sentence.start + index);\n" +
    '        } else if (typeof saved === "string") {\n' +
    "          selections[i] = sidebarSentenceHighlightSelection(glyphs, sentence, saved, selections[i]);\n" +
    "        }");
  bridge = replaceOnce(bridge, "      first.displayText = sentence.text;",
    "      first.displayText = sentence.text;\n" +
    "      first.hasSentenceContext = true;");
  bridge = replaceOnce(bridge, '        text.className = "sidebarCommentText";',
    '        text.className = "sidebarCommentText";\n' +
    '        if (item.hasSentenceContext) {\n' +
    '          text.style.maxHeight = "none";\n' +
    '          text.style.webkitLineClamp = "unset";\n' +
    '          text.style.overflow = "visible";\n' +
    '        }');
  return bridge;
}

export function patchBundle(source) {
  const { payload, payloadAt, end } = unpackBundle(source);
  assert.equal(payload.contentHash, assetHash(payload), "Asset manifest hash mismatch");
  assert.equal(payload.files.filter(file => file.path === bridgePath).length, 1, "Expected one Viewer bridge");
  const chunks = payload.files.map(file => {
    const bytes = gunzipSync(Buffer.from(file.gzipBase64, "base64"), {
      maxOutputLength: Math.max(file.size, 1),
    });
    assert.equal(bytes.length, file.size, "Asset size mismatch: " + file.path);
    assert.equal(sha256(bytes), file.sha256, "Asset hash mismatch: " + file.path);
    if (file.path !== bridgePath) return bytes;
    const updated = Buffer.from(patchBridge(bytes.toString("utf8")), "utf8");
    file.size = updated.length;
    file.sha256 = sha256(updated);
    file.gzipBase64 = gzipSync(updated, { level: 9 }).toString("base64");
    return updated;
  });
  payload.contentHash = assetHash(payload);
  // Windows cold start requires the aggregate to contain exactly the verified files.
  payload.startupPack = gzipSync(Buffer.concat(chunks), { level: 9 }).toString("base64");
  return source.slice(0, payloadAt) + JSON.stringify(payload) + source.slice(end);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , from, to] = process.argv;
  assert.ok(from && to, "Usage: node scripts/patch-sidebar-english-sentences.mjs INPUT OUTPUT");
  await writeFile(to, patchBundle(await readFile(from, "utf8")));
}
