import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { unpackBundle } from "../scripts/patch-sidebar-english-sentences.mjs";

const main = readFileSync(new URL("../dist/pdf-web-reader/main.js", import.meta.url), "utf8");
const { payload } = unpackBundle(main);
const readAsset = asset => gunzipSync(Buffer.from(asset.gzipBase64, "base64"));
const bridge = readAsset(payload.files.find(file => file.path === "web/obsidian-bridge.js")).toString("utf8");
const start = bridge.indexOf("  function sidebarSentenceLineBreak(");
const end = bridge.indexOf("  function groupSidebarSentenceBoxes(", start);
assert.ok(start >= 0 && end > start);
const sentenceForRect = runInNewContext(bridge.slice(start, end) + "\nannotationSentenceForRect");

function readSentence(lines, target) {
  const glyphs = lines.flatMap((line, lineIndex) => Array.from(line, (character, column) => ({
    character,
    rects: [{
      left: column * 8, right: column * 8 + 8,
      top: lineIndex * 15, bottom: lineIndex * 15 + 12,
    }],
  })));
  const pageText = glyphs.map(glyph => glyph.character).join("");
  const start = pageText.indexOf(target);
  assert.ok(start >= 0, "Missing fixture target");
  const a = glyphs[start].rects[0];
  const b = glyphs[start + target.length - 1].rects[0];
  return sentenceForRect(glyphs, { left: a.left, right: b.right, top: a.top, bottom: b.bottom });
}

test("English periods delimit a full sidebar sentence around a short highlight", () => {
  const result = readSentence(["An earlier sentence. We make and keep commitments. Another sentence."], "keep commitments");
  assert.equal(result.text, "We make and keep commitments.");
  assert.equal(result.hits.length, "keepcommitments".length);
});

test("Chinese sentences retain their punctuation and exact context", () => {
  const result = readSentence(["他可以选择。主动承担责任。下一句。"], "承担责任");
  assert.equal(result.text, "主动承担责任。");
});

test("decimals, versions, titles, and dotted abbreviations do not end sentences", () => {
  const result = readSentence([
    "Introduction. Dr. Smith used v0.11.1 with the U.S. Army and measured 3.14 units. Review followed.",
  ], "measured");
  assert.equal(result.text, "Dr. Smith used v0.11.1 with the U.S. Army and measured 3.14 units.");
});

test("a sentence ending at a PDF text-layer line break retains its boundary", () => {
  const result = readSentence(["First thought.", "Second thought.", "Third thought."], "Second");
  assert.equal(result.text, "Second thought.");
});

test("English words separated by a visual wrap gain a space", () => {
  const result = readSentence(["We choose to keep", "commitments through daily practice."], "commitments");
  assert.equal(result.text, "We choose to keep commitments through daily practice.");
});

test("quotation marks stay with the completed sentence", () => {
  const result = readSentence(["He said, “We keep commitments.” Then they acted."], "keep commitments");
  assert.equal(result.text, "He said, “We keep commitments.”");
});

test("a complete English sentence can exceed the original 180-character limit", () => {
  const long = "We " + "consider the information, consult the people involved, ".repeat(4) + "and keep commitments.";
  assert.ok(long.length > 180);
  assert.equal(readSentence(["First. " + long + " Then leave."], "keep commitments").text, long);
});

test("the patched package passes the asset manifest and cold-start pack checks", () => {
  const chunks = payload.files.map(file => {
    const bytes = readAsset(file);
    assert.equal(bytes.length, file.size, file.path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256, file.path);
    return bytes;
  });
  assert.deepEqual(gunzipSync(Buffer.from(payload.startupPack, "base64")), Buffer.concat(chunks));
});
test("sidebar short highlight uses the stored phrase when geometry has one glyph drift", () => {
  const choose = runInNewContext(bridge.slice(start, end) + "\nsidebarSentenceHighlightSelection");
  const text = "As we make and keep commitments, even small commitments.";
  const glyphs = Array.from(text, character => ({ character, rects: [] }));
  const word = "keep commitments", at = text.indexOf(word);
  const drifted = Array.from({ length: word.length }, (_, i) => at + i + 1);
  const actual = Array.from(choose(glyphs, { start: 0, end: glyphs.length }, word, drifted));
  assert.equal(actual.map(i => glyphs[i].character).join(""), word);
  assert.match(bridge, /text\.style\.webkitLineClamp = "unset"/);
});
