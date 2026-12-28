import assert from "node:assert/strict";
import { test } from "node:test";
import { err, frameRate, ok, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { foldLog, type Command, type Layer, type ProjectMeta } from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  changedActions,
  cheapestPolicy,
  defaultMapError,
  executeWithFallback,
  judgeAll,
  negotiate,
  planProject,
  validateProviderContract,
  type AutomaticProviderContract,
} from "./index.js";

// negotiate-only 假件的 execute 占位：被直调即明确失败，不假装产出。
const notExecuted: AutomaticProviderContract["execute"] = async () =>
  err({ kind: "provider", message: "negotiate-only fake 不执行" });
const narrationExecute = (id: string): AutomaticProviderContract["execute"] =>
  async (request) =>
    request.kind !== "narration"
      ? err({ kind: "validation", message: `${id} 只支持 narration` })
      : ok({
          kind: "narration" as const,
          bytes: new TextEncoder().encode(`audio-by-${id}`),
          mediaType: "audio/mpeg",
          wordBoundaries: [{ text: request.text, offsetTicks: 0, durationTicks: 120000 }],
          attempts: 1,
          cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 100 },
          provenance: {
            source: id, license: "test", rights: "commercial-confirmed" as const,
            generator: id, prompt: request.text,
            cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 100 },
          },
        });

const stateWith = (subtitle2: string) => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  const layerId = parseLayerId("structure");
  assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
  const meta: ProjectMeta = {
    id: id.value, title: "Demo", seed: seed.value,
    canvas: { width: 1280, height: 720, frameRate: rate.value },
  };
  const layer: Layer = {
    id: layerId.value, strength: 10, scope: "structure", author: "air", locksScope: false,
    opinions: {
      scenes: [
        { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000 },
        { id: "s2", title: "二", subtitle: subtitle2, narration: "旁白二", durationTicks: 600000 },
      ],
    },
  };
  const log: Command[] = [{
    id: "cmd-0" as Command["id"], expectedRevision: 0, author: "air", reason: "t",
    scope: "structure", reversibility: "reversible",
    body: { kind: "add-layer", layer },
  }];
  const state = foldLog(meta, log);
  assert.ok(state.ok);
  return state.value;
};

test("plan：改一镜头只失效受影响子图", () => {
  const planOptions = {
    providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test",
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
  };
  const before = planProject(stateWith("字幕二"), planOptions);
  const after = planProject(stateWith("改过的字幕"), planOptions);
  assert.ok(before.ok && after.ok);
  const changed = [...changedActions(before.value, after.value)].sort();
  assert.deepEqual(changed, ["concat", "qa", "render:s2"]);
});

