import assert from "node:assert/strict";
import { test } from "node:test";
import { hyperframesProvider, sceneHtml } from "./index.js";

test("契约：caps/确定性/履约方式齐全", () => {
  assert.equal(hyperframesProvider.id, "hyperframes");
  assert.equal(hyperframesProvider.determinism, "deterministic");
  assert.equal(hyperframesProvider.fulfillment, "automatic-api");
  assert.ok(hyperframesProvider.caps.mediaKinds.includes("code-scene"));
  assert.equal(hyperframesProvider.caps.rights, "commercial-confirmed");
});

test("sceneHtml：转义与 tick→秒边界量化", () => {
  const html = sceneHtml({
    sceneId: "s1", title: "<b>标题</b>", subtitle: "字幕 & 测试",
    durationTicks: 600000, width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
  });
  assert.ok(html.includes("&lt;b&gt;标题&lt;/b&gt;"));
  assert.ok(html.includes('data-duration="5.000000"'));
  assert.ok(html.includes('data-fps="30"'));
});
