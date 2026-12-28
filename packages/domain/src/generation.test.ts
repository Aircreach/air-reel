import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed, type JsonValue } from "@aircreach/air-reel-core";
import {
  cancelRecord, checkKeyframeGate, composeGenerationPrompt, expireRecord,
  foldLog, fulfillRecord, generationActionKeys, generationPromptHash,
  claimNextGeneration, generationQueue, parseFulfillmentRecord, projectCharacters, reportGenerationFailure, projectScenes, rejectRecord,
  type Command, type FulfillmentRecord, type GenerationDelivery,
  type GenerationRequest, type Layer, type ProjectMeta,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo"); const seed = parseSeed("seed-1"); const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return { id: id.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const layer = (id: string, strength: number, opinions: Layer["opinions"]): Layer => {
  const parsed = parseLayerId(id); assert.ok(parsed.ok);
  return { id: parsed.value, strength, scope: "generation", author: "air", opinions, locksScope: false };
};
const cmd = (n: number, l: Layer): Command => ({
  id: `cmd-${n}`, expectedRevision: n, author: "air", reason: "test", scope: "generation",
  reversibility: "reversible", body: { kind: "add-layer", layer: l },
}) as Command;

const refHash = hashBytes(new TextEncoder().encode("ref"));
const characters: readonly Record<string, JsonValue>[] = [
  { id: "hero", name: "主角", referenceSet: [refHash as string].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })),
    promptTemplate: "水彩风，{prompt}，同一主角", negativePrompt: "多余手指" },
  { id: "side", name: "配角", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })),
    promptTemplate: "配角出场：{prompt}", negativePrompt: "" },
];
const scenes = [
  { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000,
    generation: { prompt: "主角走进雨巷", kind: "video", characterIds: ["hero"], keyframe: true } },
  { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二", durationTicks: 600000,
    generation: { prompt: "配角回头", kind: "image", characterIds: ["side"], keyframe: false } },
  { id: "s3", title: "三", subtitle: "字幕三", narration: "旁白三", durationTicks: 600000 },
];
const stateOf = (extra: Layer[] = []) => {
  const log = [
    cmd(0, layer("structure", 10, { scenes })),
    cmd(1, layer("characters", 12, { characters })),
    ...extra.map((l, i) => cmd(i + 2, l)),
  ];
  const state = foldLog(meta(), log); assert.ok(state.ok); return state.value;
};

const request: GenerationRequest = {
  id: "gen-1", sceneId: "s1", shotId: "s1", stage: "keyframe",
  candidateIndex: null, anchorRole: "first-frame", verification: false,
  mediaKind: "image",
  prompt: "p", negativePrompt: "", promptHash: hashBytes(new TextEncoder().encode("ph")),
  cues: [], quality: null, beatMap: null, budget: null, idempotencyKey: "k1",
  durationTicks: 600000, width: 1280, height: 720,
  referenceAssets: [{ hash: refHash, role: "reference" as const }],
  characterIds: ["hero"], characterFingerprint: hashBytes(new TextEncoder().encode("fp")),
  anchors: null, anchorMode: "none", degradationNote: null,
  seed: "seed-1", seedControl: "none", handleTicks: { before: 0, after: 0 }, providerId: "fake-chat", fulfillment: "chat-mediated",
  estimate: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
  baseRevision: 2, createdAtMs: 1000, expiresAtMs: 2000,
    queueAttempts: 0, queueNextAttemptAtMs: 0, queueClaimedBy: null, queueClaimedAtMs: null, queueLastFailure: null,
};
const delivery: GenerationDelivery = {
  assetHash: hashBytes(new TextEncoder().encode("img")),
  mediaType: "image/png", byteLength: 3,
  actualPrompt: "p", firstLastFrameUsed: false, actualSeed: null,
  provenance: { source: "fake-chat", license: "test", rights: "unconfirmed", prompt: "p",
    cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 5 } },
  deliveredBy: "tester", deliveredAtMs: 1500, idempotencyKey: "d1",
};