test("negotiate：可行性过滤 + 策略选择", () => {
  const cheap: AutomaticProviderContract = {
    id: "cheap", version: "test-1", caps: { mediaKinds: ["code-scene"], maxWidth: 1920, maxHeight: 1080, rights: "commercial-confirmed", license: { class: "permissive", note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    capabilities: ["process"], determinism: "deterministic", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 60000 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: notExecuted,
  };
  const pricey: AutomaticProviderContract = {
    ...cheap, id: "pricey",
    estimateCost: () => ({ currencyMinor: 500, quotaUnits: 0, wallClockMs: 1000 }),
  };
  const wrong: AutomaticProviderContract = { ...cheap, id: "wrong", caps: { mediaKinds: ["music"], maxWidth: 1920, maxHeight: 1080, rights: "commercial-confirmed", license: { class: "permissive", note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 } };
  const result = negotiate({ mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any", licenseRequirement: "any" }, [pricey, cheap, wrong], cheapestPolicy);
  assert.equal(result.chosen?.id, "cheap");
  assert.equal(result.rejected.length, 1);
});

test("qa：判定逐条产出结论数据", () => {
  const verdicts = judgeAll({
    durationTicks: 1200000, expectedDurationTicks: 1200000,
    width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720,
    integratedLufsX100: -1420, truePeakDbX100: -150,
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 }, silent: false,
    frameRate: { num: 30, den: 1 },
    subtitleCueCount: 2, subtitledSceneCount: 2, emptySubtitleSceneIds: [], sceneCount: 2,
    referencedWithProvenance: 3, referencedCount: 3,
  });
  assert.equal(verdicts.length, 5);
  assert.ok(verdicts.every((v) => v.pass));
});

test("契约：假第二 TTS Provider 零核心改动接入 + 降级留痕", async () => {
  // 模拟未来 providers-tts-* 包：只实现契约并注册，不改任何核心代码。
  const edgeTts: AutomaticProviderContract = {
    id: "tts-edge",
    version: "test-1",
    caps: { mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1, rights: "commercial-unconfirmed", license: { class: "permissive", note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    capabilities: ["net"],
    determinism: "generative",
    fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 1500 }),
    healthCheck: async () => ({ kind: "down" as const, detail: "非官方端点 403（模拟限流）" }),
    mapError: defaultMapError,
    execute: narrationExecute("tts-edge"),
  };
  const azureTts: AutomaticProviderContract = {
    id: "tts-azure",
    version: "test-1",
    caps: { mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1, rights: "commercial-confirmed", license: { class: "permissive", note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    capabilities: ["net", "model-api"],
    determinism: "generative",
    fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 2, quotaUnits: 0, wallClockMs: 1200 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: narrationExecute("tts-azure"),
  };
  const registry = new ProviderRegistry();
  assert.ok(registry.register(edgeTts).ok);
  assert.ok(registry.register(azureTts).ok);
  assert.equal(registry.register(edgeTts).ok, false);
  // 动态契约校验：缺 healthCheck 的假 Provider 入不了表
  assert.equal(validateProviderContract({ id: "broken" }).ok, false);

  const outcome = await executeWithFallback(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "any", licenseRequirement: "any" },
    { kind: "narration", text: "你好" },
    registry.list(),
    cheapestPolicy,
  );
  assert.ok(outcome.ok);
  // edge 更便宜先试，健康检查 down 后自动降级 azure，且留痕；
  // 产出类型随请求收窄为 narration 变体（bytes/词界/出处齐全）。
  assert.equal(outcome.result.providerId, "tts-azure");
  assert.equal(new TextDecoder().decode(outcome.result.value.bytes), "audio-by-tts-azure");
  assert.equal(outcome.result.value.wordBoundaries[0]?.durationTicks, 120000);
  assert.deepEqual(
    outcome.result.attempts.map((a) => `${a.providerId}:${a.outcome}`),
    ["tts-edge:unhealthy", "tts-azure:success"],
  );
});

test("negotiate：商用要求硬过滤权利未明示通道", () => {
  const unconfirmed: AutomaticProviderContract = {
    id: "tts-free",
    version: "test-1",
    caps: { mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1, rights: "commercial-unconfirmed", license: { class: "permissive", note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    capabilities: ["net"], determinism: "generative", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 100 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: notExecuted,
  };
  const confirmed: AutomaticProviderContract = {
    ...unconfirmed, id: "tts-paid",
    version: "test-1",
    caps: { ...unconfirmed.caps, rights: "commercial-confirmed" as const },
    estimateCost: () => ({ currencyMinor: 100, quotaUnits: 0, wallClockMs: 100 }),
  };
  const personal = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "any", licenseRequirement: "any" },
    [confirmed, unconfirmed], cheapestPolicy,
  );
  assert.equal(personal.chosen?.id, "tts-free");
  const commercial = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "commercial-confirmed", licenseRequirement: "any" },
    [confirmed, unconfirmed], cheapestPolicy,
  );
  assert.equal(commercial.chosen?.id, "tts-paid");
  assert.equal(commercial.rejected.length, 1);
  assert.match(commercial.rejected[0]?.reason ?? "", /commercial-unconfirmed/);
  // 只有未明示通道时商用请求无可行者（不静默放行）
  const none = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "commercial-confirmed", licenseRequirement: "any" },
    [unconfirmed], cheapestPolicy,
  );
  assert.equal(none.chosen, null);
  // 动态契约校验拒绝缺 rights 的 Provider
  assert.equal(validateProviderContract({ ...unconfirmed, caps: { mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1 } }).ok, false);
});

test("qa：LUFS 偏离与真峰值超限判定", () => {
  const base = {
    durationTicks: 1200000, expectedDurationTicks: 1200000,
    width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720,
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 }, silent: false,
    frameRate: { num: 30, den: 1 },
    subtitleCueCount: 2, subtitledSceneCount: 2, emptySubtitleSceneIds: [], sceneCount: 2,
    referencedWithProvenance: 1, referencedCount: 1,
  };
  const quiet = judgeAll({ ...base, integratedLufsX100: -2000, truePeakDbX100: -300 });
  assert.equal(quiet.find((v) => v.checkId === "loudness-lufs")?.pass, false);
  const hot = judgeAll({ ...base, integratedLufsX100: -1400, truePeakDbX100: -50 });
  assert.equal(hot.find((v) => v.checkId === "loudness-lufs")?.pass, false);
  const good = judgeAll({ ...base, integratedLufsX100: -1390, truePeakDbX100: -120 });
  const verdict = good.find((v) => v.checkId === "loudness-lufs");
  assert.equal(verdict?.pass, true);
  assert.match(verdict?.measured ?? "", /LUFS/);
  assert.match(verdict?.threshold ?? "", /-14\.00/);
});

