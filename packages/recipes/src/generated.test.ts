import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { err, ok, parseProjectId } from "@aircreach/air-reel-core";
import {
  defaultMapError,
  type AutomaticProviderContract,
  type SuspendedProviderContract,
} from "@aircreach/air-reel-engine";
import { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import {
  continueGeneratedRecipe, parseGeneratedScript, runGeneratedRecipe,
  type GeneratedPorts, type GeneratedScript,
} from "./index.js";

const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test" },
  },
  capabilities: [], determinism: "generative", fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};
const fakeAuto: AutomaticProviderContract = {
  id: "fake-auto-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-confirmed",
    license: { class: "permissive", note: "test" },
  },
  capabilities: [], determinism: "generative", fulfillment: "automatic-api",
  estimateCost: () => ({ currencyMinor: 50, quotaUnits: 1, wallClockMs: 1000 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
  execute: async (request) =>
    request.kind !== "generation"
      ? err({ kind: "validation", message: `fake-auto-gen 只支持 generation，收到 ${request.kind}` })
      : ok({
          kind: "generation" as const,
          bytes: new TextEncoder().encode(
            `auto:${request.request.sceneId}:${request.request.stage}`,
          ),
          mediaType: request.request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "commercial-confirmed" as const,
          cost: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 900 },
        }),
};

