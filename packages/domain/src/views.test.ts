import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import {
  foldLog, generateEditProposal, parseEditIntent, planPartialAccept,
  projectScenes, projectSubtitles, resolveSelection, projectTimeline, projectTranscript, stateHash,
  type Command, type Layer, type ProjectMeta,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo"); const seed = parseSeed("seed-1"); const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return { id: id.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const layer = (id: string, strength: number, opinions: Layer["opinions"], extra?: Partial<Layer>): Layer => {
  const parsed = parseLayerId(id); assert.ok(parsed.ok);
  return { id: parsed.value, strength, scope: "structure", author: "air", opinions, locksScope: false, ...extra };
};
const cmd = (n: number, body: Command["body"], author = "air"): Command => ({
  id: `cmd-${n}`, expectedRevision: n, author, reason: "test", scope: "structure",
  reversibility: "reversible", body,
}) as Command;
const scenes = [
  { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000,
    narrationWords: [
      { text: "旁", offsetTicks: 0, durationTicks: 120000 },
      { text: "白一", offsetTicks: 120000, durationTicks: 240000 },
    ] },
  { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二", durationTicks: 720000 },
];
const stateOf = (extra: Layer[] = []) => {
  const log = [cmd(0, { kind: "add-layer", layer: layer("structure", 10, { scenes }) }),
    ...extra.map((l, i) => cmd(i + 1, { kind: "add-layer", layer: l }, l.author))];
  const state = foldLog(meta(), log); assert.ok(state.ok); return { state: state.value, log };
};

test("三投影一致：同一日志关键字段相等", () => {
  const { state } = stateOf();
  const board = projectScenes(state); const timeline = projectTimeline(state);
  const transcript = projectTranscript(state); const cues = projectSubtitles(state);
  assert.ok(board.ok && timeline.ok && transcript.ok && cues.ok);
  assert.deepEqual(board.value.map((s) => s.id), timeline.value.clips.map((c) => c.scene.id));
  assert.deepEqual(board.value.map((s) => s.id), transcript.value.sentences.map((s) => s.sceneId));
  assert.deepEqual(cues.value.map((c) => [c.sceneId, c.interval.start, c.interval.end]),
    transcript.value.sentences.map((s) => [s.sceneId, s.interval.start, s.interval.end]));
  assert.equal(timeline.value.totalDuration, transcript.value.totalDuration);
  assert.deepEqual(timeline.value.tracks.map((t) => t.kind), ["visual", "narration", "subtitle"]);
  for (const track of timeline.value.tracks) {
    assert.deepEqual(track.clips.map((c) => [c.sceneId, c.interval.start]),
      timeline.value.clips.map((c) => [c.scene.id, c.interval.start]));
  }
  assert.equal(timeline.value.source?.layerId, "structure");
  assert.equal(transcript.value.sentences[0]?.alignment, "word");
  assert.equal(transcript.value.sentences[0]?.words[1]?.interval.start, 120000);
  assert.equal(transcript.value.sentences[1]?.alignment, "sentence");
});

test("编辑意图生成提案：移动/裁剪/改字幕/改配音/删句，部分接受仍成立", () => {
  const { state, log } = stateOf();
  const proposal = generateEditProposal(state, [
    { kind: "edit-subtitle", sceneId: "s1", text: "新字幕" },
    { kind: "move-scene", sceneId: "s2", toIndex: 0 },
  ], { proposalId: "prop-edit", author: "air", idPrefix: "edit-a" });
  assert.ok(proposal.ok);
  assert.equal(proposal.value.commands.length, 2);
  const partial = planPartialAccept(meta(), log, { ...proposal.value, status: "approved" },
    [proposal.value.commands[0]?.id as never]);
  assert.ok(partial.ok);
  assert.equal(partial.value.remaining.status, "partially-applied");
  const after = foldLog(meta(), [...log, ...partial.value.accepted]);
  assert.ok(after.ok);
  const afterScenes = projectScenes(after.value);
  assert.ok(afterScenes.ok);
  assert.equal(afterScenes.value[0]?.subtitle, "新字幕");
  assert.equal(afterScenes.value[0]?.id, "s1"); // 剩余移动未应用
  const replay = foldLog(meta(), JSON.parse(JSON.stringify([...log, ...partial.value.accepted])) as Command[]);
  assert.ok(replay.ok); assert.equal(stateHash(after.value), stateHash(replay.value));

  const narration = generateEditProposal(state,
    [{ kind: "edit-narration", sceneId: "s1", text: "全新旁白" }],
    { proposalId: "prop-narr", author: "air", idPrefix: "edit-b" });
  assert.ok(narration.ok);
  const applied = foldLog(meta(), [...log, ...narration.value.commands]);
  assert.ok(applied.ok);
  const transcript = projectTranscript(applied.value);
  assert.ok(transcript.ok);
  assert.equal(transcript.value.sentences[0]?.narrationStale, true);
  assert.equal(transcript.value.sentences[0]?.alignment, "sentence");
  assert.equal(transcript.value.sentences[0]?.words.length, 0);

  for (const intent of [
    { kind: "trim-scene", sceneId: "s2", durationTicks: 480000 },
    { kind: "delete-scene", sceneId: "s2" },
  ] as const) {
    const generated = generateEditProposal(state, [intent],
      { proposalId: `prop-${intent.kind}`, author: "air", idPrefix: `edit-${intent.kind}` });
    assert.ok(generated.ok, intent.kind);
    assert.ok(foldLog(meta(), [...log, ...generated.value.commands]).ok);
  }
  // 裁剪侵入词界拒绝；删空拒绝；未知场景拒绝
  assert.equal(generateEditProposal(state,
    [{ kind: "trim-scene", sceneId: "s1", durationTicks: 240000 }],
    { proposalId: "prop-x", author: "air", idPrefix: "edit-x" }).ok, false);
  assert.equal(generateEditProposal(state,
    [{ kind: "delete-scene", sceneId: "s1" }, { kind: "delete-scene", sceneId: "s2" }],
    { proposalId: "prop-y", author: "air", idPrefix: "edit-y" }).ok, false);
  assert.equal(generateEditProposal(state,
    [{ kind: "delete-scene", sceneId: "nope" }],
    { proposalId: "prop-z", author: "air", idPrefix: "edit-z" }).ok, false);
});

test("锁定拒绝与意图边界解析", () => {
  const { state } = stateOf([layer("lock", 40, {}, { locksScope: true, author: "owner" })]);
  const denied = generateEditProposal(state,
    [{ kind: "edit-subtitle", sceneId: "s1", text: "x" }],
    { proposalId: "prop-lock", author: "air", idPrefix: "edit-lock" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.match(denied.error.message, /锁定/);
  const allowed = generateEditProposal(state,
    [{ kind: "edit-subtitle", sceneId: "s1", text: "x" }],
    { proposalId: "prop-lock2", author: "owner", idPrefix: "edit-lock2" });
  assert.ok(allowed.ok);
  assert.ok(parseEditIntent({ kind: "move-scene", sceneId: "s1", toIndex: 1 }).ok);
  assert.equal(parseEditIntent({ kind: "move-scene", sceneId: "s1", toIndex: -1 }).ok, false);
  assert.equal(parseEditIntent({ kind: "bogus", sceneId: "s1" }).ok, false);
  assert.equal(parseEditIntent({ kind: "edit-subtitle", sceneId: "s1", text: "  " }).ok, false);
});

test("分割场景与选中语义", () => {
  const { state, log } = stateOf();
  const split = generateEditProposal(state,
    [{ kind: "split-scene", sceneId: "s1", atTick: 120000, newSceneId: "s1b" }],
    { proposalId: "prop-split", author: "air", idPrefix: "edit-split" });
  assert.ok(split.ok);
  const applied = foldLog(meta(), [...log, ...split.value.commands]);
  assert.ok(applied.ok);
  const after = projectScenes(applied.value);
  assert.ok(after.ok);
  assert.deepEqual(after.value.map((s) => [s.id, s.durationTicks]),
    [["s1", 120000], ["s1b", 480000], ["s2", 720000]]);
  assert.equal(after.value[0]?.narrationStale, true);
  assert.equal(after.value[1]?.narrationStale, true);
  assert.equal(after.value[1]?.narrationWords?.[0]?.offsetTicks, 0);
  // 分割点落在词内拒绝（s1 第二词 120000-360000）
  assert.equal(generateEditProposal(state,
    [{ kind: "split-scene", sceneId: "s1", atTick: 60000, newSceneId: "x" }],
    { proposalId: "prop-split2", author: "air", idPrefix: "edit-split2" }).ok, false);
  const sel = resolveSelection(state, "s2", null);
  assert.ok(sel.ok);
  assert.equal(sel.value.sceneIndex, 1);
  assert.equal(sel.value.playheadTick, 600000);
  assert.equal(sel.value.revision, state.revision);
  const byPlayhead = resolveSelection(state, null, 700000);
  assert.ok(byPlayhead.ok);
  assert.equal(byPlayhead.value.sceneId, "s2");
  const clamped = resolveSelection(state, "missing", 99999999);
  assert.ok(clamped.ok);
  assert.equal(clamped.value.playheadTick, 1320000);
});
