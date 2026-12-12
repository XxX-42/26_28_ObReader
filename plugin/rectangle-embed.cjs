/* Copyright 2026 XxX-42 and contributors; SPDX-License-Identifier: Apache-2.0 */
'use strict';
const { parseReaderLinkFragment } = require('./reader-anchor-store.cjs');
const MAX_PIXELS = 2_000_000;
const MIB = 1024 * 1024;
const canceled = () => new Error('区域渲染已取消。');

function squareRegion(row) {
  const editor = row?.payload?.editor;
  const rect = editor?.rect;
  if (row?.deleted === true || row?.kind !== 'Square') return null;
  if (!Number.isSafeInteger(row.pageIndex) || row.pageIndex < 0 ||
      !Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) {
    throw new Error('矩形区域坐标无效。');
  }
  const normalized = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]),
    Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
  if (normalized[2] <= normalized[0] || normalized[3] <= normalized[1]) throw new Error('矩形区域为空。');
  return { uuid: row.uuid, pageIndex: row.pageIndex, rect: normalized };
}

function cropViewport(page, rect, pixelRatio = 1, maxPixels = MAX_PIXELS) {
  const [left, bottom, right, top] = page.view;
  const bounded = [Math.max(left, rect[0]), Math.max(bottom, rect[1]),
    Math.min(right, rect[2]), Math.min(top, rect[3])];
  if (bounded[2] <= bounded[0] || bounded[3] <= bounded[1]) throw new Error('矩形区域不在页面内。');
  let viewport = page.getViewport({ scale: 1 });
  const unit = viewport.convertToViewportRectangle(bounded);
  const width = Math.abs(unit[2] - unit[0]), height = Math.abs(unit[3] - unit[1]);
  if (!(width > 0 && height > 0)) throw new Error('区域渲染已取消。');
  // Account for integer rounding and the per-axis canvas limit on mobile.
  const limit = Math.max(1, Math.min(MAX_PIXELS, Math.floor(maxPixels)));
  const maxEdge = Math.min(4096, limit);
  const ideal = Math.min(Math.max(1, Math.min(2, pixelRatio)) * 3,
    Math.sqrt(limit / (width * height)), maxEdge / Math.max(width, height));
  let scale = ideal;
  if (Math.max(1, Math.ceil(width * scale)) * Math.max(1, Math.ceil(height * scale)) > limit) {
    let low = 0, high = scale;
    for (let step = 0; step < 20; step++) {
      const mid = (low + high) / 2;
      if (Math.max(1, Math.ceil(width * mid)) * Math.max(1, Math.ceil(height * mid)) <= limit) low = mid;
      else high = mid;
    }
    scale = low;
  }
  viewport = page.getViewport({ scale });
  const box = viewport.convertToViewportRectangle(bounded);
  return { viewport, x: Math.min(box[0], box[2]), y: Math.min(box[1], box[3]),
    width: Math.max(1, Math.ceil(width * scale)),
    height: Math.max(1, Math.ceil(height * scale)), cssWidth: width };
}

// Snapshots preserve typed-array tags rather than exposing live editor data.
function storedFloats(value) {
  if (Array.isArray(value) || (ArrayBuffer.isView(value) && Number.isInteger(value.length))) return value;
  if (value?.$type === 'Float32Array' && Array.isArray(value.values)) return value.values;
  if (value?.$type !== 'Float32ArrayLE' || !Number.isSafeInteger(value.length) ||
      value.length <= 0 || typeof value.base64 !== 'string') return [];
  let raw;
  try { raw = atob(value.base64); }
  catch { return []; }
  if (raw.length !== value.length * 4) return [];
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return Float32Array.from({ length: value.length }, (_, index) => view.getFloat32(index * 4, true));
}

