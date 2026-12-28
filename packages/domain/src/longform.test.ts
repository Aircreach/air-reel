// longform 验收（docs/10）：圣经版本/失效、IR 拒绝、运镜双编译、
// 锚点边与 morph 拒绝、接续/续集锚定、takes 换选失效、连续性 QA。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bibleChangedEntries,
  bibleHash,
  bibleInvalidation,
  compileShotPrompt,
  continuityDependents,
  continuityNeedsRetake,
  emptyTakeSet,
  flattenScript,
  parseContinuityCheck,
  parseScriptIr,
  parseSeriesBible,
  parseTakeSet,
  recordTake,
  selectTake,
  type SeriesBible,
} from "./index.js";

const HASH = "a".repeat(64);
const bibleRaw = (version = 1, linTemplate = "短发少女，{prompt}") => ({
  id: "rain-alley", version, title: "雨巷圣经",
  characters: [
    {
      id: "lin", name: "小林", voice: "zh-CN-XiaoxiaoNeural",
      promptTemplate: linTemplate, negativePrompt: "多余手指",
      referenceAssets: [HASH],
      outfits: [{ id: "raincoat", name: "雨衣", promptTemplate: "黄色雨衣，{prompt}", referenceAssets: [] }],
    },
    {
      id: "zhou", name: "老周", voice: "zh-CN-YunxiNeural",
      promptTemplate: "灰发老者，{prompt}", negativePrompt: "年轻化",
      referenceAssets: [], outfits: [],
    },
  ],
  locations: [
    { id: "alley", name: "雨巷", promptTemplate: "雨夜小巷，{prompt}", negativePrompt: "白天", referenceAssets: [] },
    { id: "station", name: "车站", promptTemplate: "清晨车站，{prompt}", negativePrompt: "夜晚", referenceAssets: [] },
  ],
  props: [{ id: "umbrella", name: "红伞", promptTemplate: "红色雨伞，{prompt}", referenceAssets: [] }],
  style: { prompt: "水彩漫剧，{prompt}", negativePrompt: "写实", referenceAssets: [] },
});
const bible = (): SeriesBible => {
  const parsed = parseSeriesBible(bibleRaw());
  assert.ok(parsed.ok);
  return parsed.value;
};
const QUALITY = {
  movement: { name: "原地动作", direction: "in-place", speed: "moderate", beats: 4, description: "主体原地自然动作" },
  tone: "neutral", bodyFraming: "upper-body", subjectHeightPermille: 700,
  lighting: { description: "均匀柔光", colorTempK: 4500 }, negativeTerms: [],
};
const shot = (id: string, extra: Record<string, unknown> = {}) => ({
  id, framing: "medium", angle: "eye-level",
  camera: { move: "push-in", speed: "slow", amplitudePermille: 400 },
  action: "走近", cast: [{ characterId: "lin", outfitId: "raincoat" }],
  propIds: ["umbrella"],
  visual: { kind: "generation", prompt: "撑伞走进雨巷", mediaKind: "video", keyframe: true }, quality: QUALITY,
  anchors: [],
  beats: [{ kind: "dialogue", speaker: "lin", text: "走吧。" }],
  ...extra,
});
const scriptRaw = () => ({
  episodes: [{
    id: "ep1", title: "第一集",
    acts: [{
      id: "act1", title: "相遇",
      scenes: [
        {
          id: "scene1", title: "雨巷", locationId: "alley",
          shots: [
            shot("shot1", {
              anchors: [{ role: "first", source: { kind: "prior-episode-tail", assetHash: HASH } }],
            }),
            shot("shot2", {
              continuity: "tail-head",
              anchors: [{ role: "first", source: { kind: "previous-tail" } }],
              cast: [{ characterId: "zhou" }],
              beats: [{ kind: "dialogue", speaker: "zhou", text: "等你很久了。" }],
            }),
            shot("shot3", { continuity: "tail-head", anchors: [{ role: "first", source: { kind: "previous-tail" } }] }),
          ],
        },
        {
          id: "scene2", title: "车站", locationId: "station",
          shots: [shot("shot4", { continuity: "cut" })],
        },
      ],
    }],
  }],
});

