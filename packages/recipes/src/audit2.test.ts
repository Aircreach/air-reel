import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
  continueGeneratedRecipe, readContainedRecipeFile, runExplainerRecipe,
  runGeneratedRecipe, type GeneratedPorts, type GeneratedScript,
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

const narrationProvider = (
  execute?: AutomaticProviderContract["execute"],
): AutomaticProviderContract => ({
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
  execute: execute ?? (async (request) =>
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
            source: "fake-tts", license: "test", rights: "commercial-confirmed" as const,
            generator: "fake-tts",
            cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
          },
        })),
});

const ports = (root: string, extra: Partial<GeneratedPorts> = {}): GeneratedPorts => ({
  narration: narrationProvider(),
  render: async (_id, outputName, options) => ok({
    outputPath: join(root, outputName), qaPass: true,
    qaVerdicts: { pass: true, verdicts: [] },
    executed: ["concat", "qa"], cached: [],
    finalHash: "d".repeat(64), durationTicks: 1200000,
    providerId: "hyperframes", sceneProviders: [], variant: options.variant,
  }),
  probeDurationSeconds: async () => ok(4),
  generationProviders: [fakeChat],
  fulfillmentDriver: async (request) => ok({
    bytes: new TextEncoder().encode(`gen:${request.sceneId}:${request.stage}:${request.anchorRole ?? request.candidateIndex}`),
    mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
    license: "test-license", rights: "unconfirmed" as const, deliveredBy: "fake-driver",
    cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 500 },
  }),
  now: () => 2_000_000,
  ...extra,
});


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
  projectId, title: "生成混排", seed: "seed-1", budget: { quotaUnits: 100 },
  scenes: [
    { id: "s1", title: "开场", subtitle: "字幕一", narration: "旁白一" },
    {
      id: "s2", title: "雨巷", subtitle: "字幕二", narration: "旁白二",
      generation: { prompt: "主角走进雨巷", kind: "video", characterIds: [], keyframe: true },
    },
  ],
});

