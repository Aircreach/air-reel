import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed,
  type AssetHash, type JsonValue, type ProjectId,
} from "@aircreach/air-reel-core";
import type { AssetRights } from "@aircreach/air-reel-domain";
import { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import { checkRenderGate } from "./render.js";

interface Ctx {
  readonly store: FileStore;
  readonly bus: CommandBus;
  readonly id: ProjectId;
}

async function project(
  root: string, projectId: string, opinions: Record<string, JsonValue>,
): Promise<Ctx> {
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const id = parseProjectId(projectId);
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  const layerId = parseLayerId("structure");
  assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
  assert.ok((await bus.createProject({
    id: id.value, title: "Demo", seed: seed.value,
    canvas: { width: 1280, height: 720, frameRate: rate.value },
  })).ok);
  assert.ok((await bus.dispatch(id.value, {
    id: "cmd-0" as never, expectedRevision: 0, author: "air", reason: "结构",
    scope: "structure", reversibility: "reversible",
    body: {
      kind: "add-layer",
      layer: {
        id: layerId.value, strength: 10, scope: "structure", author: "air",
        locksScope: false, opinions,
      },
    },
  })).ok);
  return { store, bus, id: id.value };
}

async function register(
  ctx: Ctx, bytes: Uint8Array, rights: AssetRights, putBlob = true,
): Promise<AssetHash> {
  const hash = hashBytes(bytes);
  if (putBlob) assert.ok((await ctx.store.putBlob(bytes)).ok);
  assert.ok((await ctx.bus.registerAsset(ctx.id, {
    hash, mediaType: "image/png", byteLength: bytes.length,
    provenance: {
      source: "test", license: "test", rights,
      cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    },
  })).ok);
  return hash;
}

const gate = async (ctx: Ctx, rights: "any" | "commercial-confirmed" = "any") => {
  const state = await ctx.bus.state(ctx.id);
  assert.ok(state.ok);
  return checkRenderGate(ctx.store, ctx.bus, ctx.id, state.value, null, rights);
};
const scene = (extra: Record<string, JsonValue> = {}): Record<string, JsonValue> => ({
  id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000,
  ...extra,
});

test("渲染权利门：未登记/blob 缺失/商用权利未确认拒绝，any 放行已登记", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-gate-"));
  try {
    const visualBytes = new TextEncoder().encode("visual-bytes");
    const visualHash = hashBytes(visualBytes);
    // 未登记（blob 在也不行）
    const unregistered = await project(root, "p-unregistered", {
      scenes: [scene({ visualAsset: visualHash, visualKind: "image" })],
    });
    await unregistered.store.putBlob(visualBytes);
    const r1 = await gate(unregistered);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.match(r1.error.message, /未登记/);
    // 已登记 unknown：any 过、commercial-confirmed 拒绝并列出素材与出路
    const unknown = await project(root, "p-unknown", {
      scenes: [scene({ visualAsset: visualHash, visualKind: "image" })],
    });
    await register(unknown, visualBytes, "unknown");
    assert.ok((await gate(unknown, "any")).ok);
    const r2 = await gate(unknown, "commercial-confirmed");
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.match(r2.error.message, /rights=unknown/);
      assert.match(r2.error.message, /换用权利已确认素材/);
    }
    // 已登记但 blob 缺失
    const missing = await project(root, "p-missing", {
      scenes: [scene({ visualAsset: hashBytes(new TextEncoder().encode("ghost")), visualKind: "image" })],
    });
    await register(missing, new TextEncoder().encode("ghost"), "commercial-confirmed", false);
    const r3 = await gate(missing);
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.match(r3.error.message, /blob 缺失/);
    // 角色参考未登记同样拒绝
    const refHash = hashBytes(new TextEncoder().encode("ref"));
    const character = await project(root, "p-character", {
      characters: [{
        id: "hero", name: "主角", referenceSet: [refHash].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })),
        promptTemplate: "{prompt}", negativePrompt: "",
      }],
      scenes: [scene({
        visualAsset: visualHash, visualKind: "image",
        generation: { prompt: "p", kind: "image", characterIds: ["hero"], keyframe: false },
      })],
    });
    await register(character, visualBytes, "commercial-confirmed");
    const r4 = await gate(character, "commercial-confirmed");
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.match(r4.error.message, /character-reference/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("渲染硬门：配音失效/生成未履约/配音超场景时长拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-hard-"));
  try {
    const stale = await project(root, "p-stale", {
      scenes: [scene({ narrationStale: true })],
    });
    const r1 = await gate(stale);
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.match(r1.error.message, /配音已失效/);

    const unfulfilled = await project(root, "p-unfulfilled", {
      scenes: [scene({
        generation: { prompt: "p", kind: "video", characterIds: [], keyframe: false },
      })],
    });
    const r2 = await gate(unfulfilled);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.match(r2.error.message, /未履约/);

    // 3 秒配音塞进 1 秒场景：拒绝；4 秒场景放行
    const audioPath = join(root, "tone.mp3");
    const made = spawnSync("ffmpeg", [
      "-hide_banner", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-codec:a", "libmp3lame", audioPath,
    ], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const { readFile } = await import("node:fs/promises");
    const audioBytes = await readFile(audioPath);
    const audioHash = hashBytes(audioBytes);
    const tooLong = await project(root, "p-long", {
      scenes: [scene({ durationTicks: 120000, narrationAsset: audioHash })],
    });
    await register(tooLong, audioBytes, "unconfirmed");
    const r3 = await gate(tooLong);
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.match(r3.error.message, /配音时长/);
    const fits = await project(root, "p-fits", {
      scenes: [scene({ durationTicks: 480000, narrationAsset: audioHash })],
    });
    await register(fits, audioBytes, "unconfirmed");
    assert.ok((await gate(fits)).ok);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI：dispatch 改名、未知 flag、init 画布、outputName 穿越拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-cli-"));
  const main = fileURLToPath(new URL("./main.js", import.meta.url));
  const run = (args: string[]) =>
    spawnSync(process.execPath, [main, ...args], { encoding: "utf8" });
  try {
    const odd = run(["init", root, "demo", "标题", "641", "720"]);
    assert.notEqual(odd.status, 0);
    assert.match(odd.stderr, /正偶数/);
    const okInit = run(["init", root, "demo", "标题", "640", "360"]);
    assert.equal(okInit.status, 0, okInit.stderr);
    const oldName = run(["apply", root, "demo", "cmd.json"]);
    assert.notEqual(oldName.status, 0);
    assert.match(oldName.stderr, /dispatch/);
    assert.match(oldName.stderr, /绕提案审批/);
    const unknownFlag = run(["render", root, "demo", "out.mp4", "--bogus", "x"]);
    assert.notEqual(unknownFlag.status, 0);
    assert.match(unknownFlag.stderr, /未知参数 --bogus/);
    const traversal = run(["recipe", root, "script.json", "../evil.mp4"]);
    assert.notEqual(traversal.status, 0);
    assert.match(traversal.stderr, /outputName 不合法/);
    const genTraversal = run(["gen-resume", root, "demo", "a/b.mp4"]);
    assert.notEqual(genTraversal.status, 0);
    assert.match(genTraversal.stderr, /outputName 不合法/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("实际 provider 如实上报：视觉镜头 ffmpeg（契约 id）进 outcome/QA/账本，缓存同理", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-provider-"));
  try {
    const { readFile } = await import("node:fs/promises");
    const { renderProject } = await import("./render.js");
    const imgPath = join(root, "frame.png");
    const audioPath = join(root, "tone.mp3");
    for (const args of [
      ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=blue:s=640x360", "-frames:v", "1", imgPath],
      ["-hide_banner", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-codec:a", "libmp3lame", audioPath],
    ]) {
      const made = spawnSync("ffmpeg", args, { encoding: "utf8" });
      assert.equal(made.status, 0, made.stderr);
    }
    const imgBytes = await readFile(imgPath);
    const audioBytes = await readFile(audioPath);
    const ctx = await project(root, "p-visual", {
      scenes: [scene({
        durationTicks: 360000,
        visualAsset: hashBytes(imgBytes), visualKind: "image",
        narrationAsset: hashBytes(audioBytes),
      })],
    });
    await register(ctx, imgBytes, "unknown");
    await register(ctx, audioBytes, "unconfirmed");
    const output = join(root, "out.mp4");
    const first = await renderProject(ctx.store, ctx.bus, ctx.id, output);
    assert.ok(first.ok, first.ok ? "" : first.error.message);
    assert.equal(first.value.providerId, "ffmpeg");
    assert.deepEqual(first.value.sceneProviders, [{ sceneId: "s1", providerId: "ffmpeg" }]);
    const qaJson = JSON.parse(await readFile(first.value.qaPath, "utf8")) as {
      providerId: string; referencedAssets: number;
    };
    assert.equal(qaJson.providerId, "ffmpeg");
    assert.equal(qaJson.referencedAssets, 2);
    // 第二次全缓存：provider 仍如实（缓存值记录实际执行者），账本 cached 条目同理
    const second = await renderProject(ctx.store, ctx.bus, ctx.id, output);
    assert.ok(second.ok, second.ok ? "" : second.error.message);
    assert.equal(second.value.providerId, "ffmpeg");
    assert.ok(second.value.cached.length > 0);
    const ledger = await ctx.store.readLedger(ctx.id);
    assert.ok(ledger.ok);
    const sceneEntries = ledger.value.filter((e) => e.actionKind === "render-scene");
    assert.ok(sceneEntries.length >= 2);
    assert.ok(sceneEntries.every((e) => e.providerId === "ffmpeg"));
    assert.ok(sceneEntries.some((e) => e.outcome === "cached"));
    // concat/qa 账本同契约 id，不再有第二套字符串。
    const finishing = ledger.value.filter(
      (e) => e.actionKind === "concat" || e.actionKind === "qa",
    );
    assert.ok(finishing.length > 0);
    assert.ok(finishing.every((e) => e.providerId === "ffmpeg"));
    // permissive-only 硬过滤 copyleft 视觉通道：明确拒绝不静默（缓存命中也不放行）。
    const permissiveOnly = await renderProject(ctx.store, ctx.bus, ctx.id, output, {
      licenseRequirement: "permissive-only",
    });
    assert.equal(permissiveOnly.ok, false);
    if (!permissiveOnly.ok) {
      assert.match(permissiveOnly.error.message, /visual-scene/);
      assert.match(permissiveOnly.error.message, /copyleft/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("渲染账本 append 失败上抛：不产假成功", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-ledger-"));
  try {
    const { mkdir, readFile } = await import("node:fs/promises");
    const { renderProject } = await import("./render.js");
    const imgPath = join(root, "frame.png");
    const made = spawnSync("ffmpeg", [
      "-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=red:s=640x360",
      "-frames:v", "1", imgPath,
    ], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const imgBytes = await readFile(imgPath);
    const ctx = await project(root, "p-ledger", {
      scenes: [scene({
        durationTicks: 120000,
        visualAsset: hashBytes(imgBytes), visualKind: "image",
      })],
    });
    await register(ctx, imgBytes, "unknown");
    const ledgerPath = join(root, "projects", "p-ledger", "ledger.jsonl");
    await rm(ledgerPath, { force: true });
    await mkdir(ledgerPath, { recursive: true });
    const result = await renderProject(ctx.store, ctx.bus, ctx.id, join(root, "out.mp4"));
    assert.equal(result.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