test("圣经：解析/哈希/条目指纹，改角色只变该条目、改音色独立条目", () => {
  const v1 = bible();
  assert.equal(bibleHash(v1), bibleHash(bible()));
  const v2 = parseSeriesBible(bibleRaw(2, "长发少女，{prompt}"));
  assert.ok(v2.ok);
  assert.deepEqual(bibleChangedEntries(v1, v2.value), ["character:lin"]);
  const voiceRaw = bibleRaw(2);
  (voiceRaw.characters[0] as Record<string, unknown>)["voice"] = "zh-CN-XiaoyiNeural";
  const vVoice = parseSeriesBible(voiceRaw);
  assert.ok(vVoice.ok);
  assert.deepEqual(bibleChangedEntries(v1, vVoice.value), ["voice:lin"]);
  assert.equal(parseSeriesBible({ ...bibleRaw(), version: 0 }).ok, false);
  const dup = bibleRaw();
  dup.characters.push(dup.characters[0] as never);
  assert.equal(parseSeriesBible(dup).ok, false);
});

test("圣经失效范围：改小林形象失效引用镜、改音色只失效配音镜", () => {
  const script = parseScriptIr(scriptRaw(), bible());
  assert.ok(script.ok);
  const v2 = parseSeriesBible(bibleRaw(2, "长发少女，{prompt}"));
  assert.ok(v2.ok);
  const inv = bibleInvalidation(script.value, bible(), v2.value);
  assert.deepEqual(inv.visualShots, ["shot1", "shot3", "shot4"]);
  assert.deepEqual(inv.narrationShots, []);
  const voiceRaw = bibleRaw(2);
  (voiceRaw.characters[0] as Record<string, unknown>)["voice"] = "zh-CN-XiaoyiNeural";
  const vVoice = parseSeriesBible(voiceRaw);
  assert.ok(vVoice.ok);
  const invVoice = bibleInvalidation(script.value, bible(), vVoice.value);
  assert.deepEqual(invVoice.visualShots, []);
  assert.deepEqual(invVoice.narrationShots, ["shot1", "shot3", "shot4"]);
});

