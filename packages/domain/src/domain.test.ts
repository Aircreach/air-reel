import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import {
  assetSchema,
  commandSchema,
  foldLog,
  planPartialAccept,
  projectSubtitles,
  projectTimeline,
  resolveOpinions,
  stateHash,
  type Command,
  type Layer,
  type ProjectMeta,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return { id: id.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const layer = (id: string, strength: number, opinions: Layer["opinions"], extra?: Partial<Layer>): Layer => {
  const parsed = parseLayerId(id);
  assert.ok(parsed.ok);
  return { id: parsed.value, strength, scope: "structure", author: "air", opinions, locksScope: false, ...extra };
};
const cmd = (n: number, body: Command["body"], author = "air"): Command =>
  ({
    id: `cmd-${n}`,
    expectedRevision: n,
    author,
    reason: "test",
    scope: "structure",
    reversibility: "reversible",
    body,
  }) as Command;

test("意见层：强意见胜出、变体覆盖、撤层回落", () => {
  const layers = [
    layer("template", 0, { title: "默认", size: 72, "variant.vertical.size": 96 }),
    layer("human", 30, { title: "人工" }),
  ];
  assert.equal(resolveOpinions(layers)["title"], "人工");
  assert.equal(resolveOpinions(layers)["size"], 72);
  assert.equal(resolveOpinions(layers, "vertical")["size"], 96);
});

test("日志折叠：revision 校验、锁定、回放哈希", () => {
  const log = [
    cmd(0, { kind: "add-layer", layer: layer("a", 0, { x: 1 }) }),
    cmd(1, { kind: "add-layer", layer: layer("b", 10, { x: 2 }) }),
  ];
  const state = foldLog(meta(), log);
  assert.ok(state.ok);
  assert.equal(state.value.resolved["x"], 2);
  const replay = foldLog(meta(), JSON.parse(JSON.stringify(log)) as Command[]);
  assert.ok(replay.ok);
  assert.equal(stateHash(state.value), stateHash(replay.value));
  // revision 不符拒绝
  assert.equal(foldLog(meta(), [cmd(5, { kind: "add-layer", layer: layer("a", 0, {}) })]).ok, false);
  // 锁定后他人不能改同 scope
  const locked = [
    cmd(0, { kind: "add-layer", layer: layer("lock", 40, {}, { locksScope: true }) }),
    cmd(1, { kind: "add-layer", layer: layer("c", 10, { x: 3 }) }, "agent"),
  ];
  assert.equal(foldLog(meta(), locked).ok, false);
});

test("命令边界解析：合法通过、浮点意见拒绝", () => {
  const good = commandSchema.parse(JSON.parse(JSON.stringify(cmd(0, { kind: "add-layer", layer: layer("a", 0, { x: 1 }) }))));
  assert.ok(good.ok);
  const bad = commandSchema.parse({
    id: "cmd-x", expectedRevision: 0, author: "a", reason: "r", scope: "s",
    reversibility: "reversible",
    body: { kind: "add-layer", layer: { id: "a", strength: 0, scope: "s", author: "a", opinions: { x: 1.5 } } },
  });
  assert.equal(bad.ok, false);
});

test("投影：时间轴累计与字幕轨一致", () => {
  const scenes = [
    { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000 },
    { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二", durationTicks: 720000 },
  ];
  const state = foldLog(meta(), [cmd(0, { kind: "add-layer", layer: layer("structure", 10, { scenes }) })]);
  assert.ok(state.ok);
  const timeline = projectTimeline(state.value);
  assert.ok(timeline.ok);
  assert.equal(timeline.value.totalDuration, 1320000);
  assert.equal(timeline.value.clips[1]?.interval.start, 600000);
  const cues = projectSubtitles(state.value);
  assert.ok(cues.ok);
  assert.equal(cues.value[1]?.text, "字幕二");
});

test("提案部分接受：接受子集、剩余重验、冲突失效", () => {
  const structure = cmd(0, { kind: "add-layer", layer: layer("structure", 10, { scenes: [] }) });
  const log = [structure];
  const proposal = {
    id: "prop-1" as never,
    baseRevision: 1,
    author: "agent",
    status: "approved" as const,
    acceptedCommandIds: [],
    commands: [
      { ...cmd(1, { kind: "add-layer", layer: layer("fix-a", 20, { a: 1 }) }), id: "cmd-a" as never },
      { ...cmd(2, { kind: "add-layer", layer: layer("fix-b", 20, { b: 2 }) }), id: "cmd-b" as never },
    ],
  };
  // 接受第一条：剩余重验通过，标 partially-applied 待重批，baseRevision 前移
  const partial = planPartialAccept(meta(), log, proposal, ["cmd-a" as never]);
  assert.ok(partial.ok);
  assert.equal(partial.value.accepted.length, 1);
  assert.equal(partial.value.accepted[0]?.expectedRevision, 1);
  assert.equal(partial.value.remaining.status, "partially-applied");
  assert.equal(partial.value.remaining.baseRevision, 2);
  assert.deepEqual(partial.value.remaining.acceptedCommandIds, ["cmd-a"]);
  assert.equal(partial.value.remaining.commands[0]?.expectedRevision, 2);
  // 接受全部：applied 且无剩余
  const all = planPartialAccept(meta(), log, proposal, ["cmd-a" as never, "cmd-b" as never]);
  assert.ok(all.ok);
  assert.equal(all.value.remaining.status, "applied");
  assert.equal(all.value.remaining.commands.length, 0);
  // 冲突：接受 add fix-a 后剩余 remove 不存在的层 → invalidated 带原因
  const conflicting = {
    ...proposal,
    commands: [
      proposal.commands[0] as (typeof proposal.commands)[number],
      { ...cmd(2, { kind: "remove-layer", layerId: "nope" as never }), id: "cmd-c" as never },
    ],
  };
  const invalid = planPartialAccept(meta(), log, conflicting, ["cmd-a" as never]);
  assert.ok(invalid.ok);
  assert.equal(invalid.value.remaining.status, "invalidated");
  assert.match(invalid.value.remaining.invalidReason ?? "", /层不存在/);
  // 非法选择：空集/未知 id/重复
  assert.equal(planPartialAccept(meta(), log, proposal, []).ok, false);
  assert.equal(planPartialAccept(meta(), log, proposal, ["cmd-x" as never]).ok, false);
  assert.equal(planPartialAccept(meta(), log, proposal, ["cmd-a" as never, "cmd-a" as never]).ok, false);
});

test("投影：visualAsset/visualKind 成对校验", () => {
  const hash = "a".repeat(64);
  const scenes = [
    { id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000, visualAsset: hash, visualKind: "image" },
    { id: "s2", title: "二", subtitle: "字幕", narration: "旁白", durationTicks: 600000 },
  ];
  const state = foldLog(meta(), [cmd(0, { kind: "add-layer", layer: layer("structure", 10, { scenes }) })]);
  assert.ok(state.ok);
  const timeline = projectTimeline(state.value);
  assert.ok(timeline.ok);
  assert.equal(timeline.value.clips[0]?.scene.visualKind, "image");
  assert.equal(timeline.value.clips[1]?.scene.visualKind, undefined);
  const broken = [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000, visualAsset: hash }];
  const brokenState = foldLog(meta(), [cmd(0, { kind: "add-layer", layer: layer("structure", 10, { scenes: broken }) })]);
  assert.ok(brokenState.ok);
  assert.equal(projectTimeline(brokenState.value).ok, false);
});

test("素材出处：生成参数 params 往返解析", () => {
  const parsed = assetSchema.parse({
    hash: "b".repeat(64),
    mediaType: "audio/mpeg",
    byteLength: 123,
    provenance: {
      source: "edge-tts", license: "commercial-unconfirmed", rights: "unconfirmed", generator: "edge-tts",
      prompt: "你好", params: { voice: "zh-CN-XiaoxiaoNeural", rate: "+0%" },
      cost: { currencyMinor: 0, quotaUnits: 2, wallClockMs: 100 },
    },
  });
  assert.ok(parsed.ok);
  assert.equal(parsed.value.provenance.params?.["voice"], "zh-CN-XiaoxiaoNeural");
});
