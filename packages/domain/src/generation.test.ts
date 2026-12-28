import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed, type JsonValue } from "@aircreach/air-reel-core";
import {
  cancelRecord, checkKeyframeGate, composeGenerationPrompt, expireRecord,
  foldLog, fulfillRecord, generationActionKeys, generationPromptHash,
  parseFulfillmentRecord, projectCharacters, projectScenes, rejectRecord,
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
  { id: "hero", name: "主角", referenceAssets: [refHash as string],
    promptTemplate: "水彩风，{prompt}，同一主角", negativePrompt: "多余手指" },
  { id: "side", name: "配角", referenceAssets: [],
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
  id: "gen-1", sceneId: "s1", stage: "keyframe", mediaKind: "image",
  prompt: "p", negativePrompt: "", promptHash: hashBytes(new TextEncoder().encode("ph")),
  durationTicks: 600000, width: 1280, height: 720, referenceAssets: [refHash],
  characterIds: ["hero"], characterFingerprint: hashBytes(new TextEncoder().encode("fp")),
  seed: "seed-1", providerId: "fake-chat", fulfillment: "chat-mediated",
  estimate: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
  baseRevision: 2, createdAtMs: 1000, expiresAtMs: 2000,
};
const delivery: GenerationDelivery = {
  assetHash: hashBytes(new TextEncoder().encode("img")),
  mediaType: "image/png", byteLength: 3,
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
  assert.equal(rejectRecord(fulfilled.value, "x", "air", 1600).ok, false);
  assert.equal(cancelRecord(fulfilled.value, "x", "air", 1600).ok, false);
  const rejected = rejectRecord(requested, "画面不对", "air", 1600);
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
  if (!denied.ok) assert.match(denied.error.message, /关键帧未审批/);

  const approved = stateOf([layer("keyframes", 40, {
    keyframes: {
      s1: {
        assetHash: delivery.assetHash, requestId: "gen-1",
        promptHash: generationPromptHash(composed.value),
      },
    },
  })]);
  const gate = checkKeyframeGate(approved, scene, composed.value);
  assert.ok(gate.ok && gate.value?.assetHash === delivery.assetHash);

  const promptChanged = stateOf([
    layer("keyframes", 40, {
      keyframes: {
        s1: {
          assetHash: delivery.assetHash, requestId: "gen-1",
          promptHash: generationPromptHash(composed.value),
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