const script = (projectId: string): GeneratedScript => ({
  projectId, title: "生成混排", seed: "seed-1",
  variants: [{
    name: "vertical", width: 720, height: 1280,
    subtitle: { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
  }],
  budget: { quotaUnits: 100 },
  characters: [{
    id: "hero", name: "主角", promptTemplate: "水彩风，{prompt}",
    negativePrompt: "多余手指",
  }],
  scenes: [
    { id: "s1", title: "开场", subtitle: "字幕一", narration: "旁白一" },
    { id: "s2", title: "雨巷", subtitle: "字幕二", narration: "旁白二",
      generation: { prompt: "主角走进雨巷", kind: "video", characterIds: ["hero"], keyframe: true } },
    { id: "s3", title: "特写", subtitle: "字幕三", narration: "旁白三",
      generation: { prompt: "主角回头特写", kind: "image", characterIds: ["hero"], keyframe: false } },
  ],
});

const ports = (root: string, extra: Partial<GeneratedPorts>): GeneratedPorts => ({
  narration: {
    id: "fake-tts",
    version: "test-1",
    caps: {
      mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1,
      rights: "commercial-confirmed",
      license: { class: "permissive", note: "test" },
    },
    capabilities: [], determinism: "seeded", fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: async (request) =>
      request.kind !== "narration"
        ? err({ kind: "validation", message: `fake-tts 只支持 narration，收到 ${request.kind}` })
        : ok({
            kind: "narration" as const,
            bytes: new TextEncoder().encode(`audio:${request.text}`),
            mediaType: "audio/mpeg",
            wordBoundaries: [{ text: request.text, offsetTicks: 0, durationTicks: 120000 }],
            attempts: 1,
            cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
            provenance: {
              source: "fake-tts", license: "test", rights: "commercial-confirmed" as const, generator: "fake-tts",
              cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
            },
          }),
  },
  render: async (_id, outputName, options) => ok({
    outputPath: join(root, outputName), qaPass: true,
    qaVerdicts: { pass: true, verdicts: [] },
    executed: ["render:s1", "render:s2", "render:s3", "concat", "qa"], cached: [],
    finalHash: "d".repeat(64), durationTicks: 1800000,
    providerId: "hyperframes", sceneProviders: [], variant: options.variant,
  }),
  probeDurationSeconds: async () => ok(4),
  generationProviders: [fakeChat],
  now: () => 2_000_000,
  ...extra,
});

test("脚本校验：generation/visual 互斥、未声明角色拒绝", () => {
  assert.ok(parseGeneratedScript(script("demo")).ok);
  const bad = parseGeneratedScript({
    ...script("demo"),
    scenes: [{
      id: "s1", title: "一", subtitle: "字幕", narration: "旁白",
      visual: { file: "a.png", kind: "image", source: "x", license: "y" },
      generation: { prompt: "p", kind: "image", characterIds: [], keyframe: false },
    }],
  });
  assert.equal(bad.ok, false);
  const ghost = parseGeneratedScript({
    ...script("demo"),
    scenes: [{
      id: "s1", title: "一", subtitle: "字幕", narration: "旁白",
      generation: { prompt: "p", kind: "image", characterIds: ["ghost"], keyframe: false },
    }],
  });
  assert.equal(ghost.ok, false);
});

test("生成混排端到端（假驱动聊天中介）：关键帧审批→混排→双规格 QA", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-gen-recipe-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const driven: string[] = [];
    const report = await runGeneratedRecipe(store, bus, script("demo"), ports(root, {
      fulfillmentDriver: async (request) => {
        driven.push(`${request.sceneId}:${request.stage}:${request.prompt}`);
        return ok({
          bytes: new TextEncoder().encode(`gen:${request.sceneId}:${request.stage}`),
          mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
          cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 500 },
        });
      },
    }), { author: "air", approver: "reviewer" });
    assert.ok(report.ok, report.ok ? '' : report.error.message);
    assert.equal(report.value.status, "completed");
    if (report.value.status !== "completed") return;
    assert.deepEqual(driven, [
      "s2:keyframe:水彩风，主角走进雨巷",
      "s2:visual:水彩风，主角走进雨巷",
      "s3:visual:水彩风，主角回头特写",
    ]);
    assert.equal(report.value.generated.length, 2);
    assert.ok(report.value.generated[0]?.keyframeAsset);
    assert.deepEqual(report.value.renders.map((r) => r.variant), [null, "vertical"]);
    assert.ok(report.value.renders.every((r) => r.qaPass));
    // 账本：配音 3 + 生成 3（配额维）
    const demoId = parseProjectId("demo"); assert.ok(demoId.ok);
    const ledger = await store.readLedger(demoId.value);
    assert.ok(ledger.ok);
    const genEntries = ledger.value.filter((e) => e.actionKind.startsWith("generation-"));
    assert.equal(genEntries.length, 3);
    assert.equal(genEntries.reduce((a, e) => a + e.actual.quotaUnits, 0), 3);
    // 出处：生成素材带提示词与角色参数
    const assets = await bus.assets(demoId.value);
    assert.ok(assets.ok);
    const completed = report.value;
    const genAsset = assets.value.find(
      (a) => a.hash === completed.generated[0]?.visualAsset);
    assert.equal(genAsset?.provenance.prompt, "水彩风，主角走进雨巷");
    assert.equal(genAsset?.provenance.params?.["characterIds"], "hero");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("无驱动聊天中介挂起 awaiting，外部交付后 resume 完成；自动通道直达", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-gen-await-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const awaiting = await runGeneratedRecipe(
      store, bus, script("demo2"), ports(root, {}), { author: "air", approver: "reviewer" });
    assert.ok(awaiting.ok, awaiting.ok ? '' : awaiting.error.message);
    assert.equal(awaiting.value.status, "awaiting-fulfillment");
    if (awaiting.value.status !== "awaiting-fulfillment") return;
    assert.equal(awaiting.value.pending.length, 1);
    assert.equal(awaiting.value.pending[0]?.stage, "keyframe");
    // resume 带驱动：关键帧已请求单被复用，不重复发单
    const projectId = parseProjectId("demo2");
    assert.ok(projectId.ok);
    const resumed = await continueGeneratedRecipe(store, bus, ports(root, {
      fulfillmentDriver: async (request) => ok({
        bytes: new TextEncoder().encode(`gen:${request.sceneId}:${request.stage}`),
        mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
        license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
      }),
    }), { projectId: projectId.value, author: "air", approver: "reviewer" });
    assert.ok(resumed.ok, resumed.ok ? '' : resumed.error.message);
    assert.equal(resumed.value.status, "completed");
    const records = await store.readFulfillments(projectId.value);
    assert.ok(records.ok);
    assert.equal(records.value.filter((r) => r.status === "fulfilled").length, 3);

    // 自动 API 通道：无驱动也直达完成
    const store2 = new FileStore(join(root, "auto"));
    const bus2 = new CommandBus(store2);
    const auto = await runGeneratedRecipe(
      store2, bus2, script("demo3"),
      ports(root, { generationProviders: [fakeAuto] }),
      { author: "air", approver: "reviewer" });
    assert.ok(auto.ok, auto.ok ? '' : auto.error.message);
    assert.equal(auto.value.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
