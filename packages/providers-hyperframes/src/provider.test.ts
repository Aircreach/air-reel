import assert from "node:assert/strict";
import { test } from "node:test";
import { validateProviderContract } from "@aircreach/air-reel-engine";
import { buildChildEnv, hyperframesProvider, runProcess, sceneHtml } from "./index.js";

test("契约：caps/确定性/履约方式齐全，validate 通过，execute 变体匹配", async () => {
  assert.equal(hyperframesProvider.id, "hyperframes");
  assert.equal(hyperframesProvider.determinism, "deterministic");
  assert.equal(hyperframesProvider.fulfillment, "automatic-api");
  assert.ok(hyperframesProvider.caps.mediaKinds.includes("code-scene"));
  assert.equal(hyperframesProvider.caps.rights, "commercial-confirmed");
  assert.equal(hyperframesProvider.caps.license.class, "permissive");
  assert.ok(validateProviderContract(hyperframesProvider).ok);
  assert.equal(typeof hyperframesProvider.execute, "function");
  // 异 kind 请求明确拒绝（不真渲染、不静默产出别的形状）。
  const wrong = await hyperframesProvider.execute({ kind: "narration", text: "x" });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.error.message, /只支持 code-scene/);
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
  const base = hyperframesProvider.estimateCost({ mediaKind: "code-scene", durationTicks: 120000, width: 1280, height: 720 });
  const longer = hyperframesProvider.estimateCost({ mediaKind: "code-scene", durationTicks: 600000, width: 1280, height: 720 });
  assert.ok(longer.wallClockMs > base.wallClockMs * 4);
  assert.equal(base.currencyMinor, 0);
});

test("子进程 env 白名单：只传必要变量，不继承全部 env", () => {
  const env = buildChildEnv(
    { TMPDIR: "/work/tmp" },
    {
      PATH: "/usr/bin",
      HOME: "/home/x",
      https_proxy: "http://proxy:8080",
      SECRET_TOKEN: "should-not-leak",
      AWS_SECRET_ACCESS_KEY: "should-not-leak",
    },
  );
  assert.equal(env["PATH"], "/usr/bin");
  assert.equal(env["https_proxy"], "http://proxy:8080");
  assert.equal(env["TMPDIR"], "/work/tmp");
  assert.equal(env["SECRET_TOKEN"], undefined);
  assert.equal(env["AWS_SECRET_ACCESS_KEY"], undefined);
});

test("子进程：已 abort 不启动、超时杀进程组", async () => {
  const controller = new AbortController();
  controller.abort();
  const aborted = await runProcess("/bin/sh", ["-c", "sleep 5"], {}, controller.signal, 1000, 100);
  assert.equal(aborted.ok, false);
  if (!aborted.ok) assert.equal(aborted.error.kind, "capability");
  const started = Date.now();
  const timedOut = await runProcess("/bin/sh", ["-c", "sleep 30"], {}, undefined, 300, 200);
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.match(timedOut.error.message, /超时/);
  assert.ok(Date.now() - started < 10000);
});
