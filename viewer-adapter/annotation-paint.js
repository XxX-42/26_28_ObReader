// Paint-only adapter for the bundled PDF.js selection and highlight layers.
function installObReaderAnnotationPaint({ getApp, getDocumentId, getAnnotationId,
  isMac = /^Mac/i.test(navigator.userAgentData?.platform || navigator.platform)
}) {
  const ns = "http://www.w3.org/2000/svg";
  const node = (tag, attrs = {}) => {
    const element = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  };
  const rotations = {
    90: "matrix(0 1 -1 0 1 0)",
    180: "matrix(-1 0 0 -1 1 1)",
    270: "matrix(0 -1 1 0 0 1)",
  };
  const pages = new Map();
  const ownership = new Map();
  const generated = new Set();
  const textShapes = new WeakMap();
  const textLines = new WeakMap();
  const pageAdvances = new WeakMap();
  let inkContext;
  let observedViewer, activeDocument, checkedLegacyLimit = 0, serial = 0, frame = 0;

  function resetOwnership() {
    const id = getDocumentId();
    if (id === activeDocument) return;
    activeDocument = id;
    ownership.clear();
    generated.clear();
    checkedLegacyLimit = 0;
  }

  function remember(rows) {
    resetOwnership();
    let mayHaveLegacy = false;
    for (const row of rows) {
      if (!row || typeof row.uuid !== "string") continue;
      const editor = row.payload?.editor ?? row.serialized ?? row.editor;
      const origin = row.origin ?? editor?.origin ?? row.provenance;
      if (row.deleted) ownership.delete(row.uuid);
      else if (origin === "ai" || origin === "generated" || editor?.generatedBy === "montaigne-skill-annotations") {
        ownership.set(row.uuid, (row.level ?? editor?.level) === "focus" ? 1 : 0);
      } else if (origin === "manual" || origin === "embedded") {
        ownership.set(row.uuid, 2);
      } else if (row.kind === "Highlight" && /^[a-f0-9-]{14}5[a-f0-9]{3}-a[a-f0-9]{3}-[a-f0-9]{12}$/i.test(row.uuid)) {
        mayHaveLegacy = true;
      }
    }
    // Previously generated Skill batches have deterministic UUIDs. Match
    // their namespace exactly; external/native origin or color alone is ambiguous.
    const id = activeDocument;
    const limit = Math.min(10000, Math.max(512, rows.length * 2));
    if (id && mayHaveLegacy && limit > checkedLegacyLimit && globalThis.crypto?.subtle) {
      const from = checkedLegacyLimit;
      checkedLegacyLimit = limit;
      const encoder = new TextEncoder();
      void (async () => {
        for (let offset = from; offset < limit; offset += 128) {
          const digests = await Promise.all(Array.from({ length: Math.min(128, limit - offset) }, (_, index) =>
            crypto.subtle.digest("SHA-256", encoder.encode(id + "|skill-number-arrow|highlight:" + (offset + index)))));
          if (id !== activeDocument) return;
          for (const bytes of digests) {
            const h = [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, "0")).join("");
            generated.add(h.slice(0, 8) + "-" + h.slice(8, 12) + "-5" + h.slice(13, 16) +
              "-a" + h.slice(17, 20) + "-" + h.slice(20, 32));
          }
        }
        schedule();
      })().catch(() => {});
    }
    schedule();
  }

  function removeHighlights(record) {
    record.highlights.remove();
    for (const source of record.sources) source.removeAttribute("data-obreader-composited");
    record.sources = [];
    record.signature = "";
  }

  function alignedTextPath(boxes, pageHeight) {
    const rows = [];
    for (const box of boxes.sort((a, b) => a.middle - b.middle)) {
      let row = rows.at(-1);
      if (!row || box.middle - row.middle > Math.max(box.height, row.firstHeight) * 0.36) {
        rows.push(row = { middle: box.middle, firstHeight: box.height, tight: box, boxes: [] });
      }
      row.boxes.push(box);
      if (box.height < row.tight.height) row.tight = box;
    }
    const bands = rows.map(row => {
      const { top, bottom, height } = row.tight;
      const inset = row.tight.baselineInset ?? row.boxes.find(box => box.baselineInset != null)?.baselineInset ?? 0;
      const shift = Math.max(-top, Math.min(inset, pageHeight - bottom));
      return { top: top + shift, bottom: bottom + shift, middle: row.middle + shift, height, boxes: row.boxes };
    });
    const result = [];
    for (const [i, band] of bands.entries()) {
      const { top, bottom, middle, height } = band;
      const previous = bands[i - 1], next = bands[i + 1];
      const y0 = previous && previous.bottom > top ? Math.max(top, (previous.middle + middle) / 2) : top;
      const y1 = next && next.top < bottom ? Math.min(bottom, (next.middle + middle) / 2) : bottom;
      if (y1 <= y0) continue;
      let left, right;
      const add = () => result.push(rectPath(left, y0, right, y1));
      for (const box of band.boxes.sort((a, b) => a.left - b.left)) {
        // Close the space between adjacent font runs of this annotation only.
        // Separate annotations never gain new painted space between them.
        if (right != null && box.left <= right + height * 0.30) {
          right = Math.max(right, box.right);
        } else {
          if (right != null) add();
          ({ left, right } = box);
        }
      }
      if (right != null) add();
    }
    return result.join("");
  }

  function rectPath(left, top, right, bottom) {
    return `M${left} ${top}H${right}V${bottom}H${left}Z`;
  }

  function baselineInsetFor(lineHeight) {
    // The TextLayer line box is centered above the visible ink. Move the
    // paint towards the baseline without changing its height.
    return lineHeight / 6;
  }

  function readGlyphAdvances(page, { fnArray, argsArray }, ops) {
    const runs = new Map();
    const stack = [];
    let fontState = { size: 0, matrixWidth: 0, scale: 1, char: 0, word: 0 };
    let horizontal = false, x = 0, lineX = 0, text = "", starts = [];
    function rememberRun(value, positions) {
      if (value.length < 2) return;
      const first = positions[0], width = positions.at(-1) - first;
      const edges = positions.map(position => (position - first) / width);
      const prior = runs.get(value);
      if (prior === undefined) runs.set(value, edges);
      else if (!prior || prior.some((f, i) => Math.abs(f - edges[i]) > 0.002)) runs.set(value, null);
    }
    function flush() {
      if (text.length > 1 && starts.length === text.length && x > starts.at(-1) &&
          starts.every((start, i) => !i || start > starts[i - 1])) {
        const positions = [...starts, x];
        rememberRun(text, positions);
        // The TextLayer can put an edge space in its own text item even
        // when the PDF draws it in the same run as the adjacent characters.
        const trimmed = text.trim();
        if (trimmed !== text) {
          const start = text.length - text.trimStart().length;
          rememberRun(trimmed, positions.slice(start, start + trimmed.length + 1));
        }
      }
      text = "";
      starts = [];
    }
    for (const [i, fn] of fnArray.entries()) {
      const args = argsArray[i];
      switch (fn) {
        case ops.save: stack.push({ ...fontState }); break;
        case ops.restore: flush(); fontState = stack.pop() ?? fontState; break;
        case ops.beginText:
        case ops.endText:
          flush(); horizontal = false; x = lineX = 0; break;
        case ops.setTextMatrix: {
          flush();
          const [a, b, c, d] = args[0] ?? [];
          horizontal = a > 0 && d !== 0 && b === 0 && c === 0;
          x = lineX = 0;
          break;
        }
        case ops.moveText:
        case ops.setLeadingMoveText:
          if (args[1] !== 0 || lineX + args[0] <= (starts.at(-1) ?? -Infinity)) flush();
          x = lineX += args[0];
          break;
        case ops.nextLine: flush(); x = lineX; break;
        case ops.setCharSpacing: fontState.char = args[0]; break;
        case ops.setWordSpacing: fontState.word = args[0]; break;
        case ops.setHScale: flush(); fontState.scale = args[0] / 100; break;
        case ops.setFont: {
          flush();
          const font = page.commonObjs?.has(args[0]) ? page.commonObjs.get(args[0]) : null;
          fontState.size = args[1];
          fontState.matrixWidth = !font || font.vertical || font.isType3Font ? 0 : font.fontMatrix?.[0] ?? 0.001;
          break;
        }
        case ops.showText: {
          const { size, matrixWidth, scale, char, word } = fontState;
          if (!horizontal || size <= 0 || matrixWidth <= 0 || scale <= 0) break;
          for (const glyph of args[0] ?? []) {
            if (typeof glyph === "number") {
              x -= glyph * size * scale / 1000;
              continue;
            }
            if (typeof glyph?.unicode !== "string" || glyph.unicode.length !== 1 || !Number.isFinite(glyph.width)) {
              // A single PDF glyph can cover several Unicode characters.
              // Keep the browser's caret positions for ambiguous runs.
              text += "\0";
              continue;
            }
            starts.push(x);
            text += glyph.unicode;
            x += (glyph.width * size * matrixWidth + char + (glyph.isSpace ? word : 0)) * scale;
          }
          break;
        }
      }
    }
    flush();
    return runs;
  }

  function advancesFor(view) {
    const page = view?.pdfPage, ops = globalThis.pdfjsLib?.OPS;
    if (!page?.getOperatorList || !ops || (view.renderingState != null && view.renderingState !== 3)) return null;
    let entry = pageAdvances.get(page);
    if (!entry) {
      entry = { runs: null };
      pageAdvances.set(page, entry);
      // PDF.js already streamed the display list to paint this canvas.
      // Prefer that completed list; the public API can start a second stream.
      const display = [...(page._intentStates?.values?.() ?? [])].find(intent =>
        intent.displayReadyCapability && intent.operatorList?.lastChunk)?.operatorList;
      if (display) {
        entry.runs = readGlyphAdvances(page, display, ops);
        return entry.runs;
      }
      void page.getOperatorList().then(list => {
        entry.runs = readGlyphAdvances(page, list, ops);
        schedule();
      }).catch(() => {});
    }
    return entry.runs;
  }

  function runFor(span, advances) {
    const text = span?.firstChild;
    if (text?.nodeType !== Node.TEXT_NODE || text.nextSibling ||
        !/^[\p{Script=Latin}\p{Script=Common}]+$/u.test(text.data) || span.dir === "rtl") return null;
    return advances?.get(text.data) ?? null;
  }

  function pageTextLines(page, wrapper, viewport) {
    const layer = page.querySelector(".textLayer");
    if (!layer?.firstElementChild || !viewport) return null;
    const bounds = wrapper.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return null;
    const key = `${viewport.rotation}|${bounds.width}|${bounds.height}|${layer.childElementCount}`;
    const cached = textLines.get(layer);
    if (cached?.key === key) return cached;
    const boxes = [];
    const basis = viewport.clone({ scale: 1, rotation: 0 });
    for (const span of layer.querySelectorAll("span")) {
      if (!span.style.getPropertyValue("--font-height") || !span.textContent.trim()) continue;
      const r = span.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      let x0 = (r.left - bounds.left) / bounds.width, x1 = (r.right - bounds.left) / bounds.width;
      let y0 = (r.top - bounds.top) / bounds.height, y1 = (r.bottom - bounds.top) / bounds.height;
      switch (viewport.rotation) {
        case 90: [x0, y0, x1, y1] = [y0, 1 - x1, y1, 1 - x0]; break;
        case 180: [x0, y0, x1, y1] = [1 - x1, 1 - y1, 1 - x0, 1 - y0]; break;
        case 270: [x0, y0, x1, y1] = [1 - y1, x0, 1 - y0, x1]; break;
      }
      const left = x0 * basis.width, right = x1 * basis.width, top = y0 * basis.height, bottom = y1 * basis.height;
      boxes.push({ left, right, top, bottom, middle: (top + bottom) / 2, span, rect: r, rotation: viewport.rotation });
    }
    boxes.sort((a, b) => a.middle - b.middle);
    const lines = { key, boxes };
    textLines.set(layer, lines);
    return lines;
  }

  function storedTextEdge(edge, top, bottom, lines, advances) {
    if (!advances) return edge;
    const middle = (top + bottom) / 2;
    let nearest = 0.25, result = edge;
    for (const line of lines ?? []) {
      if (line.middle > middle + (bottom - top) * 0.36) break;
      if (Math.abs(line.middle - middle) > (bottom - top) * 0.36 ||
          edge < line.left - nearest || edge > line.right + nearest) continue;
      const run = runFor(line.span, advances);
      if (!run) continue;
      if (!line.carets) {
        const range = document.createRange();
        const sideways = line.rotation === 90 || line.rotation === 270;
        const backwards = line.rotation === 180 || line.rotation === 270;
        const first = sideways ? line.rect.top : line.rect.left;
        const size = sideways ? line.rect.height : line.rect.width;
        line.carets = run.map((_, i) => {
          range.setStart(line.span.firstChild, i);
          range.collapse(true);
          const rect = range.getClientRects()[0];
          if (!rect) return NaN;
          const position = sideways ? rect.top : rect.left;
          const fraction = (position - first) / size;
          return line.left + (line.right - line.left) * (backwards ? 1 - fraction : fraction);
        });
      }
      for (const [i, caret] of line.carets.entries()) {
        const delta = Math.abs(caret - edge);
        if (delta < nearest) {
          nearest = delta;
          result = line.left + (line.right - line.left) * run[i];
        }
      }
    }
    return result;
  }

  function findInkCenter(line, canvas, basis) {
    if (!canvas?.width || !canvas.height) return null;
    if (line.inkCanvas === canvas) return line.inkCenter;
    line.inkCanvas = canvas;
    line.inkCenter = null;
    const lineHeight = line.bottom - line.top;
    if (lineHeight <= 0 || line.right - line.left < lineHeight * 0.6) return null;
    const top = Math.max(0, line.top - lineHeight * 0.26);
    const bottom = Math.min(basis.height, line.bottom + lineHeight * 0.26);
    const width = Math.min(192, Math.max(24, Math.ceil((line.right - line.left) * 2)));
    const height = Math.min(72, Math.max(24, Math.ceil((bottom - top) * 2)));
    const sx = width / (line.right - line.left), sy = height / (bottom - top);
    inkContext ||= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (!inkContext) return null;
    const ctx = inkContext;
    ctx.canvas.width = width;
    ctx.canvas.height = height;
    const { width: w, height: h } = basis;
    try {
      ctx.setTransform(sx, 0, 0, sy, -line.left * sx, -top * sy);
      switch (line.rotation) {
        case 90: ctx.transform(0, -h, w, 0, 0, h); break;
        case 180: ctx.transform(-w, 0, 0, -h, w, h); break;
        case 270: ctx.transform(0, h, -w, 0, w, 0); break;
        default: ctx.scale(w, h);
      }
      // The PDF canvas contains the text before the separate DrawLayer paints
      // its highlights. A small offscreen strip avoids a full-page readback.
      ctx.drawImage(canvas, 0, 0, 1, 1);
      const { data } = ctx.getImageData(0, 0, width, height);
      const darkByRow = new Uint16Array(height);
      let light = 0, dark = 0;
      for (let at = 0; at < data.length; at += 4) {
        const luma = (data[at] + 2 * data[at + 1] + data[at + 2]) / 4;
        if (data[at + 3] < 128 || luma >= 215) light++;
        else if (luma < 145) { dark++; darkByRow[Math.floor(at / (width * 4))]++; }
      }
      // Texture or dark backgrounds don't provide a reliable text band.
      if (light < width * height * 0.58 || dark < width * height * 0.015) return null;
      const threshold = Math.max(2, Math.max(...darkByRow) * 0.13);
      const minY = Math.max(0, Math.floor((line.top - top - lineHeight * 0.12) * sy));
      const maxY = Math.min(height, Math.ceil((line.bottom - top + lineHeight * 0.12) * sy));
      let first = -1, last = -1;
      for (let y = minY; y < maxY; y++) {
        if (darkByRow[y] < threshold) continue;
        if (first < 0) first = y;
        last = y;
      }
      const inkHeight = (last - first + 1) / sy;
      if (first < 0 || inkHeight < lineHeight * 0.23 || inkHeight > lineHeight * 1.05) return null;
      line.inkCenter = top + (first + last + 1) / (2 * sy);
      return line.inkCenter;
    } catch {
      return null;
    }
  }

  function fitTextBand(left, right, top, bottom, lines, advances, canvas, basis) {
    const center = (top + bottom) / 2;
    let best, distance = (bottom - top) * 0.36;
    for (const line of lines ?? []) {
      if (line.middle > center + distance) break;
      if (line.right <= left || line.left >= right) continue;
      const delta = Math.abs(line.middle - center);
      if (delta < distance) {
        best = line;
        distance = delta;
      }
    }
    const start = storedTextEdge(left, top, bottom, lines, advances);
    const end = storedTextEdge(right, top, bottom, lines, advances);
    if (end > start) { left = start; right = end; }
    if (best) {
      top = Math.max(top, best.top);
      bottom = Math.min(bottom, best.bottom);
    }
    const middle = (top + bottom) / 2;
    const inkCenter = best && canvas ? findInkCenter(best, canvas, basis) : null;
    const lineHeight = best ? best.bottom - best.top : 0;
    const baselineInset = inkCenter != null && Math.abs(inkCenter - middle) <= lineHeight * 0.5
      ? inkCenter - middle : best ? baselineInsetFor(lineHeight) : undefined;
    return { left, right, top, bottom, height: bottom - top, middle, baselineInset };
  }

  function normalizedEditorPath(native, viewport, original, lines, advances, canvas) {
    if (!native?.serialize || !viewport?.clone) return "";
    const basis = viewport.clone({ scale: 1, rotation: 0 });
    const key = original + "|" + basis.transform.join(",");
    const cached = textShapes.get(native);
    if (cached?.key === key && cached.lines === lines && cached.advances === advances && cached.canvas === canvas) return cached.path;
    const quads = native.serialize()?.quadPoints;
    let path = "";
    if (quads?.length >= 8 && quads.length % 8 === 0) {
      const points = [];
      for (let i = 0; i < quads.length; i += 8) {
        const corners = [];
        for (let j = i; j < i + 8; j += 2) corners.push(basis.convertToViewportPoint(quads[j], quads[j + 1]));
        const xs = corners.map(([x]) => x), ys = corners.map(([, y]) => y);
        const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
        // Retain the native outline for skewed, non-rectangular or invalid quads.
        if (!(right > left && bottom > top) || !corners.every(([x, y]) =>
          (x === left || x === right) && (y === top || y === bottom))) break;
        const band = fitTextBand(left, right, top, bottom, lines?.boxes, advances, canvas, basis);
        if (band.height <= 0) break;
        if (quads.length === 8 && band.baselineInset == null && band.top === top && band.bottom === bottom) break;
        points.push(band);
      }
      if (points.length === quads.length / 8) path = alignedTextPath(points, basis.height);
    }
    textShapes.set(native, { key, path, lines, advances, canvas });
    return path;
  }

  function paintHighlights(page, record, app) {
    const view = app.pdfViewer.getPageView?.(Number(page.dataset.pageNumber) - 1);
    let lines;
    const canvas = isMac && view?.renderingState === 3 ? view.canvas : null;
    const byPath = new Map();
    for (const editor of page.querySelectorAll(".highlightEditor")) {
      const style = editor.querySelector(".internal")?.style.clipPath;
      const id = style?.match(/#clip_(path_\d+)/)?.[1];
      if (id) byPath.set(id, editor.id);
    }
    const shapes = [];
    for (const svg of record.wrapper.querySelectorAll(":scope > svg.highlight")) {
      const path = svg.querySelector(":scope > defs > path");
      const geometry = path?.getAttribute("d");
      if (!geometry || svg.classList.contains("hidden") || getComputedStyle(svg).display === "none" ||
          getComputedStyle(svg).visibility === "hidden") continue;
      const position = ["left", "top", "width", "height"].map(key => {
        const value = svg.style[key];
        return value.endsWith("%") ? parseFloat(value) / 100 : NaN;
      });
      const box = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
      if (!position.every(Number.isFinite) || box?.length !== 4 || !box.every(Number.isFinite) ||
          position[2] <= 0 || position[3] <= 0 || box[2] <= 0 || box[3] <= 0) continue;
      const fill = svg.getAttribute("fill") ?? getComputedStyle(svg).fill;
      const alpha = Number(svg.getAttribute("fill-opacity") ?? 1);
      if (!Number.isFinite(alpha) || alpha <= 0 || fill === "none") continue;
      const editorId = byPath.get(path.id);
      const uuid = editorId && getAnnotationId(editorId);
      const free = svg.classList.contains("free");
      const native = editorId && !free && (app.pdfDocument?.annotationStorage?.getRawValue?.(editorId) ??
        view?.annotationEditorLayer?.annotationEditorLayer?.getEditorByUID?.(editorId));
      if (native && lines === undefined) lines = pageTextLines(page, record.wrapper, view?.viewport);
      const normalized = normalizedEditorPath(native, view?.viewport, geometry, lines, native && advancesFor(view), canvas);
      const priority = ownership.get(uuid) ?? (generated.has(uuid) ? (fill.toLowerCase() === "#f69446" ? 1 : 0) : 2);
      const angle = view?.viewport?.rotation;
      const sideways = angle === 90 || angle === 270;
      shapes.push({ svg, geometry: normalized || geometry, position, box, fill, alpha, priority, free,
        rotation: normalized ? angle : svg.getAttribute("data-main-rotation"),
        pageSize: normalized ? [(sideways ? view.viewport.height : view.viewport.width) / view.viewport.scale,
          (sideways ? view.viewport.width : view.viewport.height) / view.viewport.scale] : null });
    }
    const signature = JSON.stringify(shapes.map(({ svg, ...shape }) => shape));
    if (signature === record.signature && shapes.length === record.sources.length &&
        shapes.every((shape, i) => record.sources[i] === shape.svg)) return;
    removeHighlights(record);
    if (shapes.length < 2 && !shapes[0]?.pageSize) return;
    record.signature = signature;

    const defs = node("defs");
    const groups = new Map();
    for (const [index, s] of shapes.entries()) {
      const [x, y, width, height] = s.position;
      const [vx, vy, vw, vh] = s.box;
      const rotation = rotations[s.rotation] ?? "";
      const transform = s.pageSize ? `${rotation} scale(${1 / s.pageSize[0]} ${1 / s.pageSize[1]})` :
        `translate(${x} ${y}) scale(${width / vw} ${height / vh}) translate(${-vx} ${-vy}) ${rotation}`;
      const id = record.prefix + "shape-" + index;
      const rule = s.free || s.pageSize ? "nonzero" : "evenodd";
      defs.append(node("path", { id, d: s.geometry, transform,
        "fill-rule": rule, "clip-rule": rule }));
      const key = JSON.stringify([s.priority, s.fill, s.alpha]);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { ids: [], fill: s.fill, alpha: s.alpha, priority: s.priority });
      group.ids.push(id);
      group.last = index;
    }
    const layers = [...groups.values()].sort((a, b) => a.priority - b.priority || a.last - b.last);
    // Each clip path is the union of its child silhouettes. The opaque fill
    // receives its original alpha once, even for contained or overlapping paths.
    for (const [i, group] of layers.entries()) {
      const clipId = record.prefix + "union-" + i;
      const clip = node("clipPath", { id: clipId, clipPathUnits: "userSpaceOnUse" });
      for (const id of group.ids) clip.append(node("use", { href: "#" + id }));
      defs.append(clip);
    }
    const painted = layers.map((layer, i) => {
      const fill = node("rect", { width: 1, height: 1, fill: layer.fill,
        opacity: layer.alpha, "clip-path": `url(#${record.prefix}union-${i})` });
      if (i === layers.length - 1) return fill;
      const maskId = record.prefix + "cover-" + i;
      const mask = node("mask", { id: maskId, x: 0, y: 0, width: 1, height: 1,
        maskUnits: "userSpaceOnUse", "mask-type": "luminance" });
      mask.append(node("rect", { width: 1, height: 1, fill: "white" }));
      for (let j = i + 1; j < layers.length; j++) {
        mask.append(node("rect", { width: 1, height: 1, fill: "black",
          "clip-path": `url(#${record.prefix}union-${j})` }));
      }
      defs.append(mask);
      fill.setAttribute("mask", `url(#${maskId})`);
      return fill;
    });
    record.highlights.replaceChildren(defs, ...painted);
    record.wrapper.insertBefore(record.highlights, shapes[0].svg);
    record.sources = shapes.map(shape => shape.svg);
    for (const svg of record.sources) svg.setAttribute("data-obreader-composited", "");
  }

  function selectionPath(layer, wrapper, selection, view) {
    if (!layer || !selection || selection.isCollapsed) return "";
    const page = wrapper.getBoundingClientRect();
    if (!page.width || !page.height) return "";
    const ranges = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      if (range.intersectsNode(layer)) ranges.push(range);
    }
    if (!ranges.length) return "";
    const advances = advancesFor(view);
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    const rotation = Number(layer.getAttribute("data-main-rotation"));
    const sideways = rotation === 90 || rotation === 270;
    const result = [];
    for (let text; (text = walker.nextNode());) {
      if (!text.length || text.parentElement.closest('[role="img"]')) continue;
      for (const range of ranges) {
        if (!range.intersectsNode(text)) continue;
        const start = range.startContainer === text ? range.startOffset : 0;
        const end = range.endContainer === text ? range.endOffset : text.length;
        if (start >= end) continue;
        const fragment = document.createRange();
        fragment.setStart(text, start);
        fragment.setEnd(text, end);
        const span = text.parentElement.closest("span");
        const line = span?.getBoundingClientRect();
        const run = span?.firstChild === text ? runFor(span, advances) : null;
        const rects = fragment.getClientRects();
        const exact = run && rects.length === 1 && start >= 0 && end < run.length;
        const backwards = rotation === 180 || rotation === 270;
        const first = exact && (backwards ? 1 - run[end] : run[start]);
        const last = exact && (backwards ? 1 - run[start] : run[end]);
        const inset = baselineInsetFor((sideways ? line?.width : line?.height) ?? 0);
        const dx = sideways ? inset * (rotation === 90 ? -1 : 1) : 0;
        const dy = sideways ? 0 : inset * (rotation === 180 ? -1 : 1);
        for (const rect of rects) {
          const x0 = exact && !sideways ? line.left + line.width * first :
            Math.max(rect.left, sideways && line?.width ? line.left : -Infinity);
          const x1 = exact && !sideways ? line.left + line.width * last :
            Math.min(rect.right, sideways && line?.width ? line.right : Infinity);
          const y0 = exact && sideways ? line.top + line.height * first :
            Math.max(rect.top, !sideways && line?.height ? line.top : -Infinity);
          const y1 = exact && sideways ? line.top + line.height * last :
            Math.min(rect.bottom, !sideways && line?.height ? line.bottom : Infinity);
          const leftEdge = Math.max(page.left, x0 + dx), rightEdge = Math.min(page.right, x1 + dx);
          const topEdge = Math.max(page.top, y0 + dy), bottomEdge = Math.min(page.bottom, y1 + dy);
          if (rightEdge <= leftEdge || bottomEdge <= topEdge) continue;
          const norm = (value, origin, size) => ((value - origin) / size).toFixed(7);
          const left = norm(leftEdge, page.left, page.width), right = norm(rightEdge, page.left, page.width);
          const top = norm(topEdge, page.top, page.height), bottom = norm(bottomEdge, page.top, page.height);
          result.push(`M${left} ${top}H${right}V${bottom}H${left}Z`);
        }
      }
    }
    // All rectangles have the same winding. A single nonzero fill composes
    // their union without painting alpha again at the intersections.
    return result.join("");
  }

  function removePage(page, record) {
    removeHighlights(record);
    record.selection.remove();
    page.removeAttribute("data-obreader-selection-painted");
    pages.delete(page);
  }

  function render() {
    frame = 0;
    resetOwnership();
    const app = getApp();
    const viewer = app?.pdfViewer?.viewer;
    if (viewer !== observedViewer) {
      observer.disconnect();
      observedViewer = viewer;
      if (viewer) observer.observe(viewer, { subtree: true, childList: true, attributes: true,
        attributeFilter: ["class", "style", "hidden", "d", "fill", "fill-opacity", "viewBox", "data-main-rotation"] });
    }
    for (const [page, record] of pages) {
      if (!viewer?.contains(page) || page.querySelector(".canvasWrapper") !== record.wrapper) removePage(page, record);
    }
    const selection = document.getSelection();
    for (const wrapper of viewer?.querySelectorAll(".page > .canvasWrapper") ?? []) {
      const page = wrapper.parentElement;
      const pageNumber = Number(page.dataset.pageNumber);
      const view = app.pdfViewer.getPageView?.(pageNumber - 1);
      // Fetch advances as soon as the current page renders. A first drag
      // shouldn't be responsible for warming the PDF worker's operator list.
      if (pageNumber === app.pdfViewer.currentPageNumber) advancesFor(view);
      let record = pages.get(page);
      if (!record) {
        const svg = kind => node("svg", { viewBox: "0 0 1 1", preserveAspectRatio: "none", "aria-hidden": true,
          "data-obreader-paint": kind });
        record = { wrapper, highlights: svg("highlights"), selection: svg("selection"), sources: [],
          signature: "", prefix: "obreader-paint-" + ++serial + "-" };
        pages.set(page, record);
      }
      paintHighlights(page, record, app);
      const path = selectionPath(page.querySelector(".textLayer"), wrapper, selection, view);
      if (path) {
        let shape = record.selection.firstElementChild;
        if (!shape) record.selection.append(shape = node("path"));
        if (shape.getAttribute("d") !== path) shape.setAttribute("d", path);
        if (!record.selection.isConnected) wrapper.append(record.selection);
        page.setAttribute("data-obreader-selection-painted", "");
      } else if (record.selection.isConnected) {
        record.selection.remove();
        page.removeAttribute("data-obreader-selection-painted");
      }
    }
    observer.takeRecords();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(render);
  }
  const observer = new MutationObserver(schedule);
  document.addEventListener("selectionchange", schedule);
  window.addEventListener("resize", schedule);
  return { remember, schedule, dispose() {
    if (frame) cancelAnimationFrame(frame);
    observer.disconnect();
    if (inkContext) inkContext.canvas.width = inkContext.canvas.height = 0;
    document.removeEventListener("selectionchange", schedule);
    window.removeEventListener("resize", schedule);
    for (const [page, record] of pages) removePage(page, record);
  } };
}