// PDF.js highlight quads are stored in text order: top left/right, then
// bottom left/right. Keep each quad as a polygon across crop/rotation changes.
function regionHighlights(rows, rect) {
  const result = [];
  for (const row of rows || []) {
    const editor = row?.payload?.editor;
    if (row?.deleted || row?.kind !== 'Highlight' || !editor) continue;
    const { opacity = 1 } = editor;
    const quadPoints = storedFloats(editor.quadPoints);
    if (quadPoints.length % 8 || opacity <= 0 || opacity > 1 || !Number.isFinite(opacity)) continue;
    const polygons = [];
    for (let i = 0; i < quadPoints.length; i += 8) {
      const quad = Array.from(quadPoints.slice(i, i + 8));
      if (!quad.every(Number.isFinite)) continue;
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      if (Math.max(...xs) <= rect[0] || Math.min(...xs) >= rect[2] ||
          Math.max(...ys) <= rect[1] || Math.min(...ys) >= rect[3]) continue;
      polygons.push([quad[0], quad[1], quad[2], quad[3], quad[6], quad[7], quad[4], quad[5]]);
    }
    if (!polygons.length) continue;
    const color = editor.color ?? [255, 255, 0];
    const rgb = Array.from(color.$type === 'Uint8ClampedArray' ? color.values || [] : color);
    if (rgb.length !== 3 || !rgb.every(channel => Number.isFinite(channel) && channel >= 0 && channel <= 255)) continue;
    const origin = row.origin ?? editor.origin ?? row.provenance;
    const generated = origin === 'ai' || origin === 'generated' ||
      editor.generatedBy === 'montaigne-skill-annotations';
    const priority = generated ? Number((row.level ?? editor.level) === 'focus') : 2;
    result.push({ color: 'rgb(' + rgb.join(',') + ')', opacity, priority, polygons });
  }
  return result;
}

function paintHighlights(canvas, crop, highlights, document) {
  if (!highlights.length) return;
  const groups = new Map();
  for (const { color, opacity, priority, polygons } of highlights) {
    const key = JSON.stringify([priority, color, opacity]);
    const group = groups.get(key) || { color, opacity, priority, polygons: [] };
    for (const polygon of polygons) group.polygons.push(polygon);
    // Last occurrence wins between differently colored groups of equal priority.
    groups.delete(key);
    groups.set(key, group);
  }
  const layers = [...groups.values()].sort((a, b) => a.priority - b.priority);
  const ctx = canvas.getContext('2d');
  const mask = document.createElement('canvas');
  mask.width = crop.width; mask.height = crop.height;
  const paint = mask.getContext('2d');
  function fillPolygons(polygons) {
    // Each quad is filled opaquely before group opacity is applied. This also
    // avoids a hole when a malformed PDF stores quads with different winding.
    for (const polygon of polygons) {
      paint.beginPath();
      for (let i = 0; i < polygon.length; i += 2) {
        const [x, y] = crop.viewport.convertToViewportPoint(polygon[i], polygon[i + 1]);
        if (i === 0) paint.moveTo(x - crop.x, y - crop.y);
        else paint.lineTo(x - crop.x, y - crop.y);
      }
      paint.closePath();
      paint.fill();
    }
  }
  ctx.save();
  try {
    ctx.globalCompositeOperation = 'multiply';
    for (const [index, layer] of layers.entries()) {
      paint.clearRect(0, 0, crop.width, crop.height);
      paint.globalCompositeOperation = 'source-over';
      paint.fillStyle = layer.color;
      fillPolygons(layer.polygons);
      paint.globalCompositeOperation = 'destination-out';
      for (const higher of layers.slice(index + 1)) fillPolygons(higher.polygons);
      ctx.globalAlpha = layer.opacity;
      ctx.drawImage(mask, 0, 0);
    }
  } finally {
    ctx.restore();
    mask.width = mask.height = 0;
  }
}