test("履约状态机：合法转移、终态拒绝、幂等交付、超时", () => {
  const requested: FulfillmentRecord = { status: "requested", request };
  const fulfilled = fulfillRecord(requested, delivery);
  assert.ok(fulfilled.ok && fulfilled.value.status === "fulfilled");
  // 幂等交付同键同素材
  const again = fulfillRecord(fulfilled.value, delivery);
  assert.ok(again.ok && again.value === fulfilled.value);
  // 异素材重复交付冲突
  assert.equal(fulfillRecord(fulfilled.value, {
    ...delivery, assetHash: hashBytes(new TextEncoder().encode("other")),
  }).ok, false);
  // 终态不可拒绝/取消
  assert.equal(rejectRecord(fulfilled.value, "x", { kind: "unknown", detail: "x" }, "air", 1600).ok, false);
  assert.equal(cancelRecord(fulfilled.value, "x", "air", 1600).ok, false);
  const rejected = rejectRecord(requested, "画面不对", { kind: "quality", failedItems: ["beat-accent"], detail: "画面不对" }, "air", 1600);
  assert.ok(rejected.ok && rejected.value.status === "rejected");
  assert.equal(fulfillRecord(rejected.value, delivery).ok, false);
  const cancelled = cancelRecord(requested, "不要了", "air", 1600);
  assert.ok(cancelled.ok && cancelled.value.status === "cancelled");
  // 超时：未到期不变、到期 expired、过期交付拒绝
  assert.equal(expireRecord(requested, 2000).status, "requested");
  assert.equal(expireRecord(requested, 2001).status, "expired");
  assert.equal(expireRecord(fulfilled.value, 9999).status, "fulfilled");
  assert.equal(fulfillRecord(requested, { ...delivery, deliveredAtMs: 2001 }).ok, false);
  // 落盘往返解析
  const parsed = parseFulfillmentRecord(JSON.parse(JSON.stringify(fulfilled.value)) as unknown);
  assert.ok(parsed.ok && parsed.value.status === "fulfilled");
  assert.equal(parseFulfillmentRecord({ status: "whatever", request }).ok, false);
});

test("角色一致性：模板合成、参考携带、改角色只失效引用它的生成动作", () => {
  const state = stateOf();
  const chars = projectCharacters(state); assert.ok(chars.ok);
  const sceneList = projectScenes(state); assert.ok(sceneList.ok);
  const composed = composeGenerationPrompt(sceneList.value[0] as never, chars.value);
  assert.ok(composed.ok);
  assert.equal(composed.value.prompt, "水彩风，主角走进雨巷，同一主角");
  assert.equal(composed.value.negativePrompt, "多余手指");
  assert.deepEqual(composed.value.referenceAssets, [refHash]);

  const before = generationActionKeys(state, "fake-chat"); assert.ok(before.ok);
  const changed = stateOf([layer("characters-v2", 30, {
    characters: [
      { ...characters[0], promptTemplate: "油画风，{prompt}" },
      characters[1] as Record<string, JsonValue>,
    ],
  })]);
  const after = generationActionKeys(changed, "fake-chat"); assert.ok(after.ok);
  assert.notEqual(before.value.get("s1"), after.value.get("s1")); // 引用 hero 的失效
  assert.equal(before.value.get("s2"), after.value.get("s2")); // 只引用 side 的不受影响
  assert.equal(before.value.has("s3"), false); // 代码镜头无生成动作
});

