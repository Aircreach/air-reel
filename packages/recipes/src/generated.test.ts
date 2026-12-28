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
import { AirReelService, CommandBus, FileStore } from "@aircreach/air-reel-platform";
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
    firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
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
    firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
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
            `auto:${request.request.sceneId}:${request.request.stage}:${request.request.anchorRole ?? request.request.candidateIndex}`,
          ),
          mediaType: request.request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "commercial-confirmed" as const,
          cost: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 900 },
        }),
};


// QA 动态五项全过 + 挑片（ADR-024：配方不代 QA/不代选，测试扮演评审）
const qaAndSelectAll = async (
  service: AirReelService, projectId: never, revision: number,
): Promise<void> => {
  const list = await service.takeList(projectId);
  assert.ok(list.ok, list.ok ? "" : list.error.message);
  const sets = (list.value as { takeSets: {
    shotId: string; selectedTakeId: string | null;
    takes: { id: string; assetHash: string }[];
  }[] }).takeSets;
  for (const set of sets) {
    if (set.selectedTakeId !== null) continue;
    const take = set.takes[0];
    assert.ok(take, set.shotId);
    const check = await service.continuityRecord(projectId, {
      checkId: `chk-${set.shotId}-${take.id}`, shotId: set.shotId,
      takeId: take.id, referenceRole: "style",
      referenceAsset: take.assetHash, frameAsset: take.assetHash,
      verdict: "pass",
      qualityItems: ["action-density", "beat-accent", "upper-body",
        "cloth-physics", "anchor-pose-keyframe"]
        .map((item) => `${item}:pass`),
      reviewerKind: "human", reviewerId: "reviewer", note: "动态项全过",
    } as never, `chk-${set.shotId}`, revision);
    assert.ok(check.ok, check.ok ? "" : check.error.message);
    const selected = await service.takeSelect(
      projectId, set.shotId, take.id, `sel-${set.shotId}`, revision,
      undefined, "reviewer");
    assert.ok(selected.ok, selected.ok ? "" : selected.error.message);
  }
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
    firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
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

test("生成混排端到端（假驱动聊天中介）：双锚审批→多候选→QA挑片→双规格 QA", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-gen-recipe-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const driven: string[] = [];
    const report = await runGeneratedRecipe(store, bus, script("demo"), ports(root, {
      fulfillmentDriver: async (request) => {
        driven.push(`${request.sceneId}:${request.stage}:${request.anchorRole ?? request.candidateIndex}`);
        return ok({
          bytes: new TextEncoder().encode(
            `gen:${request.sceneId}:${request.stage}:${request.anchorRole ?? request.candidateIndex}`),
          mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
          cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 500 },
        });
      },
    }), { author: "air", approver: "reviewer" });
    assert.ok(report.ok, report.ok ? '' : report.error.message);
    assert.equal(report.value.status, "awaiting-selection");
    assert.deepEqual(driven, [
      "s2:keyframe:first-frame", "s2:keyframe:last-frame",
      "s2:visual:0", "s2:visual:1", "s2:visual:2",
      "s3:visual:0", "s3:visual:1", "s3:visual:2",
    ]);
    const demoId0 = parseProjectId("demo"); assert.ok(demoId0.ok);
    const service = new AirReelService(store, bus, { now: () => 2_000_000 });
    await qaAndSelectAll(service, demoId0.value as never, report.value.revision);
    const resumed = await continueGeneratedRecipe(store, bus, ports(root, {
      fulfillmentDriver: async () => { throw new Error("不应再驱动"); },
    }), { projectId: demoId0.value, author: "air", approver: "reviewer" });
    assert.ok(resumed.ok, resumed.ok ? '' : resumed.error.message);
    assert.equal(resumed.value.status, "completed");
    if (resumed.value.status !== "completed") return;
    assert.equal(resumed.value.generated.length, 2);
    assert.ok(resumed.value.generated[0]?.keyframeAsset);
    assert.deepEqual(resumed.value.renders.map((r) => r.variant), [null, "vertical"]);
    assert.ok(resumed.value.renders.every((r) => r.qaPass));
    // 账本：配音 3 + 生成 8（双锚 2 + 两镜各 3 候选，配额维）
    const demoId = parseProjectId("demo"); assert.ok(demoId.ok);
    const ledger = await store.readLedger(demoId.value);
    assert.ok(ledger.ok);
    const genEntries = ledger.value.filter((e) => e.actionKind.startsWith("generation-"));
    assert.equal(genEntries.length, 8);
    assert.equal(genEntries.reduce((a, e) => a + e.actual.quotaUnits, 0), 8);
    // 出处：生成素材带提示词与角色参数
    const assets = await bus.assets(demoId.value);
    assert.ok(assets.ok);
    const completed = resumed.value;
    const genAsset = assets.value.find(
      (a) => a.hash === completed.generated[0]?.visualAsset);
    assert.match(genAsset?.provenance.prompt ?? "", /水彩风，主角走进雨巷/);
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
    assert.equal(awaiting.value.pending.length, 2);
    assert.deepEqual(awaiting.value.pending.map((p) => p.anchorRole),
      ["first-frame", "last-frame"]);
    // resume 带驱动：关键帧已请求单被复用，不重复发单
    const projectId = parseProjectId("demo2");
    assert.ok(projectId.ok);
    const resumed = await continueGeneratedRecipe(store, bus, ports(root, {
      fulfillmentDriver: async (request) => ok({
        bytes: new TextEncoder().encode(
          `gen:${request.sceneId}:${request.stage}:${request.anchorRole ?? request.candidateIndex}`),
        mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
        license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
      }),
    }), { projectId: projectId.value, author: "air", approver: "reviewer" });
    assert.ok(resumed.ok, resumed.ok ? '' : resumed.error.message);
    assert.equal(resumed.value.status, "awaiting-selection");
    const service = new AirReelService(store, bus, { now: () => 2_000_000 });
    await qaAndSelectAll(service, projectId.value as never, resumed.value.revision);
    const done = await continueGeneratedRecipe(store, bus, ports(root, {}),
      { projectId: projectId.value, author: "air", approver: "reviewer" });
    assert.ok(done.ok, done.ok ? '' : done.error.message);
    assert.equal(done.value.status, "completed");
    const records = await store.readFulfillments(projectId.value);
    assert.ok(records.ok);
    assert.equal(records.value.filter((r) => r.status === "fulfilled").length, 8);

    // 自动 API 通道：无驱动也直达候选交付（挑片仍须 QA）
    const store2 = new FileStore(join(root, "auto"));
    const bus2 = new CommandBus(store2);
    const auto = await runGeneratedRecipe(
      store2, bus2, script("demo3"),
      ports(root, { generationProviders: [fakeAuto] }),
      { author: "air", approver: "reviewer" });
    assert.ok(auto.ok, auto.ok ? '' : auto.error.message);
    assert.equal(auto.value.status, "awaiting-selection");
    const demo3 = parseProjectId("demo3"); assert.ok(demo3.ok);
    const service2 = new AirReelService(store2, bus2, { now: () => 2_000_000 });
    await qaAndSelectAll(service2, demo3.value as never, auto.value.revision);
    const autoDone = await continueGeneratedRecipe(store2, bus2,
      ports(root, { generationProviders: [fakeAuto] }),
      { projectId: demo3.value, author: "air", approver: "reviewer" });
    assert.ok(autoDone.ok, autoDone.ok ? '' : autoDone.error.message);
    assert.equal(autoDone.value.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