async function renderRegion(page, rect, { document, pixelRatio = 1, maxPixels, highlights = [], signal, onTask = () => {} }) {
  if (signal?.aborted) throw canceled();
  const crop = cropViewport(page, rect, pixelRatio, maxPixels);
  const Offscreen = document.defaultView?.OffscreenCanvas;
  const canvas = typeof Offscreen?.prototype?.convertToBlob === 'function'
    ? new Offscreen(crop.width, crop.height) : document.createElement('canvas');
  canvas.width = crop.width; canvas.height = crop.height;
  let task;
  const cancel = () => task?.cancel();
  try {
    task = page.render({ canvasContext: canvas.getContext('2d'), viewport: crop.viewport,
      transform: [1, 0, 0, 1, -crop.x, -crop.y], annotationMode: 0, background: 'rgb(255,255,255)' });
    onTask(task);
    signal?.addEventListener('abort', cancel, { once: true });
    await task.promise;
    if (signal?.aborted) throw canceled();
    paintHighlights(canvas, crop, highlights, document);
    const blob = typeof canvas.convertToBlob === 'function' ? await canvas.convertToBlob({ type: 'image/png' })
      : await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('无法生成区域图片。')), 'image/png'));
    return { blob, cssWidth: crop.cssWidth, width: crop.width, height: crop.height };
  } finally {
    signal?.removeEventListener('abort', cancel); onTask(null); canvas.width = canvas.height = 0;
  }
}

async function cropRenderedPage(page, rect, rendered, { document, pixelRatio = 1, maxPixels, highlights = [], signal }) {
  if (!rendered?.canvas || !rendered.viewport || rendered.viewport.rotation !== page.getViewport({ scale: 1 }).rotation ||
      signal?.aborted) return null;
  // Embedded annotations may already be painted into the Viewer canvas.
  if ((await page.getAnnotations({ intent: 'display' })).length || signal?.aborted || !rendered.current()) return null;
  const crop = cropViewport(page, rect, pixelRatio, maxPixels);
  const bounded = [Math.max(page.view[0],rect[0]),Math.max(page.view[1],rect[1]),Math.min(page.view[2],rect[2]),Math.min(page.view[3],rect[3])];
  const box = rendered.viewport.convertToViewportRectangle(bounded);
  const ratioX = rendered.canvas.width / rendered.viewport.width, ratioY = rendered.canvas.height / rendered.viewport.height;
  // Do not upscale a lower-resolution Reader canvas into a supposedly sharper image.
  if (Math.abs(box[2]-box[0])*ratioX < crop.width || Math.abs(box[3]-box[1])*ratioY < crop.height) return null;
  const canvas = document.createElement('canvas'); canvas.width = crop.width; canvas.height = crop.height;
  try {
    canvas.getContext('2d').drawImage(rendered.canvas, Math.min(box[0],box[2])*ratioX, Math.min(box[1],box[3])*ratioY,
      Math.abs(box[2]-box[0])*ratioX, Math.abs(box[3]-box[1])*ratioY,0,0,crop.width,crop.height);
    paintHighlights(canvas, crop, highlights, document);
    const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
    if (!blob || signal?.aborted || !rendered.current()) return null;
    return { blob, cssWidth: crop.cssWidth, width: crop.width, height: crop.height };
  } finally { canvas.width = canvas.height = 0; }
}