test("关键帧门：未批拒绝、审批后放行、提示词变化旧审批失效", () => {
  const state = stateOf();
  const chars = projectCharacters(state); assert.ok(chars.ok);
  const sceneList = projectScenes(state); assert.ok(sceneList.ok);
  const scene = sceneList.value[0] as never;
  const composed = composeGenerationPrompt(scene, chars.value); assert.ok(composed.ok);
  const denied = checkKeyframeGate(state, scene, composed.value);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.match(denied.error.message, /关键帧双锚未审批/);

  const approved = stateOf([layer("keyframes", 40, {
    keyframes: {
      s1: {
        first: {
          assetHash: delivery.assetHash, requestId: "gen-1",
          promptHash: generationPromptHash(composed.value),
        },
        last: {
          assetHash: delivery.assetHash, requestId: "gen-2",
          promptHash: generationPromptHash(composed.value),
        },
      },
    },
  })]);
  const gate = checkKeyframeGate(approved, scene, composed.value);
  assert.ok(gate.ok && gate.value?.first.assetHash === delivery.assetHash && gate.value?.last.requestId === "gen-2");

  const promptChanged = stateOf([
    layer("keyframes", 40, {
      keyframes: {
        s1: {
          first: {
            assetHash: delivery.assetHash, requestId: "gen-1",
            promptHash: generationPromptHash(composed.value),
          },
          last: {
            assetHash: delivery.assetHash, requestId: "gen-2",
            promptHash: generationPromptHash(composed.value),
          },
        },
      },
    }),
    layer("structure-v2", 50, {
      scenes: scenes.map((s) => s.id === "s1"
        ? { ...s, generation: { ...(s.generation as object), prompt: "主角走进雪巷" } }
        : s),
    }),
  ]);
  const scenes2 = projectScenes(promptChanged); assert.ok(scenes2.ok);
  const composed2 = composeGenerationPrompt(scenes2.value[0] as never, chars.value);
  assert.ok(composed2.ok);
  const stale = checkKeyframeGate(promptChanged, scenes2.value[0] as never, composed2.value);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.match(stale.error.message, /旧关键帧审批失效/);
  // 不要求关键帧的场景直接放行
  const free = checkKeyframeGate(state, sceneList.value[1] as never,
    (() => { const c = composeGenerationPrompt(sceneList.value[1] as never, chars.value);
      assert.ok(c.ok); return c.value; })());
  assert.ok(free.ok && free.value === null);
});

test("speaker/sourceClip 投影：合法解析、非法组合拒绝", () => {
  const clipScene = {
    id: "c1", title: "切片", subtitle: "字幕", narration: "字幕", durationTicks: 600000,
    visualAsset: refHash, visualKind: "video",
    speaker: { id: "lin", name: "小林" },
    sourceClip: { startTicks: 240000, audio: "source", focusXPermille: 300, focusYPermille: 500 },
  };
  const state = stateOf([layer("clip", 20, { scenes: [clipScene] })]);
  const parsed = projectScenes(state);
  assert.ok(parsed.ok);
  assert.equal(parsed.value[0]?.speaker?.name, "小林");
  assert.equal(parsed.value[0]?.sourceClip?.startTicks, 240000);
  // 双音频源（source 音频 + 配音素材）拒绝
  const dual = stateOf([layer("clip", 20, {
    scenes: [{ ...clipScene, narrationAsset: refHash }],
  })]);
  assert.equal(projectScenes(dual).ok, false);
  // sourceClip 与 generation 并存拒绝
  const gen = stateOf([layer("clip", 20, {
    scenes: [{
      ...clipScene,
      generation: { prompt: "p", kind: "video", characterIds: [], keyframe: false },
    }],
  })]);
  assert.equal(projectScenes(gen).ok, false);
});

test("生成组：规格不一致拒绝、角色增删只失效引用镜头、音色不进指纹", () => {
  const grouped = [
    { id: "g1", title: "一", subtitle: "甲：台词一", narration: "台词一", durationTicks: 300000,
      generation: { prompt: "同镜头", kind: "video", characterIds: ["hero"], keyframe: true, groupId: "shot1" } },
    { id: "g2", title: "一", subtitle: "乙：台词二", narration: "台词二", durationTicks: 300000,
      generation: { prompt: "同镜头", kind: "video", characterIds: ["hero"], keyframe: true, groupId: "shot1" } },
    { id: "g3", title: "二", subtitle: "字幕", narration: "旁白", durationTicks: 300000,
      generation: { prompt: "配角镜头", kind: "image", characterIds: ["side"], keyframe: false } },
  ];
  const base = stateOf([layer("grouped", 20, { scenes: grouped })]);
  const keysBefore = generationActionKeys(base, "fake-chat");
  assert.ok(keysBefore.ok);
  // 改 hero 模板：只失效引用 hero 的 g1/g2，g3 不动（增量失效范围）
  const changedHero = characters.map((c) =>
    c.id === "hero" ? { ...c, promptTemplate: "新模板，{prompt}" } : c);
  const afterHero = stateOf([
    layer("grouped", 20, { scenes: grouped }),
    layer("characters2", 30, { characters: changedHero }),
  ]);
  const keysAfter = generationActionKeys(afterHero, "fake-chat");
  assert.ok(keysAfter.ok);
  assert.notEqual(keysAfter.value.get("g1"), keysBefore.value.get("g1"));
  assert.notEqual(keysAfter.value.get("g2"), keysBefore.value.get("g2"));
  assert.equal(keysAfter.value.get("g3"), keysBefore.value.get("g3"));
  // 只改 hero 音色：画面生成键全不变
  const voiced = characters.map((c) =>
    c.id === "hero" ? { ...c, voice: "zh-CN-YunxiNeural" } : c);
  const afterVoice = stateOf([
    layer("grouped", 20, { scenes: grouped }),
    layer("characters2", 30, { characters: voiced }),
  ]);
  const keysVoice = generationActionKeys(afterVoice, "fake-chat");
  assert.ok(keysVoice.ok);
  assert.deepEqual([...keysVoice.value.entries()], [...keysBefore.value.entries()]);
  const parsedChars = projectCharacters(afterVoice);
  assert.ok(parsedChars.ok);
  assert.equal(parsedChars.value[0]?.voice, "zh-CN-YunxiNeural");
  // 组内规格不一致拒绝
  const inconsistent = stateOf([layer("grouped", 20, {
    scenes: [grouped[0] as never, { ...(grouped[1] as object), generation: { prompt: "别的", kind: "video", characterIds: ["hero"], keyframe: true, groupId: "shot1" } }],
  })]);
  assert.equal(generationActionKeys(inconsistent, "fake-chat").ok, false);
});

