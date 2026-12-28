// longform 工具面验收（docs/10）：圣经注册表版本化、IR 校验/编译
// 工具、takes 记录换选、连续性 QA 记账，经 toolDefs 同一定义执行。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frameRate, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { findTool } from "./tools.js";

const HASH = "a".repeat(64);
const bible = (version: number, template = "短发少女，{prompt}") => ({
  id: "rain-alley", version, title: "雨巷圣经",
  characters: [{
    id: "lin", name: "小林", voice: "zh-CN-XiaoxiaoNeural",
    promptTemplate: template, negativePrompt: "多余手指",
    referenceAssets: [], outfits: [],
  }],
  locations: [{ id: "alley", name: "雨巷", promptTemplate: "雨夜小巷，{prompt}", negativePrompt: "", referenceAssets: [] }],
  props: [],
  style: { prompt: "水彩漫剧，{prompt}", negativePrompt: "", referenceAssets: [] },
});
const QUALITY = {
  movement: { name: "原地动作", direction: "in-place", speed: "moderate", beats: 4, description: "主体原地自然动作" },
  tone: "neutral", bodyFraming: "upper-body", subjectHeightPermille: 700,
  lighting: { description: "均匀柔光", colorTempK: 4500 }, negativeTerms: [],
};
const script = {
  episodes: [{
    id: "ep1", title: "第一集",
    acts: [{
      id: "act1", title: "相遇",
      scenes: [{
        id: "scene1", title: "雨巷", locationId: "alley",
        shots: [
          {
            id: "shot1", framing: "wide", angle: "eye-level",
            camera: { move: "push-in", speed: "slow", amplitudePermille: 400 },
            action: "走进雨巷", cast: [{ characterId: "lin" }], propIds: [],
            visual: { kind: "generation", prompt: "撑伞走进雨巷", mediaKind: "video", keyframe: true }, quality: QUALITY,
            anchors: [],
            beats: [{ kind: "dialogue", speaker: "lin", text: "走吧。" }],
          },
          {
            id: "shot2", framing: "close-up", angle: "eye-level",
            camera: { move: "static", speed: "normal", amplitudePermille: 0 },
            action: "回头", cast: [{ characterId: "lin" }], propIds: [],
            visual: { kind: "generation", prompt: "回头特写", mediaKind: "image", keyframe: false }, quality: { ...QUALITY, bodyFraming: "close-up" },
            anchors: [{ role: "first", source: { kind: "previous-tail" } }],
            continuity: "tail-head",
            beats: [{ kind: "dialogue", speaker: "lin", text: "前面就是车站。" }],
          },
        ],
      }],
    }],
  }],
};