function createRectangleEmbeds({ plugin, Component, resolveTarget, acquireDocument, isMobile = false }) {
  const registry = plugin.app.embedRegistry;
  if (typeof registry?.embedByExtension?.pdf !== 'function' || typeof Component !== 'function') return null;
  const original = registry.embedByExtension.pdf;
  const components = new Set(), cache = new Map();
  const budget = (isMobile ? 16 : 32) * MIB;
  const pendingRenders = new Map();
  let liveBytes = 0, draining = false;
  const resolving = new Map(), resolvedTargets = new Map();
  let resolutionGeneration = 0;
  let disposed = false, cachedBytes = 0;
  function resolveShared(parsed, file, sourcePath) {
    const key = JSON.stringify([resolutionGeneration, file.path, sourcePath, parsed]);
    if (resolvedTargets.has(key)) return Promise.resolve(resolvedTargets.get(key));
    let pending = resolving.get(key);
    if (!pending) {
      const generation = resolutionGeneration;
      pending = Promise.resolve().then(() => resolveTarget(parsed, file, sourcePath)).then(target => {
        if (!disposed && generation === resolutionGeneration) {
          resolvedTargets.set(key, target);
          while (resolvedTargets.size > 64) resolvedTargets.delete(resolvedTargets.keys().next().value);
        }
        return target;
      });
      resolving.set(key, pending);
      void pending.finally(() => { if (resolving.get(key) === pending) resolving.delete(key); }).catch(() => {});
    }
    return pending;
  }
  function cancelQueued(owner) {
    const job = pendingRenders.get(owner);
    if (!job) return;
    pendingRenders.delete(owner);
    job.resolve();
  }

  async function drain() {
    if (draining || disposed) return;
    draining = true;
    try {
      while (!disposed && pendingRenders.size) {
        const [owner, job] = pendingRenders.entries().next().value;
        pendingRenders.delete(owner);
        try { job.resolve(await job.run()); }
        catch (error) { job.reject(error); }
      }
    } finally { draining = false; }
  }

  function enqueue(owner, run) {
    cancelQueued(owner);
    if (disposed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      pendingRenders.set(owner, { run, resolve, reject });
      void drain();
    });
  }

  function removeCached(key) {
    const result = cache.get(key);
    if (!result) return;
    cachedBytes -= result.blob.size;
    cache.delete(key);
  }

  function trimCache() {
    while (cache.size && (cache.size > 16 || cachedBytes + liveBytes > budget)) {
      removeCached(cache.keys().next().value);
    }
  }

  function remember(key, result) {
    removeCached(key);
    cache.set(key, result);
    cachedBytes += result.blob.size;
    trimCache();
  }

  function imageKey(target, region, ownerDocument, highlights) {
    return JSON.stringify([target.document.documentId, target.sourceHash, target.sourceVersion,
      region.uuid, region.pageIndex, region.rect, Math.min(2, ownerDocument.defaultView?.devicePixelRatio || 1),
      highlights]);
  }

  function renderImage(embed, target, region, highlights, key, signal, current) {
    const ownerDocument = embed.containerEl.ownerDocument;
    return enqueue(embed, async () => {
      if (!current()) return;
      const maxPixels = Math.min(MAX_PIXELS, Math.floor((budget - liveBytes + embed.imageBytes) / 4));
      if (maxPixels < 4096) {
        embed.waitingForSpace = true;
        return;
      }
      embed.waitingForSpace = false;
      let image = cache.get(key);
      if (!image || image.width * image.height > maxPixels) {
        const lease = await acquireDocument(target, signal);
        try {
          if (!current()) return;
          const page = await lease.document.getPage(region.pageIndex + 1);
          const options = { document: lease.renderDocument || ownerDocument,
            pixelRatio: ownerDocument.defaultView?.devicePixelRatio || 1, maxPixels, highlights, signal };
          image = await cropRenderedPage(page, region.rect, lease.renderedPage?.(region.pageIndex), options) ||
            await renderRegion(page, region.rect, options);
        } finally {
          await lease.release?.();
        }
      }
      if (!current()) return;
      embed.installPreview(target, region, key, image);
      remember(key, image);
    });
  }

  class RegionEmbed extends Component {
    constructor(context, file, subpath, parsed) {
      super(); this.context = context; this.file = file; this.subpath = subpath; this.parsed = parsed;
      this.containerEl = context.containerEl; this.generation = 0; this.disposed = false;
      this.imageBytes = 0;
    }
    onload() {
      components.add(this);
      this.containerEl.classList.add('pdfReaderRectangleEmbed');
      this.showMessage('正在加载矩形区域…');
      // Reading mode and Live Preview may mount a hidden counterpart. Only
      // visible embeds can enter the single rendering queue.
      const Observer = this.containerEl.ownerDocument.defaultView?.IntersectionObserver;
      if (Observer) {
        this.visible = false;
        this.observer = new Observer(entries => {
          const visible = entries.some(entry => entry.isIntersecting);
          if (visible === this.visible) return;
          this.visible = visible;
          if (visible) this.loadFile();
          else {
            this.abort?.abort();
            cancelQueued(this);
            this.pendingLoad = null;
            this.waitingForSpace = false;
            this.releasePreview(true);
          }
        });
        this.observer.observe(this.containerEl);
      } else { this.visible = true; this.loadFile(); }
    }
    loadFile() {
      if (!this.visible) return Promise.resolve();
      if (this.pendingLoad) return this.pendingLoad;
      const work = Promise.resolve().then(() => this.refresh({ checkUnchanged: !!this.target })).finally(() => {
        if (this.pendingLoad === work) this.pendingLoad = null;
      });
      this.pendingLoad = work;
      return work;
    }
    releasePreview(placeholder = false) {
      if (!this.imageUrl) return;
      this.containerEl.replaceChildren();
      URL.revokeObjectURL(this.imageUrl);
      this.imageUrl = null;
      liveBytes -= this.imageBytes;
      this.imageBytes = 0;
      if (placeholder && this.geometry) {
        const { width, height, cssWidth } = this.geometry;
        const space = this.containerEl.ownerDocument.createElement('div');
        space.className = 'pdfReaderRectangleEmbedPlaceholder';
        space.style.cssText = 'max-width:100%;width:' + cssWidth + 'px;aspect-ratio:' + width + '/' + height;
        this.containerEl.append(space);
      }
      queueMicrotask(() => {
        if (disposed || budget - liveBytes < 4096 * 4) return;
        for (const component of components) {
          if (component.waitingForSpace && component.visible) void component.loadFile();
        }
      });
    }
    showMessage(message) {
      this.releasePreview();
      this.containerEl.replaceChildren();
      const text = this.containerEl.ownerDocument.createElement('span');
      text.className = 'pdfReaderRectangleEmbedStatus';
      const loading = message === '正在加载矩形区域…';
      this.containerEl.setAttribute('aria-busy', String(loading));
      text.textContent = loading ? '' : message;
      if (loading) { text.style.cssText = 'display:block;min-height:1em'; text.setAttribute('aria-label','正在加载区域'); }
      this.containerEl.append(text);
    }
    async refresh({ checkUnchanged = false } = {}) {
      if (disposed || this.disposed || this.fallback || !this.visible) return;
      const generation = ++this.generation;
      this.abort?.abort(); cancelQueued(this); this.abort = new AbortController();
      const signal = this.abort.signal;
      const current = () => !disposed && !this.disposed && generation === this.generation && !signal.aborted;
      if (!checkUnchanged || !this.target) this.showMessage('正在加载矩形区域…');
      try {
        const target = await resolveShared(this.parsed, this.file, this.context.sourcePath || '');
        if (!current()) return;
        const region = squareRegion(target.row);
        if (!region) {
          this.releasePreview();
          this.containerEl.replaceChildren(); this.containerEl.classList.remove('pdfReaderRectangleEmbed');
          this.fallback = this.addChild(original(this.context, target.file, this.subpath));
          await this.fallback.loadFile?.(); return;
        }
        const highlights = regionHighlights(target.highlights, region.rect);
        const key = imageKey(target, region, this.containerEl.ownerDocument, highlights);
        this.target = { file: target.file, annotationPath: target.annotationPath };
        if (checkUnchanged && this.imageUrl && this.renderedImageKey === key) return;
        await renderImage(this, target, region, highlights, key, signal, current);
      } catch (error) {
        if (current()) this.showMessage('区域不可用：' + (error.message || error));
      }
    }
    installPreview(target, region, key, result) {
      this.releasePreview();
      this.imageUrl = URL.createObjectURL(result.blob);
      this.imageBytes = result.width * result.height * 4;
      liveBytes += this.imageBytes;
      this.geometry = { width: result.width, height: result.height, cssWidth: result.cssWidth };
      const image = this.containerEl.ownerDocument.createElement('img');
      image.className = 'pdfReaderRectangleEmbedImage'; image.src = this.imageUrl;
      image.alt = `${target.file.basename || target.file.path} · p${region.pageIndex + 1}`;
      image.style.cssText = `max-width:100%;width:${result.cssWidth}px;height:auto;display:block;cursor:pointer`;
      image.tabIndex = 0; image.setAttribute('role', 'link');
      const open = event => {
        if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault(); event.stopPropagation();
        // Re-resolve at activation: rename/delete/source changes must not use
        // a stale file object or resurrect a removed UUID.
        void resolveTarget(this.parsed, this.file, this.context.sourcePath || '')
          .then(value => !disposed && !this.disposed && plugin.openPdf(value.file, value.readerTarget))
          .catch(error => !disposed && !this.disposed && this.showMessage(error.message));
      };
      image.addEventListener('click', open); image.addEventListener('keydown', open);
      this.renderedImageKey = key;
      this.containerEl.setAttribute('aria-busy', 'false');
      this.containerEl.replaceChildren(image);
    }
    invalidate(path) {
      if (this.disposed || !this.visible) return;
      const target = this.target;
      if (!path || path === this.file.path || path === target?.file.path || path === target?.annotationPath) {
        if (this.refreshQueued) return;
        this.refreshQueued = true;
        queueMicrotask(() => { this.refreshQueued = false; if (!this.disposed) void this.refresh({ checkUnchanged: true }); });
      }
    }
    onunload() {
      this.disposed = true; ++this.generation; this.abort?.abort(); this.observer?.disconnect(); components.delete(this);
      cancelQueued(this);
      this.releasePreview();
      this.containerEl.classList.remove('pdfReaderRectangleEmbed'); this.containerEl.replaceChildren();
    }
  }
  const wrapper = (context, file, subpath) => {
    const parsed = parseReaderLinkFragment(subpath);
    if (disposed || parsed.target?.kind !== 'annotation') return original(context, file, subpath);
    return new RegionEmbed(context, file, subpath, parsed);
  };
  registry.embedByExtension.pdf = wrapper;
  return {
    invalidate(path) {
      ++resolutionGeneration;
      resolvedTargets.clear();
      for (const component of components) component.invalidate(path);
    },
    dispose() {
      disposed = true;
      if (registry.embedByExtension.pdf === wrapper) registry.embedByExtension.pdf = original;
      for (const component of [...components]) component.unload();
      cache.clear(); resolving.clear(); resolvedTargets.clear(); cachedBytes = 0;
    },
    get size() { return components.size; },
  };
}
module.exports = { squareRegion, cropViewport, renderRegion, cropRenderedPage, regionHighlights, createRectangleEmbeds };

