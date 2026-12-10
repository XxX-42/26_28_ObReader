import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const method = "  bindViewerHostHotkeys(iframe) {";
const frameLoad = "  onIframeLoad(iframe) {\n    if (this.iframe !== iframe) return;";
const hook = "    this.bindViewerHostHotkeys(iframe);";

export function addPackagedReaderHotkeys(bundle, source) {
  assert.ok(!bundle.includes(method), "Reader hotkeys are already in this package");
  assert.equal(bundle.split(frameLoad).length, 2, "Expected one packaged iframe-load handler");
  const start = source.indexOf(method);
  const end = source.indexOf(frameLoad, start);
  assert.ok(start >= 0 && end > start && source.includes(frameLoad + "\n" + hook), "Reader hotkey source is incomplete");
  return bundle.replace(frameLoad, () => source.slice(start, end) + frameLoad + "\n" + hook);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , input, output] = process.argv;
  assert.ok(input && output && resolve(input) !== resolve(output), "Pass the source package and a new output path");
  const [bundle, source] = await Promise.all([
    readFile(input, "utf8"), readFile(new URL("../plugin/main.js", import.meta.url), "utf8"),
  ]);
  await writeFile(output, addPackagedReaderHotkeys(bundle, source), { flag: "wx" });
}
