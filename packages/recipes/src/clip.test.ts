import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ok, parseProjectId } from "@aircreach/air-reel-core";
import { projectScenes } from "@aircreach/air-reel-domain";
import { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import {
  clipScenes,
  parseClipScript,
  runClipRecipe,
  type ClipPorts,
  type ClipScript,
} from "./index.js";

// 30fps 每帧 4000 tick；源时长假探针 20s = 2400000 tick。
const clone = (v: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(v)) as Record<string, unknown>;

const script = (projectId: string): ClipScript => ({
  projectId,
  title: "长视频切片",
  seed: "clip-seed",
  source: {
    file: "source.mp4",
    source: "自有录制长视频",
    license: "自有",
    rights: "commercial-confirmed",
  },
  clips: [
    {
      id: "clip-a",
      startTicks: 240000,
      endTicks: 960000,
      audio: "source",
      focusXPermille: 500,
      focusYPermille: 500,
      titleScene: { title: "高光一", subtitle: "第一条", durationTicks: 120000 },
      subtitles: {
        kind: "cues",
        cues: [
          { startTicks: 240000, endTicks: 600000, text: "第一句字幕" },
          { startTicks: 720000, endTicks: 960000, text: "第二句字幕" },
        ],
      },
    },
    {
      id: "clip-b",
      startTicks: 1200000,
      endTicks: 1800000,
      audio: "silent",
      focusXPermille: 300,
      focusYPermille: 500,
      subtitles: { kind: "none" },
    },
  ],
});

const ports = (root: string, sourceSeconds = 20): ClipPorts => ({
  render: async (_id, outputName, options) => ok({
    outputPath: join(root, outputName), qaPass: true,
    qaVerdicts: { pass: true, verdicts: [] },
    executed: ["concat", "qa"], cached: [],
    finalHash: "f".repeat(64), durationTicks: 720000,
    providerId: "ffmpeg", sceneProviders: [], variant: options.variant,
  }),
  probeDurationSeconds: async () => ok(sourceSeconds),
  now: () => 4_000_000,
});

test("切片脚本校验：权利缺失、选段非法、cue 越段/重叠、非帧对齐拒绝", () => {
  assert.ok(parseClipScript(script("demo")).ok);
  const noRights = clone(script("demo"));
  delete (noRights["source"] as Record<string, unknown>)["rights"];
  const noRightsResult = parseClipScript(noRights);
  assert.equal(noRightsResult.ok, false);
  if (!noRightsResult.ok) assert.match(noRightsResult.error.message, /rights 必填/);

  const badRange = clone(script("demo"));
  ((badRange["clips"] as Record<string, unknown>[])[0] as Record<string, unknown>)["endTicks"] = 240000;
  assert.equal(parseClipScript(badRange).ok, false);

  const offGrid = clone(script("demo"));
  ((offGrid["clips"] as Record<string, unknown>[])[0] as Record<string, unknown>)["startTicks"] = 240001;
  const offGridResult = parseClipScript(offGrid);
  assert.equal(offGridResult.ok, false);
  if (!offGridResult.ok) assert.match(offGridResult.error.message, /帧网格对齐/);

  const cueOut = clone(script("demo"));
  const clipA = (cueOut["clips"] as Record<string, unknown>[])[0] as Record<string, unknown>;
  ((clipA["subtitles"] as Record<string, unknown>)["cues"] as Record<string, unknown>[])[1] = {
    startTicks: 720000, endTicks: 1200000, text: "越段",
  };
  const cueOutResult = parseClipScript(cueOut);
  assert.equal(cueOutResult.ok, false);
  if (!cueOutResult.ok) assert.match(cueOutResult.error.message, /越出选段/);
});

test("clipScenes：标题镜头 + cue 分段（含空字幕间隙段）tick 精确", () => {
  const scenes = clipScenes(script("demo").clips[0] as never, "a".repeat(64)) as Record<string, unknown>[];
  assert.equal(scenes.length, 4); // title + cue1 + gap + cue2
  assert.equal(scenes[0]?.["id"], "clip-a-title");
  const seg = scenes[2] as Record<string, unknown>;
  assert.equal(seg["subtitle"], "");
  assert.equal(seg["durationTicks"], 120000);
  assert.deepEqual(seg["sourceClip"], {
    startTicks: 600000, audio: "source", focusXPermille: 500, focusYPermille: 500,
  });
});

test("切片端到端（假端口）：多条 variant、源素材单 blob 共享、字幕来源标注", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-clip-"));
  try {
    await writeFile(join(root, "source.mp4"), new Uint8Array([0, 1, 2, 3, 4]));
    const store = new FileStore(join(root, "store"));
    const bus = new CommandBus(store);
    const report = await runClipRecipe(store, bus, script("clip-demo"), ports(root), {
      baseDir: root, author: "air",
    });
    assert.ok(report.ok, report.ok ? "" : report.error.message);
    assert.equal(report.value.clips.length, 2);
    assert.equal(report.value.clips[0]?.subtitleSource, "external-cues");
    assert.equal(report.value.clips[0]?.cueCount, 2);
    assert.equal(report.value.clips[1]?.subtitleSource, "none");
    assert.equal(report.value.sourceDurationTicks, 2400000);
    // 共享素材不重复存储：blob 目录只有一个源文件
    const blobs = await readdir(join(root, "store", "blobs"));
    assert.deepEqual(blobs, [report.value.sourceAsset]);
    const projectId = parseProjectId("clip-demo");
    assert.ok(projectId.ok);
    const state = await bus.state(projectId.value);
    assert.ok(state.ok);
    const clipB = projectScenes(state.value, "clip-b");
    assert.ok(clipB.ok);
    assert.equal(clipB.value[0]?.sourceClip?.startTicks, 1200000);
    assert.equal(clipB.value[0]?.sourceClip?.audio, "silent");
    assert.equal(clipB.value[0]?.subtitle, "");
    const ledger = await store.readLedger(projectId.value);
    assert.ok(ledger.ok);
    assert.equal(ledger.value.filter((e) => e.actionKind === "clip-import").length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("切片越界与权利门：选段超源时长拒绝、商用要求下权利未确认拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-clip-gate-"));
  try {
    await writeFile(join(root, "source.mp4"), new Uint8Array([9, 9, 9]));
    const store = new FileStore(join(root, "store"));
    const bus = new CommandBus(store);
    // 源只有 10s，clip-b 选段到 15s 越界
    const outOfBounds = await runClipRecipe(
      store, bus, script("clip-oob"), ports(root, 10), { baseDir: root });
    assert.equal(outOfBounds.ok, false);
    if (!outOfBounds.ok) assert.match(outOfBounds.error.message, /越出源视频时长/);

    const store2 = new FileStore(join(root, "store2"));
    const bus2 = new CommandBus(store2);
    const commercial = await runClipRecipe(store2, bus2, {
      ...script("clip-commercial"),
      rightsRequirement: "commercial-confirmed",
      source: { ...script("x").source, rights: "unknown" },
    }, ports(root), { baseDir: root });
    assert.equal(commercial.ok, false);
    if (!commercial.ok) assert.match(commercial.error.message, /rights=unknown/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
