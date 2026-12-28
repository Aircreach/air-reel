import assert from "node:assert/strict";
import { test } from "node:test";
import { hyperframesProvider, sceneHtml } from "./index.js";

test("契约：caps/确定性/履约方式齐全", () => {
  assert.equal(hyperframesProvider.id, "hyperframes");
  assert.equal(hyperframesProvider.determinism, "deterministic");
  assert.equal(hyperframesProvider.fulfillment, "automatic-api");
  assert.ok(hyperframesProvider.caps.mediaKinds.includes("code-scene"));
  assert.equal(hyperframesProvider.caps.rights, "commercial-confirmed");
  assert.equal(hyperframesProvider.caps.license.class, "permissive");
});

test("sceneHtml：转义与 tick→秒边界量化", () => {
  const html = sceneHtml({
    sceneId: "s1", title: "<b>标题</b>", subtitle: "字幕 & 测试",
    durationTicks: 600000, width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
    layout: {
      titleFontPx: 76, titlePaddingPx: 79, barWidthPx: 480, gapPx: 28,
      subtitleFontPx: 34, subtitleBottomPx: 52, subtitleSidePx: 79,
    },
  });
  assert.ok(html.includes("&lt;b&gt;标题&lt;/b&gt;"));
  assert.ok(html.includes('data-duration="5.000000"'));
  assert.ok(html.includes('data-fps="30"'));
});

test("estimateCost：按时长与像素缩放", () => {
  const base = hyperframesProvider.estimateCost({ durationTicks: 120000, width: 1280, height: 720 });
  const longer = hyperframesProvider.estimateCost({ durationTicks: 600000, width: 1280, height: 720 });
  assert.ok(longer.wallClockMs > base.wallClockMs * 4);
  assert.equal(base.currencyMinor, 0);
});