test("IR 解析拒绝：未定义角色/场景/道具/换装、重复镜头、空节拍、非法运镜", () => {
  const b = bible();
  assert.ok(parseScriptIr(scriptRaw(), b).ok);
  const ghost = scriptRaw();
  ((ghost.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["beats"] as unknown[]) =
    [{ kind: "dialogue", speaker: "ghost", text: "台词" }];
  const ghostResult = parseScriptIr(ghost, b);
  assert.equal(ghostResult.ok, false);
  if (!ghostResult.ok) assert.match(ghostResult.error.message, /未定义角色说台词/);

  const badLocation = scriptRaw();
  (badLocation.episodes[0]?.acts[0]?.scenes[0] as Record<string, unknown>)["locationId"] = "nowhere";
  assert.equal(parseScriptIr(badLocation, b).ok, false);

  const badOutfit = scriptRaw();
  ((badOutfit.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["cast"] as Record<string, unknown>[])[0] =
    { characterId: "lin", outfitId: "tuxedo" };
  assert.equal(parseScriptIr(badOutfit, b).ok, false);

  const dupShot = scriptRaw();
  (dupShot.episodes[0]?.acts[0]?.scenes[1]?.shots[0] as Record<string, unknown>)["id"] = "shot1";
  assert.equal(parseScriptIr(dupShot, b).ok, false);

  const emptyBeats = scriptRaw();
  (emptyBeats.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["beats"] = [];
  assert.equal(parseScriptIr(emptyBeats, b).ok, false);

  const badCamera = scriptRaw();
  (badCamera.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["camera"] =
    { move: "static", speed: "normal", amplitudePermille: 500 };
  const cameraResult = parseScriptIr(badCamera, b);
  assert.equal(cameraResult.ok, false);
  if (!cameraResult.ok) assert.match(cameraResult.error.message, /固定镜头幅度必须为 0/);
});

test("锚点图：跨场景 tail-head morph 拒绝、边锚不一致拒绝、续集锚只许首镜、接续锚合法", () => {
  const b = bible();
  // shot4 在车站场改 tail-head 接雨巷尾帧 = morph 误用
  const morph = scriptRaw();
  const shot4 = morph.episodes[0]?.acts[0]?.scenes[1]?.shots[0] as Record<string, unknown>;
  shot4["continuity"] = "tail-head";
  shot4["anchors"] = [{ role: "first", source: { kind: "previous-tail" } }];
  const morphResult = parseScriptIr(morph, b);
  assert.equal(morphResult.ok, false);
  if (!morphResult.ok) assert.match(morphResult.error.message, /morph/);

  const noAnchor = scriptRaw();
  (noAnchor.episodes[0]?.acts[0]?.scenes[0]?.shots[1] as Record<string, unknown>)["anchors"] = [];
  assert.equal(parseScriptIr(noAnchor, b).ok, false);

  const sequelLate = scriptRaw();
  (sequelLate.episodes[0]?.acts[0]?.scenes[0]?.shots[1] as Record<string, unknown>)["anchors"] =
    [{ role: "first", source: { kind: "prior-episode-tail", assetHash: HASH } }];
  assert.equal(parseScriptIr(sequelLate, b).ok, false);

  // 已有视频接续：首镜 source-video 锚点合法
  const extend = scriptRaw();
  (extend.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["anchors"] =
    [{ role: "first", source: { kind: "source-video", assetHash: HASH, atTicks: 600000 } }];
  assert.ok(parseScriptIr(extend, b).ok);
  // 首尾双锚无 locationId 拒绝
  const dualNoLocation = scriptRaw();
  delete (dualNoLocation.episodes[0]?.acts[0]?.scenes[0] as Record<string, unknown>)["locationId"];
  (dualNoLocation.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["anchors"] = [
    { role: "first", source: { kind: "asset", assetHash: HASH } },
    { role: "last", source: { kind: "asset", assetHash: HASH } },
  ];
  assert.equal(parseScriptIr(dualNoLocation, b).ok, false);
});

test("运镜编译双方言：同一 ShotSpec 机位前置/主体前置，圣经模板合成", () => {
  const script = parseScriptIr(scriptRaw(), bible());
  assert.ok(script.ok);
  const flat = flattenScript(script.value)[0];
  assert.ok(flat);
  const cameraFirst = compileShotPrompt(flat, bible(), "camera-first");
  const subjectFirst = compileShotPrompt(flat, bible(), "subject-first");
  assert.ok(cameraFirst.ok && subjectFirst.ok);
  assert.match(cameraFirst.value.prompt, /^中景，平视机位，慢速缓慢推近/);
  assert.match(subjectFirst.value.prompt, /中景，平视机位，慢速缓慢推近（幅度 400‰）$/);
  for (const compiled of [cameraFirst.value, subjectFirst.value]) {
    assert.match(compiled.prompt, /黄色雨衣/);
    assert.match(compiled.prompt, /雨夜小巷/);
    assert.match(compiled.prompt, /红色雨伞/);
    assert.match(compiled.prompt, /水彩漫剧/);
    assert.match(compiled.negativePrompt, /多余手指/);
    assert.ok(compiled.referenceAssets.includes(HASH as never));
  }
});

test("takes：多候选记录/幂等/冲突、换选失效只沿 tail-head 链", () => {
  const script = parseScriptIr(scriptRaw(), bible());
  assert.ok(script.ok);
  const dependents = continuityDependents(script.value, "shot1");
  assert.ok(dependents.ok);
  assert.deepEqual(dependents.value, ["shot1", "shot2", "shot3"]);
  const cutDependents = continuityDependents(script.value, "shot3");
  assert.ok(cutDependents.ok);
  assert.deepEqual(cutDependents.value, ["shot3"]);

  const take = (id: string, hash: string) => ({
    id, shotId: "shot1", requestId: `gen-${id}`, assetHash: hash as never,
    mediaKind: "video" as const,
    cost: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 100 },
    deliveredBy: "chat", deliveredAtMs: 1000,
  });
  let set = emptyTakeSet("shot1");
  const first = recordTake(set, take("t1", HASH));
  assert.ok(first.ok);
  set = first.value;
  assert.equal(set.selectedTakeId, "t1");
  const second = recordTake(set, take("t2", "b".repeat(64)));
  assert.ok(second.ok);
  set = second.value;
  assert.equal(set.takes.length, 2);
  assert.equal(recordTake(set, take("t1", HASH)).ok, true);
  assert.equal(recordTake(set, take("t1", "c".repeat(64))).ok, false);
  const selected = selectTake(set, "t2");
  assert.ok(selected.ok);
  assert.equal(selected.value.changed, true);
  assert.equal(selected.value.set.selectedTakeId, "t2");
  const reselected = selectTake(selected.value.set, "t2");
  assert.ok(reselected.ok);
  assert.equal(reselected.value.changed, false);
  assert.equal(selectTake(set, "nope").ok, false);
  assert.ok(parseTakeSet(JSON.parse(JSON.stringify(set))).ok);
  assert.equal(parseTakeSet({ ...set, selectedTakeId: "ghost" }).ok, false);
});

test("连续性 QA：记录解析、drift/fail 触发重抽、pending 不触发", () => {
  const check = {
    id: "chk1", shotId: "shot1", referenceRole: "character",
    referenceAsset: HASH, frameAsset: "b".repeat(64),
    verdict: "drift", qualityItems: [{ item: "wardrobe-hair-anchor", verdict: "drift" }],
    reviewer: { kind: "human", id: "air" },
    note: "围巾颜色漂移", checkedAtMs: 2000,
  };
  const parsed = parseContinuityCheck(check);
  assert.ok(parsed.ok);
  assert.equal(continuityNeedsRetake(parsed.value), true);
  const pending = parseContinuityCheck({ ...check, verdict: "pending",
    qualityItems: [{ item: "hands-integrity", verdict: "pass" }] });
  assert.ok(pending.ok);
  assert.equal(continuityNeedsRetake(pending.value), false);
  assert.equal(parseContinuityCheck({ ...check, verdict: "maybe" }).ok, false);
  assert.equal(parseContinuityCheck({ ...check, frameAsset: "nope" }).ok, false);
  // 质感逐项：缺失/空/表外 item/重复拒绝；总 pass 但逐项 drift 仍重抽
  assert.equal(parseContinuityCheck({ ...check, qualityItems: undefined }).ok, false);
  assert.equal(parseContinuityCheck({ ...check, qualityItems: [] }).ok, false);
  assert.equal(parseContinuityCheck({ ...check,
    qualityItems: [{ item: "vibe", verdict: "pass" }] }).ok, false);
  assert.equal(parseContinuityCheck({ ...check, qualityItems: [
    { item: "hands-integrity", verdict: "pass" },
    { item: "hands-integrity", verdict: "fail" }] }).ok, false);
  const itemDrift = parseContinuityCheck({ ...check, verdict: "pass",
    qualityItems: [{ item: "expression-tone", verdict: "drift" }] });
  assert.ok(itemDrift.ok);
  assert.equal(continuityNeedsRetake(itemDrift.value), true);
});

test("质感规格：生成镜必填、非生成镜禁止、全身与特写矛盾拒绝、编译注入负面词", () => {
  const b = bible();
  const missing = scriptRaw();
  delete (missing.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>)["quality"];
  const missingResult = parseScriptIr(missing, b);
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) assert.match(missingResult.error.message, /quality 生成镜必填/);
  const conflict = scriptRaw();
  const shot0 = conflict.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>;
  shot0["framing"] = "close-up";
  shot0["quality"] = { ...QUALITY, bodyFraming: "full-body" };
  assert.equal(parseScriptIr(conflict, b).ok, false);
  const codeShot = scriptRaw();
  const code0 = codeShot.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>;
  code0["visual"] = { kind: "code" };
  assert.equal(parseScriptIr(codeShot, b).ok, false);
  const elegant = scriptRaw();
  const e0 = elegant.episodes[0]?.acts[0]?.scenes[0]?.shots[0] as Record<string, unknown>;
  e0["quality"] = { ...QUALITY, tone: "elegant-bright", bodyFraming: "full-body",
    movement: { name: "弹跳侧步手势舞", direction: "in-place", speed: "brisk", beats: 10,
      description: "小步左右弹跳踏步，双手胸前指点开掌腕花卡点" } };
  const parsed = parseScriptIr(elegant, b);
  assert.ok(parsed.ok);
  const flat = flattenScript(parsed.value)[0];
  assert.ok(flat);
  const compiled = compileShotPrompt(flat, b, "subject-first");
  assert.ok(compiled.ok);
  assert.match(compiled.value.prompt, /弹跳侧步手势舞/);
  assert.match(compiled.value.prompt, /优雅明亮/);
  assert.match(compiled.value.prompt, /全身入镜/);
  for (const term of ["魅惑表情", "扭胯", "多余手指", "乱码文字", "无意推镜"]) {
    assert.match(compiled.value.negativePrompt, new RegExp(term));
  }
});

test("动作匹配：姿态对跨场景合法、编译携带、失效沿匹配边；不成对/无节拍/非匹配边姿态拒绝", () => {
  const pose = { poseId: "pose-a", description: "右手抬至头侧", screenPosition: "center", motionDirection: "up" };
  const raw = {
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "雨巷", locationId: "alley", shots: [shot("shot1", { exitPose: pose })] },
      { id: "s2", title: "车站", locationId: "station", shots: [
        shot("shot2", { continuity: "match-action", entryPose: pose, cutBeat: { kind: "beat-peak", beat: 10 }, danceMove: { name: "转圈", description: "转圈中场景切换" } }),
        shot("shot3", { continuity: "cut" }),
      ] },
    ] }] }],
  };
  const parsed = parseScriptIr(raw, bible());
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const flat = flattenScript(parsed.value);
  const compiled = compileShotPrompt(flat[1] as never, bible(), "subject-first");
  assert.ok(compiled.ok);
  assert.match(compiled.value.prompt, /首帧姿态.*右手抬至头侧/);
  assert.match(compiled.value.prompt, /第 10 拍节拍顶点/);
  assert.match(compiled.value.prompt, /接缝舞步「转圈」跨切点连续完成/);
  const deps = continuityDependents(parsed.value, "shot1");
  assert.ok(deps.ok);
  assert.deepEqual(deps.value, ["shot1", "shot2"]);
  type Raw = { episodes: { acts: { scenes: { shots: Record<string, unknown>[] }[] }[] }[] };
  const shotAt = (r: Raw, scene: number, i: number) =>
    (r.episodes[0] as Raw["episodes"][number]).acts[0]!.scenes[scene]!.shots[i] as Record<string, unknown>;
  const badPair = structuredClone(raw) as Raw;
  shotAt(badPair, 1, 0)["entryPose"] = { ...pose, poseId: "pose-b" };
  assert.equal(parseScriptIr(badPair, bible()).ok, false);
  const noBeat = structuredClone(raw) as Raw;
  delete shotAt(noBeat, 1, 0)["cutBeat"];
  assert.equal(parseScriptIr(noBeat, bible()).ok, false);
  const noMove = structuredClone(raw) as Raw;
  delete shotAt(noMove, 1, 0)["danceMove"];
  assert.equal(parseScriptIr(noMove, bible()).ok, false);
  const stray = structuredClone(raw) as Raw;
  shotAt(stray, 1, 1)["entryPose"] = pose;
  assert.equal(parseScriptIr(stray, bible()).ok, false);
  const badPos = structuredClone(raw) as Raw;
  shotAt(badPos, 1, 0)["entryPose"] = { ...pose, screenPosition: "left" };
  assert.equal(parseScriptIr(badPos, bible()).ok, false);
});