test("关键帧默认不自批：awaiting-approval → 外部审批 → resume 放行", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-gen-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const report = await runGeneratedRecipe(
      store, bus, script("demo"), ports(root), { author: "air" });
    assert.ok(report.ok, report.ok ? "" : report.error.message);
    assert.equal(report.value.status, "awaiting-approval");
    if (report.value.status !== "awaiting-approval") return;
    assert.equal(report.value.pending.length, 1);
    const pending = report.value.pending[0];
    assert.ok(pending);
    // visual 请求尚未发出（未批不放行）
    const id = parseProjectId("demo");
    assert.ok(id.ok);
    const records = await store.readFulfillments(id.value);
    assert.ok(records.ok);
    assert.deepEqual(
      records.value.map((r) => `${r.request.stage}:${r.request.anchorRole}:${r.status}`),
      ["keyframe:first-frame:fulfilled", "keyframe:last-frame:fulfilled"],
    );
    // 外部审批（与作者不同的人）后 resume，无 approver 也放行已批提案
    const service = new AirReelService(store, bus, { now: () => 2_000_000 });
    const approved = await service.approve(
      id.value, pending.proposalId as never, pending.proposalHash,
      "external-approve-1", report.value.revision, "human-reviewer",
    );
    assert.ok(approved.ok, approved.ok ? "" : approved.error.message);
    const resumed = await continueGeneratedRecipe(
      store, bus, ports(root), { projectId: id.value, author: "air" });
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.error.message);
    // 候选交付后挂起挑片：QA+选片后 resume 才完成
    assert.equal(resumed.value.status, "awaiting-selection");
    await qaAndSelectAll(service, id.value as never, resumed.value.revision);
    const done = await continueGeneratedRecipe(
      store, bus, ports(root), { projectId: id.value, author: "air" });
    assert.ok(done.ok, done.ok ? "" : done.error.message);
    assert.equal(done.value.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("关键帧代批语义：approver 与作者同名不代批，显式 autoApprove 才自批", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-auto-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const report = await runGeneratedRecipe(
      store, bus, script("demo"), ports(root), { author: "air", approver: "air" });
    assert.ok(report.ok, report.ok ? "" : report.error.message);
    assert.equal(report.value.status, "awaiting-approval");
    const id = parseProjectId("demo");
    assert.ok(id.ok);
    const resumed = await continueGeneratedRecipe(
      store, bus, ports(root),
      { projectId: id.value, author: "air", autoApprove: true });
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.error.message);
    assert.equal(resumed.value.status, "awaiting-selection");
    const service = new AirReelService(store, bus, { now: () => 2_000_000 });
    await qaAndSelectAll(service, id.value as never, resumed.value.revision);
    const done = await continueGeneratedRecipe(
      store, bus, ports(root),
      { projectId: id.value, author: "air", autoApprove: true });
    assert.ok(done.ok, done.ok ? "" : done.error.message);
    assert.equal(done.value.status, "completed");
    // 审批留痕：approver=air（自批显式标志下）
    const proposals = await bus.proposals(id.value);
    assert.ok(proposals.ok);
    const keyframe = proposals.value.find((p) => p.status === "applied");
    assert.equal(keyframe?.approval?.approver, "air");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("配方文件引用限制：绝对路径/../穿越/symlink 逃逸拒绝，先查扩展名", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-files-"));
  try {
    const base = join(root, "base");
    await mkdir(join(base, "assets"), { recursive: true });
    await writeFile(join(base, "assets", "a.png"), "png-bytes");
    await writeFile(join(root, "outside.png"), "outside");
    await symlink(join(root, "outside.png"), join(base, "escape.png"));
    const media = { ".png": "image/png" };
    assert.ok((await readContainedRecipeFile(base, "assets/a.png", media)).ok);
    assert.equal((await readContainedRecipeFile(base, "../outside.png", media)).ok, false);
    assert.equal(
      (await readContainedRecipeFile(base, join(root, "outside.png"), media)).ok, false);
    assert.equal((await readContainedRecipeFile(base, "escape.png", media)).ok, false);
    // 扩展名先于读文件：不存在的 .txt 报扩展名而非不存在
    const badExt = await readContainedRecipeFile(base, "nope.txt", media);
    assert.equal(badExt.ok, false);
    if (!badExt.ok) assert.match(badExt.error.message, /扩展名不支持/);
    assert.equal((await readContainedRecipeFile(base, "missing.png", media)).ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("本地导入素材权利：脚本未声明 unknown，声明则如实登记", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-rights-"));
  try {
    await writeFile(join(root, "a.png"), "png-bytes");
    const run = async (projectId: string, rights?: "commercial-confirmed") => {
      const store = new FileStore(join(root, projectId));
      const bus = new CommandBus(store);
      const report = await runExplainerRecipe(store, bus, {
        projectId, title: "讲解", seed: "seed-1",
        scenes: [{
          id: "s1", title: "一", subtitle: "字幕", narration: "旁白",
          visual: {
            file: "a.png", kind: "image", source: "本地导入", license: "自有",
            ...(rights ? { rights } : {}),
          },
        }],
      }, ports(root), { baseDir: root, author: "air", renderVariants: false });
      assert.ok(report.ok, report.ok ? "" : report.error.message);
      const id = parseProjectId(projectId);
      assert.ok(id.ok);
      const assets = await bus.assets(id.value);
      assert.ok(assets.ok);
      return assets.value.find((a) => a.mediaType === "image/png")?.provenance.rights;
    };
    assert.equal(await run("demo-unknown"), "unknown");
    assert.equal(await run("demo-declared", "commercial-confirmed"), "commercial-confirmed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("账本 append 失败上抛：生成/讲解配方不忽略", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-ledger-"));
  try {
    // 合成时把 ledger.jsonl 换成目录，append 必失败
    const sabotage = (projectId: string) => narrationProvider(async (request) => {
      const ledgerPath = join(root, "projects", projectId, "ledger.jsonl");
      await rm(ledgerPath, { force: true });
      await mkdir(ledgerPath, { recursive: true });
      if (request.kind !== "narration") {
        return err({ kind: "validation", message: "fake-tts 只支持 narration" });
      }
      return ok({
        kind: "narration" as const,
        bytes: new TextEncoder().encode(`audio:${request.text}`),
        mediaType: "audio/mpeg", wordBoundaries: [], attempts: 1,
        cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
        provenance: {
          source: "fake-tts", license: "test", rights: "commercial-confirmed" as const,
          generator: "fake-tts",
          cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
        },
      });
    });
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const gen = await runGeneratedRecipe(
      store, bus, script("demo-gen"),
      ports(root, { narration: sabotage("demo-gen") }),
      { author: "air", approver: "reviewer" });
    assert.equal(gen.ok, false);
    const explainer = await runExplainerRecipe(store, bus, {
      projectId: "demo-exp", title: "讲解", seed: "seed-1",
      scenes: [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白" }],
    }, { ...ports(root), narration: sabotage("demo-exp") }, { author: "air" });
    assert.equal(explainer.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