test("串行队列 ADR-031：一次只领队头、503退避回队头、超限拒绝", () => {
  const mk = (id: string, createdAtMs: number): FulfillmentRecord => ({
    status: "requested",
    request: { ...request, id, createdAtMs, expiresAtMs: 10_000_000 },
  });
  const records = [mk("gen-b", 2000), mk("gen-a", 1000)];
  const queue = generationQueue(records, 3000);
  assert.equal(queue[0]?.record.request.id, "gen-a");
  assert.equal(queue[0]?.state, "dispatchable");
  assert.equal(queue[1]?.state, "queued");
  const claimed = claimNextGeneration(records, "adapter", 3000);
  assert.ok(claimed.ok && claimed.value.claimed?.request.id === "gen-a");
  // 已有 in-flight 再领冲突
  assert.equal(claimNextGeneration(claimed.value.records, "adapter", 3100).ok, false);
  // 503 transport 退避：回队头、attempts+1、等待期内不可领
  const failed = reportGenerationFailure(
    claimed.value.claimed as FulfillmentRecord,
    { kind: "transport", detail: "503" }, "adapter", 3200);
  assert.ok(failed.ok && failed.value.action === "retry-backoff" && failed.value.delayMs === 5000);
  const afterFail = claimed.value.records.map((r) =>
    r.request.id === "gen-a" ? failed.value.record : r);
  assert.equal(generationQueue(afterFail, 4000)[0]?.state, "backing-off");
  assert.equal(claimNextGeneration(afterFail, "adapter", 4000).ok, false);
  const reclaimed = claimNextGeneration(afterFail, "adapter", 8200);
  assert.ok(reclaimed.ok && reclaimed.value.claimed?.request.queueAttempts === 1);
  // 超上限（attempts=3）转 rejected
  const exhausted: FulfillmentRecord = {
    status: "requested",
    request: { ...request, id: "gen-x", queueAttempts: 3, expiresAtMs: 10_000_000 },
  };
  const dead = reportGenerationFailure(exhausted, { kind: "transport", detail: "503" }, "adapter", 9000);
  assert.ok(dead.ok && dead.value.record.status === "rejected" && dead.value.action === "escalate-human");
  // policy 不重试直接拒绝；空队领取 claimed=null
  const policy = reportGenerationFailure(mk("gen-p", 1000), { kind: "policy", detail: "blocked" }, "adapter", 3000);
  assert.ok(policy.ok && policy.value.record.status === "rejected");
  const empty = claimNextGeneration([], "adapter", 3000);
  assert.ok(empty.ok && empty.value.claimed === null);
  // 队列字段落盘往返
  const roundTrip = parseFulfillmentRecord(JSON.parse(JSON.stringify(failed.value.record)));
  assert.ok(roundTrip.ok && roundTrip.value.request.queueAttempts === 1);
});
