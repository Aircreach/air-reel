import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed, type Tick } from "@aircreach/air-reel-core";
import { foldLog, type Command, type Layer, type ProjectMeta } from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  changedActions,
  cheapestPolicy,
  composeAt,
  defaultMapError,
  defineProvider,
  executeWithFallback,
  judgeAll,
  negotiate,
  planProject,
  validateProviderContract,
} from "./index.js";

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

test("compose：同一 F 求值场景与字幕", () => {
  const frame = composeAt(stateWith("字幕二"), 700000 as Tick);
  assert.ok(frame.ok);
  assert.equal(frame.value.scene.id, "s2");
  assert.equal(frame.value.subtitle, "字幕二");
  assert.equal(composeAt(stateWith("x"), 9999999 as Tick).ok, false);
});

test("plan：改一镜头只失效受影响子图", () => {
  const planOptions = {
    providerId: "hyperframes",
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
  };
  const before = planProject(stateWith("字幕二"), planOptions);
  const after = planProject(stateWith("改过的字幕"), planOptions);
  assert.ok(before.ok && after.ok);
  const changed = [...changedActions(before.value, after.value)].sort();
  assert.deepEqual(changed, ["concat", "qa", "render:s2"]);
});

test("negotiate：可行性过滤 + 策略选择", () => {
  const cheap = defineProvider({
    id: "cheap", caps: { mediaKinds: ["code-scene"], maxWidth: 1920, maxHeight: 1080, rights: "commercial-confirmed" },
    capabilities: ["process"], determinism: "deterministic", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 60000 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
  });
  const pricey = defineProvider({
    ...cheap, id: "pricey",
    estimateCost: () => ({ currencyMinor: 500, quotaUnits: 0, wallClockMs: 1000 }),
  });
  const wrong = defineProvider({ ...cheap, id: "wrong", caps: { mediaKinds: ["music"], maxWidth: 1920, maxHeight: 1080, rights: "commercial-confirmed" } });
  const result = negotiate({ mediaKind: "code-scene", width: 1280, height: 720, rightsRequirement: "any" }, [pricey, cheap, wrong], cheapestPolicy);
  assert.equal(result.chosen?.id, "cheap");
  assert.equal(result.rejected.length, 1);
});

test("qa：判定逐条产出结论数据", () => {
  const verdicts = judgeAll({
    durationTicks: 1200000, expectedDurationTicks: 1200000,
    width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720,
    integratedLufsX100: -1420, truePeakDbX100: -150,
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
    subtitleCueCount: 2, sceneCount: 2,
    assetsWithProvenance: 3, assetCount: 3,
  });
  assert.equal(verdicts.length, 5);
  assert.ok(verdicts.every((v) => v.pass));
});

test("契约：假第二 TTS Provider 零核心改动接入 + 降级留痕", async () => {
  // 模拟未来 providers-tts-* 包：只实现契约并注册，不改任何核心代码。
  const edgeTts = defineProvider({
    id: "tts-edge",
    caps: { mediaKinds: ["narration"], maxWidth: 0, maxHeight: 0, rights: "commercial-unconfirmed" },
    capabilities: ["net"],
    determinism: "generative",
    fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 1500 }),
    healthCheck: async () => ({ kind: "down" as const, detail: "非官方端点 403（模拟限流）" }),
    mapError: defaultMapError,
  });
  const azureTts = defineProvider({
    id: "tts-azure",
    caps: { mediaKinds: ["narration"], maxWidth: 0, maxHeight: 0, rights: "commercial-confirmed" },
    capabilities: ["net", "model-api"],
    determinism: "generative",
    fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 2, quotaUnits: 0, wallClockMs: 1200 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
  });
  const registry = new ProviderRegistry();
  assert.ok(registry.register(edgeTts).ok);
  assert.ok(registry.register(azureTts).ok);
  assert.equal(registry.register(edgeTts).ok, false);
  // 动态契约校验：缺 healthCheck 的假 Provider 入不了表
  assert.equal(validateProviderContract({ id: "broken" }).ok, false);

  const outcome = await executeWithFallback(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "any" },
    registry.list(),
    cheapestPolicy,
    async (provider) => ({ ok: true as const, value: `audio-by-${provider.id}` }),
  );
  assert.ok(outcome.ok);
  // edge 更便宜先试，健康检查 down 后自动降级 azure，且留痕
  assert.equal(outcome.result.providerId, "tts-azure");
  assert.deepEqual(
    outcome.result.attempts.map((a) => `${a.providerId}:${a.outcome}`),
    ["tts-edge:unhealthy", "tts-azure:success"],
  );
});

test("negotiate：商用要求硬过滤权利未明示通道", () => {
  const unconfirmed = defineProvider({
    id: "tts-free",
    caps: { mediaKinds: ["narration"], maxWidth: 0, maxHeight: 0, rights: "commercial-unconfirmed" },
    capabilities: ["net"], determinism: "generative", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 100 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
  });
  const confirmed = defineProvider({
    ...unconfirmed, id: "tts-paid",
    caps: { ...unconfirmed.caps, rights: "commercial-confirmed" as const },
    estimateCost: () => ({ currencyMinor: 100, quotaUnits: 0, wallClockMs: 100 }),
  });
  const personal = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "any" },
    [confirmed, unconfirmed], cheapestPolicy,
  );
  assert.equal(personal.chosen?.id, "tts-free");
  const commercial = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "commercial-confirmed" },
    [confirmed, unconfirmed], cheapestPolicy,
  );
  assert.equal(commercial.chosen?.id, "tts-paid");
  assert.equal(commercial.rejected.length, 1);
  assert.match(commercial.rejected[0]?.reason ?? "", /commercial-unconfirmed/);
  // 只有未明示通道时商用请求无可行者（不静默放行）
  const none = negotiate(
    { mediaKind: "narration", width: 0, height: 0, rightsRequirement: "commercial-confirmed" },
    [unconfirmed], cheapestPolicy,
  );
  assert.equal(none.chosen, null);
  // 动态契约校验拒绝缺 rights 的 Provider
  assert.equal(validateProviderContract({ ...unconfirmed, caps: { mediaKinds: ["narration"], maxWidth: 0, maxHeight: 0 } }).ok, false);
});

test("qa：LUFS 偏离与真峰值超限判定", () => {
  const base = {
    durationTicks: 1200000, expectedDurationTicks: 1200000,
    width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720,
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
    subtitleCueCount: 2, sceneCount: 2, assetsWithProvenance: 1, assetCount: 1,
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
    providerId: "hyperframes",
    loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
  });
  const after = planProject(stateWith("字幕二"), {
    providerId: "hyperframes",
    loudnessTarget: { integratedLufsX100: -1600, truePeakMaxDbX100: -100 },
  });
  assert.ok(before.ok && after.ok);
  assert.deepEqual([...changedActions(before.value, after.value)].sort(), ["concat", "qa"]);
});
