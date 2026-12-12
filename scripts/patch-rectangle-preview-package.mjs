import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [input, output] = process.argv.slice(2).map(path => resolve(path));
assert.ok(input && output && input !== output, 'Pass the deployed main.js and a distinct output file');
const [bundle, host, rectangle] = await Promise.all([
  readFile(input, 'utf8'),
  readFile(new URL('../plugin/main.js', import.meta.url), 'utf8'),
  readFile(new URL('../plugin/rectangle-embed.cjs', import.meta.url), 'utf8'),
]);

function replaceOnce(text, before, after) {
  const index = text.indexOf(before);
  assert.ok(index >= 0 && text.indexOf(before, index + before.length) === -1, 'Missing or ambiguous marker: ' + before);
  return text.slice(0, index) + after + text.slice(index + before.length);
}

function between(text, start, end) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, 'Missing bundle section: ' + start);
  return text.slice(from, to);
}

// The release in the vault also contains a separately integrated reader skill
// and packed viewer payload. Preserve them and replace just this host module.
const dependency = "require('./reader-anchor-store.cjs')";
const moduleBody = replaceOnce(rectangle, dependency, 'require_reader_anchor_store()');
const moduleStart = '  // plugin/region-image-cache.cjs\n';
const moduleEnd = '  return require_rectangle_embed();';
assert.ok(bundle.includes('const diskCache = createRegionImageCache('), 'Expected the unpatched region module');
const body = moduleBody.trimEnd().split('\n').map(line => line ? '      ' + line : '').join('\n');
const factory = [
  '  // plugin/rectangle-embed.cjs',
  '  var require_rectangle_embed = __commonJS({',
  '    "plugin/rectangle-embed.cjs"(exports, module) {',
  body,
  '    }',
  '  });',
  '',
].join('\n');
let next = replaceOnce(bundle, between(bundle, moduleStart, moduleEnd), factory);

const routeStart = '  async resolveReaderLinkDocument(';
const routeEnd = '  async resolveReaderLinkFallback(';
assert.ok(between(bundle, routeStart, routeEnd).includes('const snapshot = await this.annotationHost.store.readDocument(document, { readOnly: true });'));
next = replaceOnce(next, between(bundle, routeStart, routeEnd), between(host, routeStart, routeEnd));
next = replaceOnce(next, 'createRectangleEmbeds({ plugin: this, Component,', 'createRectangleEmbeds({ plugin: this, Component, isMobile: Platform.isMobile,');
const saveStart = '      const changedIds = Array.isArray(message.operations)';
const saveEnd = '\n    } catch (error) {';
const saveHook = between(next, saveStart, saveEnd);
assert.ok(saveHook.includes('this.plugin.rectangleEmbeds?.invalidate(request.file.path, changedIds);'));
next = replaceOnce(next, saveHook, '      this.plugin.rectangleEmbeds?.invalidate(request.file.path);');
const prepare = between(next, '        if(currentRegion() && this.rectangleEmbeds?.prepare)', '        if (currentRegion()) await this.copyReaderText(output);');
next = replaceOnce(next, prepare, '');
assert.ok(!next.includes('obreader-cropped-regions-v1'));
const assetStart = 'const VIEWER_ASSET_PAYLOAD = ';
const assetEnd = ';\n';
assert.equal(between(next, assetStart, assetEnd), between(bundle, assetStart, assetEnd));
await writeFile(output, next, { flag: 'wx' });
