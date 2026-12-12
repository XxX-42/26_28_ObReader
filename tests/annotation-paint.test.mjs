import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import upng from "@pdf-lib/upng";
import puppeteer from "puppeteer-core";
import { resolveBrowserPath } from "./browser-path.mjs";
import { launchTestBrowser } from "./browser-test-launch.mjs";

const executablePath = resolveBrowserPath();
test("PDF.js paint composes overlapping marks and preserves native selection", {
  skip: !executablePath,
  timeout: 45_000,
}, async () => {
  const browser = await launchTestBrowser(puppeteer, { executablePath, headless: true }, {
    testName: "annotation-paint",
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 480, height: 600, deviceScaleFactor: 1 });
    const [script, css] = await Promise.all([
      readFile(new URL("../viewer-adapter/annotation-paint.js", import.meta.url), "utf8"),
      readFile(new URL("../viewer-adapter/bridge.css", import.meta.url), "utf8"),
    ]);
    await page.setContent(`<style>
      html,body{margin:0;background:white}
      .page{position:relative;width:440px;height:255px;margin:10px}
      .canvasWrapper,.textLayer{position:absolute;inset:0}
      .canvasWrapper>svg.highlight{position:absolute;mix-blend-mode:multiply}
      .hidden{display:none}
      .textLayer span{position:absolute;color:transparent;white-space:pre;font:24px/1 serif}
      .textLayer ::selection{background:rgb(0 0 255 / .25)}
    </style><main><div class="page"><div class="canvasWrapper"></div><div class="textLayer">
      <span style="left:20px;top:145px">Normal text </span>
      <span style="left:128px;top:145px;font-style:italic">italic text</span>
      <span style="left:20px;top:162px">Next line selection</span>
    </div></div><div class="page"><div class="canvasWrapper"></div><div class="textLayer">
      <span style="left:20px;top:5px">Next page second line</span>
    </div></div></main>`);
    await page.addStyleTag({ content: css });
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      const viewer = document.querySelector("main");
      window.paint = installObReaderAnnotationPaint({
        getApp: () => ({ pdfViewer: { viewer } }),
        getDocumentId: () => "test-document",
        getAnnotationId: id => id,
      });
      window.createMark = (id, coords, fill, opacity, rotation) => {
        const [x, y, w, h] = coords;
        const pg = document.querySelector(".page");
        pg.querySelector(".canvasWrapper").insertAdjacentHTML("beforeend",
          `<svg class="highlight" style="left:${100*x}%;top:${100*y}%;width:${100*w}%;height:${100*h}%"
              viewBox="0 0 1 1" preserveAspectRatio="none" fill="${fill}" fill-opacity="${opacity}"
              data-main-rotation="${rotation || 0}"><defs><path id="path_${id}" d="M0 0H1V1H0Z"/></defs>
              <use href="#path_${id}"/></svg>`);
        pg.insertAdjacentHTML("beforeend", `<div class="highlightEditor" id="annotation-${id}"><div class="internal"
          style="clip-path:url(#clip_path_${id})"></div></div>`);
      };
      // Same color with horizontal, vertical, and fully contained overlap.
      createMark(1, [0.04, 0.07, 0.37, 0.14], "#ffdd00", 0.4);
      createMark(2, [0.20, 0.12, 0.3, 0.15], "#ffdd00", 0.4);
      createMark(3, [0.23, 0.13, 0.07, 0.045], "#ffdd00", 0.4);
      createMark(4, [0.68, 0.08, 0.19, 0.12], "#ff2222", 0.4);
      createMark(5, [0.60, 0.03, 0.13, 0.22], "#2222ff", 0.4);
      paint.remember([
        { uuid: "annotation-1", origin: "ai" }, { uuid: "annotation-2", origin: "ai" },
        { uuid: "annotation-3", origin: "ai" }, { uuid: "annotation-5", origin: "ai" },
      ]);
    });
    await page.waitForSelector('svg[data-obreader-paint="highlights"]');
    const capture = async () => {
      const bytes = await page.screenshot({ encoding: "binary" });
      const png = upng.default.decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const pixels = new Uint8Array(upng.default.toRGBA8(png)[0]);
      return (x, y) => Array.from(pixels.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));
    };
    let rgb = await capture();
    assert.deepEqual(rgb(68, 46), rgb(125, 46), "contained overlap has constant opacity");
    assert.deepEqual(rgb(68, 46), rgb(190, 48), "horizontal/vertical overlap has constant opacity");
    assert.notDeepEqual(rgb(68, 46), [255, 255, 255, 255], "composition did not erase the highlight");
    assert.deepEqual(rgb(322, 46), rgb(365, 46), "human mark covers AI without alpha stacking");
    assert.notDeepEqual(rgb(287, 46), rgb(365, 46), "AI still shows outside the overlap");
    await page.evaluate(() => {
      const lines = document.querySelectorAll(".textLayer > span");
      const r = document.createRange();
      r.setStart(lines[0].firstChild, 0);
      r.setEnd(lines[3].firstChild, 16);
      document.getSelection().addRange(r);
      window.selectedText = document.getSelection().toString();
    });
    await page.waitForFunction(() => document.querySelectorAll('[data-obreader-selection-painted]').length === 2);
    rgb = await capture();
    assert.deepEqual(rgb(85, 160), rgb(149, 160), "italic/normal intersection does not darken");
    assert.deepEqual(rgb(85, 160), rgb(85, 178), "adjacent selected lines do not darken");
    assert.notDeepEqual(rgb(85, 160), [255, 255, 255, 255], "selection paint is visible");
    assert.equal(await page.evaluate(() => document.getSelection().toString()), await page.evaluate(() => window.selectedText));
    await page.evaluate(() => {
      document.getSelection().removeAllRanges();
      document.querySelector(".canvasWrapper svg.highlight[fill='#ff2222']").classList.add("hidden");
      document.querySelector(".page").style.width = "462px";
      document.querySelector(".textLayer").setAttribute("data-main-rotation", "90");
    });
    await page.waitForFunction(() => !document.querySelector("[data-obreader-selection-painted]") &&
      document.querySelectorAll("[data-obreader-composited]").length === 4);
    rgb = await capture();
    assert.deepEqual(rgb(298, 46), rgb(332, 46), "underlying mark is revealed after removal");
    await page.evaluate(() => paint.dispose());
    assert.equal(await page.$$eval("[data-obreader-paint], [data-obreader-composited]", nodes => nodes.length), 0);

    await page.evaluate(() => {
      const viewer = document.querySelector("main");
      const pg = viewer.querySelector(".page");
      pg.querySelector(".canvasWrapper").replaceChildren();
      pg.querySelectorAll(".highlightEditor").forEach(editor => editor.remove());
      pg.dataset.pageNumber = 1;
      // Reproduce the saved red mark: duplicate quads, adjacent font runs with
      // different heights and a space, and another line below both runs.
      const quad = (x1, y1, x2, y2) => [x1, y1, x2, y1, x1, y2, x2, y2];
      const native = { serialize: () => ({ quadPoints: [
        ...quad(30, 26, 110, 50), ...quad(107, 29, 113, 47), ...quad(107, 26, 113, 50),
        ...quad(117, 29, 235, 47), ...quad(30, 48, 170, 68),
      ] }) };
      const basis = { width: 440, height: 255, transform: [1, 0, 0, 1, 0, 0], convertToViewportPoint: (x, y) => [x, y] };
      const livePage = { viewport: { width: 440, height: 255, scale: 1, rotation: 0, clone: () => basis } };
      pg.style.width = "440px";
      const textLayer = pg.querySelector(".textLayer");
      textLayer.removeAttribute("data-main-rotation");
      textLayer.insertAdjacentHTML("beforeend",
        '<span style="left:285px;top:120px;width:130px;font-size:18px;--font-height:18px">A separate phrase</span>');
      textLayer.insertAdjacentHTML("beforeend",
        '<span id="pdf-advances" style="left:30px;top:95px;font-size:18px;--font-height:18px">Wiya</span>');
      const isolated = { serialize: () => ({ quadPoints: quad(300, 114, 405, 144) }) };
      const advanceSpan = textLayer.querySelector("#pdf-advances");
      const canvas = pg.querySelector(".canvasWrapper").getBoundingClientRect();
      const caret = index => {
        const range = document.createRange();
        range.setStart(advanceSpan.firstChild, index);
        range.collapse(true);
        return range.getBoundingClientRect().x - canvas.left;
      };
      const browserStart = caret(1), browserEnd = caret(3);
      const advanceRect = advanceSpan.getBoundingClientRect();
      const documentStart = advanceRect.left - canvas.left;
      window.expectedHorizontal = [documentStart + advanceRect.width / 4,
        documentStart + advanceRect.width * 3 / 4, browserStart, browserEnd];
      const adjusted = { serialize: () => ({ quadPoints: quad(browserStart, 91, browserEnd, 117) }) };
      window.pdfjsLib = { OPS: { beginText: 1, endText: 2, setFont: 3, setTextMatrix: 4, showText: 5 } };
      const displayList = { lastChunk: true, fnArray: [1, 3, 4, 5, 2], argsArray: [
        null, ["documentFont", 20], [[1, 0, 0, -1, 0, 0]],
        [[{ unicode: " ", width: 250 }, { unicode: "W", width: 500 }, { unicode: "i", width: 100 },
          { unicode: "y", width: 900 }, { unicode: "a", width: 500 }, { unicode: " ", width: 250 }]], null,
      ] };
      livePage.pdfPage = {
        commonObjs: { has: () => true, get: () => ({ fontMatrix: [0.001] }) },
        _intentStates: new Map([["display", { displayReadyCapability: {}, operatorList: displayList }]]),
        getOperatorList: () => new Promise(() => {}),
      };
      createMark(20, [0, 0, 0.65, 0.4], "#ff4f5f", 0.4);
      createMark(21, [300 / 440, 114 / 255, 105 / 440, 30 / 255], "#ff4f5f", 0.4);
      createMark(22, [browserStart / 440, 91 / 255, (browserEnd - browserStart) / 440, 26 / 255], "#ff4f5f", 0.4);
      const editors = { "annotation-20": native, "annotation-21": isolated, "annotation-22": adjusted };
      window.alignedPaint = installObReaderAnnotationPaint({
        getApp: () => ({ pdfViewer: { viewer, getPageView: () => livePage },
          pdfDocument: { annotationStorage: { getRawValue: id => editors[id] } } }),
        getDocumentId: () => "saved-shape",
        getAnnotationId: id => id,
      });
      alignedPaint.schedule();
      window.rotateMark = () => {
        livePage.viewport = { ...livePage.viewport, width: 510, height: 880, scale: 2, rotation: 90 };
        pg.style.width = "255px";
        pg.style.height = "440px";
        const text = pg.querySelector('span[style*="--font-height"]');
        Object.assign(text.style, { left: "117px", top: "285px", width: "18px", height: "130px" });
        pg.querySelector("svg.highlight").setAttribute("data-main-rotation", "90");
      };
    });
    await page.waitForSelector("svg[data-obreader-paint=highlights]");
    rgb = await capture();
    const red = rgb(65, 48);
    assert.notDeepEqual(red, [255, 255, 255, 255]);
    assert.deepEqual(rgb(130, 48), red, "saved quad space between fonts is painted once");
    assert.deepEqual(rgb(200, 48), red, "saved regular and italic runs align on the same line");
    assert.deepEqual(rgb(65, 37), [255, 255, 255, 255], "excess height of a duplicate quad is trimmed");
    assert.deepEqual(rgb(65, 65), red, "the following saved line remains visible");
    assert.deepEqual(rgb(350, 137), red, "a disjoint single-quad phrase is painted");
    assert.deepEqual(rgb(350, 131), [255, 255, 255, 255], "the highlight starts below the top of the text box");
    assert.deepEqual(rgb(350, 149), red, "the full height moves toward the baseline");
    assert.deepEqual(rgb(350, 152), [255, 255, 255, 255], "the shift does not extend the highlight");
    assert.deepEqual(rgb(280, 137), [255, 255, 255, 255], "disjoint phrases stay separate");
    await page.evaluate(() => {
      const phrase = document.querySelector('span[style*="--font-height"]');
      const range = document.createRange();
      range.selectNodeContents(phrase);
      document.getSelection().addRange(range);
    });
    await page.waitForSelector("svg[data-obreader-paint=selection] path");
    const bands = await page.evaluate(() => {
      const preview = document.querySelector("[data-obreader-paint=selection] path").getBBox();
      const saved = [...document.querySelectorAll("[data-obreader-paint=highlights] defs > path")]
        .find(path => path.getAttribute("d").startsWith("M300 ")).getBBox();
      return [preview.y * 255, (preview.y + preview.height) * 255, saved.y, saved.y + saved.height];
    });
    assert.ok(Math.abs(bands[0] - bands[2]) < 0.1, "drag preview and saved highlight have the same top edge");
    assert.ok(Math.abs(bands[1] - bands[3]) < 0.1, "drag preview and saved highlight have the same bottom edge");
    await page.evaluate(() => {
      const range = document.createRange(), text = document.querySelector("#pdf-advances").firstChild;
      range.setStart(text, 1);
      range.setEnd(text, 3);
      document.getSelection().removeAllRanges();
      document.getSelection().addRange(range);
    });
    await page.waitForFunction(() => {
      const preview = document.querySelector("[data-obreader-paint=selection] path")?.getBBox();
      return preview && Math.abs(preview.x * 440 - expectedHorizontal[0]) < 0.1;
    });
    const horizontal = await page.evaluate(() => {
      const preview = document.querySelector("[data-obreader-paint=selection] path").getBBox();
      const saved = [...document.querySelectorAll("[data-obreader-paint=highlights] defs > path")]
        .map(path => path.getBBox()).find(rect => Math.abs(rect.y - 98) < 0.1);
      return [preview.x * 440, (preview.x + preview.width) * 440, saved?.x,
        saved && saved.x + saved.width, ...expectedHorizontal];
    });
    assert.ok(Math.abs(horizontal[0] - horizontal[2]) < 0.1, "the same PDF character starts both shapes");
    assert.ok(Math.abs(horizontal[1] - horizontal[3]) < 0.1, "the same PDF character ends both shapes");
    assert.ok(Math.abs(horizontal[1] - horizontal[5]) < 0.1, "the preview uses PDF glyph advances");
    assert.ok(Math.abs(horizontal[0] - horizontal[6]) > 1, "the PDF and browser advances differ in the fixture");
    await page.evaluate(() => {
      const range = document.createRange(), text = document.querySelector("#pdf-advances").firstChild;
      range.setStart(text, 1);
      range.setEnd(text, 2);
      document.getSelection().removeAllRanges();
      document.getSelection().addRange(range);
    });
    await page.waitForFunction(() => {
      const preview = document.querySelector("[data-obreader-paint=selection] path")?.getBBox();
      const spanWidth = document.querySelector("#pdf-advances").getBoundingClientRect().width;
      return preview && Math.abs(preview.width * 440 - spanWidth * 0.05) < 0.1;
    });
    assert.equal(await page.evaluate(() => document.getSelection().toString()), "i");
    await page.evaluate(() => document.getSelection().removeAllRanges());
    await page.evaluate(() => rotateMark());
    await page.waitForFunction(() => document.querySelector("[data-obreader-paint=highlights] path")?.getAttribute("transform")?.startsWith("matrix(0 1"));
    rgb = await capture();
    assert.deepEqual(rgb(227, 75), red, "the same mark survives rotation and zoom");
    assert.deepEqual(rgb(125, 330), red, "the baseline offset rotates with the text line");
    assert.deepEqual(rgb(144, 330), [255, 255, 255, 255], "rotation preserves the shifted edge");
    assert.deepEqual(rgb(270, 55), [255, 255, 255, 255], "rotation does not fill the old coordinates");
    await page.evaluate(() => alignedPaint.dispose());
    await page.evaluate(() => {
      const pg = document.querySelector(".page");
      const wrapper = pg.querySelector(".canvasWrapper"), layer = pg.querySelector(".textLayer");
      const box = { width: 440, height: 255, rotation: 0, scale: 1, transform: [1, 0, 0, 1, 0, 0],
        convertToViewportPoint: (x, y) => [x, y] };
      box.clone = () => box;
      Object.assign(pg.style, { width: "440px", height: "255px" });
      wrapper.replaceChildren();
      pg.querySelectorAll(".highlightEditor").forEach(editor => editor.remove());
      layer.removeAttribute("data-main-rotation");
      layer.innerHTML = '<span style="left:20px;top:38px;width:190px;font-size:24px;--font-height:24px">实际字形</span>';
      const canvas = document.createElement("canvas");
      canvas.width = 880;
      canvas.height = 510;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 880, 510);
      ctx.fillStyle = "black";
      for (const left of [22, 56, 91, 126, 161]) ctx.fillRect(left * 2, 42 * 2, 14 * 2, 12 * 2);
      wrapper.append(canvas);
      createMark(40, [20 / 440, 38 / 255, 190 / 440, 24 / 255], "#ffdd00", 0.4);
      const native = { serialize: () => ({ quadPoints: [20, 38, 210, 38, 20, 62, 210, 62] }) };
      const view = { viewport: box, renderingState: 3, canvas };
      window.macPaint = installObReaderAnnotationPaint({
        getApp: () => ({ pdfViewer: { viewer: document.querySelector("main"), getPageView: () => view },
          pdfDocument: { annotationStorage: { getRawValue: () => native } } }),
        getDocumentId: () => "simulated-mac-font-metrics",
        getAnnotationId: id => id,
        isMac: true,
      });
      macPaint.schedule();
    });
    await page.waitForSelector("svg[data-obreader-paint=highlights] path");
    const macBand = await page.$eval("svg[data-obreader-paint=highlights] defs > path", path => {
      const { y, height } = path.getBBox();
      return { y, height };
    });
    assert.ok(Math.abs(macBand.y + macBand.height / 2 - 48) < 0.6,
      "Mac centers the highlight on the canvas ink, including a correction upwards");
    assert.ok(Math.abs(macBand.height - 24) < 0.2, "the correction preserves highlight height");
    await page.evaluate(() => macPaint.dispose());

  } finally {
    await browser.close();
  }
});