// Borrow open Reader documents. Independently opened documents are released as
// soon as their crop is rendered; only cropped images are kept in the cache.
function createRectangleDocumentPool(plugin, { loadLibrary } = {}) {
  const tasks = new Set(), verifiedSources = new Map(), urls = [];
  let libraryPromise = null, disposed = false;
  async function library() {
    if (loadLibrary) return loadLibrary();
    if (!libraryPromise) libraryPromise = (async () => {
      const [pdfBytes, workerBytes, assets] = await Promise.all([
        plugin.readVerifiedAsset('build/pdf.mjs'), plugin.readVerifiedAsset('build/pdf.worker.mjs'), plugin.ensureViewerAssets(),
      ]);
      if (disposed) throw new Error('阅读器已关闭。');
      const moduleUrl = URL.createObjectURL(new Blob([pdfBytes], { type: 'text/javascript' }));
      const workerUrl = URL.createObjectURL(new Blob([workerBytes], { type: 'text/javascript' }));
      urls.push(moduleUrl, workerUrl);
      const previous = globalThis.pdfjsLib;
      let pdfjs;
      try { pdfjs = await import(moduleUrl); }
      finally { if (previous === undefined) delete globalThis.pdfjsLib; else globalThis.pdfjsLib = previous; }
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      const base = new URL('./', plugin.app.vault.adapter.getResourcePath(`${assets.rootPath}/web/viewer.html`)).href;
      return { pdfjs, base };
    })();
    return libraryPromise;
  }
  return {
    async acquire(target, signal) {
      if (disposed || signal?.aborted) throw new Error('区域渲染已取消。');
      const view = [...(plugin.views || [])].find(view => !view.teardownStarted &&
        view.annotationHydrationAllowed === true && view.annotationSourceMismatch !== true &&
        view.annotationDocument?.documentId === target.document.documentId &&
        view.annotationDocument?.docKey === target.document.docKey && view.documentFile?.path === target.file.path);
      const borrowed = view?.iframe?.contentWindow?.PDFViewerApplication?.pdfDocument;
      const stat = await plugin.app.vault.adapter.stat(target.file.path);
      const key = JSON.stringify([target.document.documentId, target.sourceHash, target.file.path, stat?.mtime, stat?.size]);
      let bytes;
      if (borrowed && !borrowed.destroyed && plugin.annotationHost?.isVerifiedReaderSource?.(view, stat) === true &&
          view.annotationSourceHash === target.document.source?.sourceHash) {
        return { document: borrowed, renderDocument: view.iframe.contentWindow.document, release() {}, renderedPage(index) {
          const pageView = view.iframe.contentWindow.PDFViewerApplication.pdfViewer.getPageView(index);
          const canvas = pageView?.canvas, viewport = pageView?.viewport;
          const current = () => !borrowed.destroyed && !view.teardownStarted && pageView?.renderingState === 3 &&
            pageView.canvas === canvas && pageView.viewport === viewport && canvas?.isConnected;
          return current() ? { canvas, viewport, current } : null;
        } };
      }
      if (!verifiedSources.has(key)) {
        bytes = new Uint8Array(await plugin.app.vault.readBinary(target.file));
        const expected = [target.document.source?.sourceHash, target.document.pairing?.pairedSha256].filter(Boolean);
        let matches = false;
        for (const hash of expected) {
          if (plugin.pdfHashRuntime.matchesAsync ? await plugin.pdfHashRuntime.matchesAsync(bytes, hash) : plugin.pdfHashRuntime.matches(bytes, hash)) { matches = true; break; }
        }
        const after = await plugin.app.vault.adapter.stat(target.file.path);
        if (!matches || stat?.mtime !== after?.mtime || stat?.size !== after?.size) throw new Error('PDF 来源尚未校验，请先打开 PDF 确认来源。');
        verifiedSources.set(key, true);
        while (verifiedSources.size > 4) verifiedSources.delete(verifiedSources.keys().next().value);
      }
      if (borrowed && !borrowed.destroyed) return { document: borrowed, renderDocument: view.iframe.contentWindow.document, release() {} };
      bytes ||= new Uint8Array(await plugin.app.vault.readBinary(target.file));
      const { pdfjs, base } = await library();
      if (disposed || signal?.aborted) throw new Error('区域渲染已取消。');
      const task = pdfjs.getDocument({ data: bytes, cMapUrl: `${base}cmaps/`, cMapPacked: true,
        standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/` });
      tasks.add(task);
      const abort = () => { void task.destroy(); };
      signal?.addEventListener('abort', abort, { once: true });
      let document;
      try { document = await task.promise; }
      catch (error) { tasks.delete(task); await task.destroy(); throw error; }
      finally { signal?.removeEventListener('abort', abort); }
      if (disposed || signal?.aborted) { tasks.delete(task); await task.destroy(); throw new Error('区域渲染已取消。'); }
      return { document, async release() { if (tasks.delete(task)) await task.destroy(); } };
    },
    async dispose() {
      disposed = true;
      await Promise.allSettled([...tasks].map(task => task.destroy())); tasks.clear(); verifiedSources.clear();
      for (const url of urls) URL.revokeObjectURL(url); urls.length = 0;
    },
  };
}
module.exports.createRectangleDocumentPool = createRectangleDocumentPool;
