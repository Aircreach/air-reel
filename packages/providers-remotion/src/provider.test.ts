import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyRemotionError,
  remotionProvider,
  sceneProps,
} from "./index.js";

test("契约：许可类别显式声明，与产出权利分维", () => {
  assert.equal(remotionProvider.id, "remotion");
  assert.equal(remotionProvider.caps.license.class, "source-available-restricted");
  assert.match(remotionProvider.caps.license.note, /≤3/);
  assert.equal(remotionProvider.caps.rights, "commercial-confirmed");
  assert.equal(remotionProvider.determinism, "deterministic");
  assert.ok(remotionProvider.caps.mediaKinds.includes("code-scene"));
});

test("sceneProps：键集与 composition props 契约锁定", () => {
  const props = sceneProps({
    sceneId: "s1",
    title: "标题",
    subtitle: "字幕",
    durationTicks: 600000,
    width: 720,
    height: 1280,
    fpsNum: 30,
    fpsDen: 1,
    layout: {
      titleFontPx: 76,
      titlePaddingPx: 45,
      barWidthPx: 270,
      gapPx: 28,
      subtitleFontPx: 36,
      subtitleBottomPx: 179,
      subtitleSidePx: 58,
    },
  });
  assert.deepEqual(Object.keys(props).sort(), [
    "durationTicks",
    "fpsDen",
    "fpsNum",
    "height",
    "layout",
    "sceneId",
    "subtitle",
    "title",
    "width",
  ]);
  assert.equal((props["layout"] as { subtitleBottomPx: number }).subtitleBottomPx, 179);
});

test("错误分类：许可不可重试、浏览器可重试", () => {
  assert.equal(classifyRemotionError(new Error("license required")).kind, "license");
  assert.equal(classifyRemotionError(new Error("license required")).retryable, false);
  assert.equal(classifyRemotionError(new Error("Failed to download Chrome")).kind, "browser");
  assert.equal(classifyRemotionError(new Error("webpack compile failed")).kind, "bundle");
  const mapped = remotionProvider.mapError(new Error("boom"));
  assert.equal(mapped.kind, "provider");
  assert.match(mapped.message, /remotion\[/);
});

test("estimateCost：按时长与像素缩放，货币零", () => {
  const base = remotionProvider.estimateCost({ durationTicks: 120000, width: 1280, height: 720 });
  const vertical = remotionProvider.estimateCost({ durationTicks: 120000, width: 720, height: 1280 });
  assert.ok(base.wallClockMs > 0);
  assert.equal(base.currencyMinor, 0);
  assert.ok(Math.abs(vertical.wallClockMs - base.wallClockMs) < base.wallClockMs);
});