test("longform 工具面：圣经版本/takes/连续性 QA 全链", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-longform-"));
  try {
    const store = new FileStore(root);
    await store.init();
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, { now: () => 5_000_000 });
    const projectId = parseProjectId("demo");
    assert.ok(projectId.ok);
    const seed = parseSeed("seed");
    const rate = frameRate(30, 1);
    assert.ok(seed.ok && rate.ok);
    const created = await bus.createProject({
      id: projectId.value, title: "演示", seed: seed.value,
      canvas: { width: 720, height: 1280, frameRate: rate.value },
    });
    assert.ok(created.ok);
    const tool = (name: string) => {
      const found = findTool(name);
      assert.ok(found, `工具 ${name}`);
      return found;
    };

    const put1 = await tool("bible_put").execute(service, {
      projectId: "demo", bible: bible(1), idempotencyKey: "b1", expectedRevision: 0,
    });
    assert.ok(put1.ok, put1.ok ? "" : put1.error.message);
    // 同版异内容冲突
    const putConflict = await tool("bible_put").execute(service, {
      projectId: "demo", bible: bible(1, "长发少女，{prompt}"),
      idempotencyKey: "b1x", expectedRevision: 0,
    });
    assert.equal(putConflict.ok, false);
    const put2 = await tool("bible_put").execute(service, {
      projectId: "demo", bible: bible(2, "长发少女，{prompt}"),
      idempotencyKey: "b2", expectedRevision: 0,
    });
    assert.ok(put2.ok);
    const got = await tool("bible_get").execute(service, { bibleId: "rain-alley", version: 1 });
    assert.ok(got.ok);
    assert.equal((got.value as { bible: { version: number } }).bible.version, 1);

    const validated = await tool("script_validate").execute(service, {
      script, bibleId: "rain-alley", bibleVersion: 2,
    });
    assert.ok(validated.ok, validated.ok ? "" : validated.error.message);
    assert.equal((validated.value as { shots: number }).shots, 2);

    const invalidation = await tool("bible_invalidation").execute(service, {
      script, bibleId: "rain-alley", fromVersion: 1, toVersion: 2,
    });
    assert.ok(invalidation.ok);
    assert.deepEqual(
      (invalidation.value as { visualShots: string[] }).visualShots,
      ["shot1", "shot2"],
    );

    const compiled = await tool("shot_compile").execute(service, {
      script, bibleId: "rain-alley", bibleVersion: 2,
      shotId: "shot1", dialect: "camera-first",
    });
    assert.ok(compiled.ok);
    assert.match((compiled.value as { prompt: string }).prompt, /^远景/);
    assert.match((compiled.value as { prompt: string }).prompt, /长发少女/);

    // takes：记录两条、换选、账本两条
    for (const [takeId, hash] of [["t1", HASH], ["t2", "b".repeat(64)]] as const) {
      const recorded = await tool("take_record").execute(service, {
        projectId: "demo", shotId: "shot1", takeId, requestId: `gen-${takeId}`,
        assetHash: hash, mediaKind: "video", deliveredBy: "chat",
        quotaUnits: 10, idempotencyKey: `take-${takeId}`, expectedRevision: 0,
      });
      assert.ok(recorded.ok, recorded.ok ? "" : recorded.error.message);
    }
    const selected = await tool("take_select").execute(service, {
      projectId: "demo", shotId: "shot1", takeId: "t2",
      idempotencyKey: "sel-1", expectedRevision: 0,
    });
    assert.ok(selected.ok);
    assert.equal((selected.value as { changed: boolean }).changed, true);
    const list = await tool("take_list").execute(service, { projectId: "demo", shotId: "shot1" });
    assert.ok(list.ok);
    const sets = (list.value as { takeSets: { selectedTakeId: string }[] }).takeSets;
    assert.equal(sets[0]?.selectedTakeId, "t2");

    // 连续性 QA drift 记账 + needsRetake
    const check = await tool("continuity_record").execute(service, {
      projectId: "demo", checkId: "chk1", shotId: "shot1",
      referenceRole: "character", referenceAsset: HASH, frameAsset: "b".repeat(64),
      verdict: "drift", qualityItems: ["wardrobe-hair-anchor:drift", "hands-integrity:pass"], reviewerKind: "human", reviewerId: "air",
      note: "围巾漂移", idempotencyKey: "chk-1", expectedRevision: 0,
    });
    assert.ok(check.ok, check.ok ? "" : check.error.message);
    assert.equal((check.value as { needsRetake: boolean }).needsRetake, true);
    const checks = await tool("continuity_list").execute(service, { projectId: "demo" });
    assert.ok(checks.ok);
    assert.deepEqual((checks.value as { needsRetake: string[] }).needsRetake, ["shot1"]);

    const ledger = await store.readLedger(projectId.value);
    assert.ok(ledger.ok);
    assert.equal(ledger.value.filter((e) => e.actionKind === "generation-take").length, 2);
    assert.equal(ledger.value.filter((e) => e.actionKind === "continuity-qa").length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("music_track_put：无主时钟拒绝、BPM 不一致拒绝、交付登记+意见+幂等", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-music-"));
  try {
    const store = new FileStore(root);
    await store.init();
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, { now: () => 6_000_000 });
    const projectId = parseProjectId("dance");
    const seed = parseSeed("seed");
    const rate = frameRate(30, 1);
    assert.ok(projectId.ok && seed.ok && rate.ok);
    assert.ok((await bus.createProject({
      id: projectId.value, title: "舞", seed: seed.value,
      canvas: { width: 720, height: 1280, frameRate: rate.value },
    })).ok);
    const tool = findTool("music_track_put");
    assert.ok(tool);
    const input = {
      projectId: "dance",
      bytesBase64: Buffer.from("fake-music-bytes").toString("base64"),
      mediaType: "audio/mpeg", source: "生成式 city-pop（聊天履约）",
      license: "AI-generated, personal use", rights: "unconfirmed",
      bpm: 100, deliveredBy: "chat-mediated",
      idempotencyKey: "music-1", expectedRevision: 0,
    };
    // 无 musicClock 意见：拒绝。
    assert.equal((await tool.execute(service, input)).ok, false);
    const dispatched = await bus.dispatch(projectId.value, {
      id: "cmd-clock" as never, expectedRevision: 0, author: "air",
      reason: "音乐主时钟", scope: "music", reversibility: "reversible",
      body: {
        kind: "add-layer",
        layer: {
          id: "music-clock" as never, strength: 26, scope: "music",
          author: "air", locksScope: false,
          opinions: { musicClock: { kind: "music", bpm: 100, beatsPerShot: 10 } },
        },
      },
    });
    assert.ok(dispatched.ok, dispatched.ok ? "" : dispatched.error.message);
    // BPM 不一致拒绝（revision 已 1）。
    assert.equal(
      (await tool.execute(service, { ...input, bpm: 120, expectedRevision: 1 })).ok,
      false,
    );
    const put = await tool.execute(service, { ...input, expectedRevision: 1 });
    assert.ok(put.ok, put.ok ? "" : put.error.message);
    assert.equal((put.value as { revision: number }).revision, 2);
    // 幂等重放同键同参返回原结果，不重复落层。
    const replay = await tool.execute(service, { ...input, expectedRevision: 1 });
    assert.ok(replay.ok);
    assert.deepEqual(replay.value, put.value);
    const state = await bus.state(projectId.value);
    assert.ok(state.ok);
    assert.equal(state.value.revision, 2);
    assert.ok(state.value.resolved["musicTrack"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