test("plan：改响度目标只失效 concat+qa，不重渲镜头", () => {
  const before = planProject(stateWith("字幕二"), {
    providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test",
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
  });
  const after = planProject(stateWith("字幕二"), {
    providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test",
    loudnessTarget: { integratedLufsX100: -1600, truePeakMaxDbX100: -100 },
  });
  assert.ok(before.ok && after.ok);
  assert.deepEqual([...changedActions(before.value, after.value)].sort(), ["concat", "qa"]);
});

test("negotiate：许可要求硬过滤受限许可通道，策略也可过滤", () => {
  const restricted: AutomaticProviderContract = {
    id: "remotion-like",
    version: "test-1",
    caps: {
      mediaKinds: ["code-scene"], maxWidth: 3840, maxHeight: 2160,
      rights: "commercial-confirmed",
      license: { class: "source-available-restricted", note: "个人/≤3人免费" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
    },
    capabilities: ["process"], determinism: "deterministic", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 100 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: notExecuted,
  };
  const permissive: AutomaticProviderContract = {
    ...restricted, id: "hyperframes-like",
    version: "test-1",
    caps: { ...restricted.caps, license: { class: "permissive" as const, note: "Apache-2.0" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 200 }),
  };
  const anyLicense = negotiate(
    { mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any", licenseRequirement: "any" },
    [permissive, restricted], cheapestPolicy,
  );
  assert.equal(anyLicense.chosen?.id, "remotion-like");
  const permissiveOnly = negotiate(
    { mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any", licenseRequirement: "permissive-only" },
    [permissive, restricted], cheapestPolicy,
  );
  assert.equal(permissiveOnly.chosen?.id, "hyperframes-like");
  assert.match(permissiveOnly.rejected[0]?.reason ?? "", /source-available-restricted/);
  // 只有受限通道时 permissive-only 无可行者，不静默放行
  const none = negotiate(
    { mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any", licenseRequirement: "permissive-only" },
    [restricted], cheapestPolicy,
  );
  assert.equal(none.chosen, null);
  // 策略层过滤：偏好宽松许可的策略把受限通道排后
  const preferPermissive = {
    name: "prefer-permissive",
    score: (cost: { wallClockMs: number }, provider: { caps: { license: { class: string } } }) =>
      cost.wallClockMs + (provider.caps.license.class === "permissive" ? 0 : 100000),
  };
  const byPolicy = negotiate(
    { mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any", licenseRequirement: "any" },
    [restricted, permissive], preferPermissive,
  );
  assert.equal(byPolicy.chosen?.id, "hyperframes-like");
  // 动态契约校验拒绝缺 license 的 Provider
  assert.equal(
    validateProviderContract({
      ...restricted,
      caps: { mediaKinds: ["code-scene"], maxWidth: 1, maxHeight: 1, rights: "commercial-confirmed" },
    }).ok,
    false,
  );
});

test("layout：基础规格复现一期排版，竖屏安全区生效", async () => {
  const { layoutFor } = await import("./index.js");
  const base = layoutFor(
    { width: 1280, height: 720, frameRate: { num: 30, den: 1 } },
    { bottomPermille: 72, sidePermille: 62, fontPermille: 47 },
  );
  assert.equal(base.titleFontPx, 76);
  assert.equal(base.subtitleFontPx, 34);
  assert.equal(base.subtitleBottomPx, 52);
  const vertical = layoutFor(
    { width: 720, height: 1280, frameRate: { num: 30, den: 1 } },
    { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
  );
  assert.equal(vertical.subtitleBottomPx, 179);
  assert.equal(vertical.subtitleFontPx, 36);
  assert.ok(vertical.titleFontPx <= 76);
});

test("plan：variant 派生只失效该规格子图，基础缓存键不变", () => {
  const state = stateWith("字幕二");
  const withVariants = (() => {
    const layerId = parseLayerId("variants");
    assert.ok(layerId.ok);
    const layer: Layer = {
      id: layerId.value, strength: 15, scope: "variants", author: "air", locksScope: false,
      opinions: {
        "variant.vertical.canvas": { width: 720, height: 1280 },
        "variant.vertical.subtitle": { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
      },
    };
    const log: Command[] = [
      ...state.layers.map((l, i) => ({
        id: `cmd-${i}` as Command["id"], expectedRevision: i, author: "air", reason: "t",
        scope: l.scope, reversibility: "reversible" as const,
        body: { kind: "add-layer" as const, layer: l },
      })),
      {
        id: "cmd-v" as Command["id"], expectedRevision: state.layers.length, author: "air",
        reason: "t", scope: "variants", reversibility: "reversible" as const,
        body: { kind: "add-layer" as const, layer },
      },
    ];
    const folded = foldLog(state.meta, log);
    assert.ok(folded.ok);
    return folded.value;
  })();
  const loudnessTarget = { integratedLufsX100: -1400, truePeakMaxDbX100: -100 };
  const baseBefore = planProject(state, { providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test", loudnessTarget });
  const baseAfter = planProject(withVariants, { providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test", loudnessTarget });
  const vertical = planProject(withVariants, {
    providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test", loudnessTarget, variant: "vertical",
  });
  assert.ok(baseBefore.ok && baseAfter.ok && vertical.ok);
  // 加变体意见不改变基础规格计划（缓存不失效）
  assert.deepEqual(
    baseAfter.value.actions.map((a) => a.cacheKey),
    baseBefore.value.actions.map((a) => a.cacheKey),
  );
  // 竖屏计划画布与布局进载荷，缓存键与基础不同
  const verticalScene = vertical.value.actions[0];
  assert.ok(verticalScene);
  const payload = verticalScene.payload as { canvas: { width: number }; variant: string };
  assert.equal(payload.canvas.width, 720);
  assert.equal(payload.variant, "vertical");
  assert.notEqual(verticalScene.cacheKey, baseAfter.value.actions[0]?.cacheKey);
  // 未声明变体计划直接失败
  assert.equal(
    planProject(withVariants, { providerId: "hyperframes", providerFingerprint: "hyperframes@test-1", ffmpegVersion: "ffmpeg-test", loudnessTarget, variant: "nope" }).ok,
    false,
  );
});
