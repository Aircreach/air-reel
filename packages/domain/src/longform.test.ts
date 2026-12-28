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
  DYNAMIC_QUALITY_ITEM_IDS,
  missingDynamicQualityItems,
  parseContinuityCheck,
  parseScriptIr,
  parseSeriesBible,
  parseTakeSet,
  segmentGroups,
  shotStartBeats,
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
      referenceSet: [HASH].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })),
      outfits: [{ id: "raincoat", name: "雨衣", promptTemplate: "黄色雨衣，{prompt}", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })) }],
    },
    {
      id: "zhou", name: "老周", voice: "zh-CN-YunxiNeural",
      promptTemplate: "灰发老者，{prompt}", negativePrompt: "年轻化",
      referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })), outfits: [],
    },
  ],
  locations: [
    { id: "alley", name: "雨巷", promptTemplate: "雨夜小巷，{prompt}", negativePrompt: "白天", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })) },
    { id: "station", name: "车站", promptTemplate: "清晨车站，{prompt}", negativePrompt: "夜晚", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })) },
  ],
  props: [{ id: "umbrella", name: "红伞", promptTemplate: "红色雨伞，{prompt}", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })) }],
  style: { prompt: "水彩漫剧，{prompt}", negativePrompt: "写实", referenceSet: [].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })) },
});
const bible = (): SeriesBible => {
  const parsed = parseSeriesBible(bibleRaw());
  assert.ok(parsed.ok);
  return parsed.value;
};
const QUALITY = {
  tempo: "flowing",
  tone: "neutral", bodyFraming: "upper-body", subjectHeightPermille: 700,
  lighting: { description: "均匀柔光", colorTempK: 4500 }, negativeTerms: [],
};
const FRAME = { subjectXPermille: 500, subjectYPermille: 520, subjectHeightPermille: 700, colorTempK: 4500, motionPhasePermille: 500 };
const shot = (id: string, extra: Record<string, unknown> = {}) => ({
  id, framing: "medium", angle: "eye-level",
  camera: { move: "push-in", speed: "slow", amplitudePermille: 400 },
  action: "走近", cast: [{ characterId: "lin", outfitId: "raincoat" }],
  propIds: ["umbrella"],
  visual: { kind: "generation", prompt: "撑伞走进雨巷", mediaKind: "video", keyframe: true }, quality: QUALITY,
  anchors: [],
  beats: [{ kind: "dialogue", speaker: "lin", text: "走吧。" }],
  ...(extra["entryPose"] ? { entryFrame: FRAME } : {}),
  ...(extra["exitPose"] ? { exitFrame: FRAME } : {}),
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
  // 首条不自动选中（ADR-024）：未挑片 selectedTakeId=null。
  assert.equal(set.selectedTakeId, null);
  const second = recordTake(set, take("t2", "b".repeat(64)));
  assert.ok(second.ok);
  set = second.value;
  assert.equal(set.takes.length, 2);
  assert.equal(recordTake(set, take("t1", HASH)).ok, true);
  assert.equal(recordTake(set, take("t1", "c".repeat(64))).ok, false);
  const selected = selectTake(set, "t2", {
    takeId: "t2", reviewer: "air", warning: false, selectedAtMs: 2000,
  });
  assert.ok(selected.ok);
  assert.equal(selected.value.changed, true);
  assert.equal(selected.value.set.selectedTakeId, "t2");
  const reselected = selectTake(selected.value.set, "t2", {
    takeId: "t2", reviewer: "air", warning: false, selectedAtMs: 3000,
  });
  assert.ok(reselected.ok);
  assert.equal(reselected.value.changed, false);
  assert.equal(selectTake(set, "nope", {
    takeId: "nope", reviewer: "air", warning: false, selectedAtMs: 3000,
  }).ok, false);
  // 带警告选无理由拒绝；已选中无 selection 记录落盘拒绝。
  assert.equal(selectTake(set, "t1", {
    takeId: "t1", reviewer: "air", warning: true, selectedAtMs: 3000,
  }).ok, false);
  assert.equal(parseTakeSet({ ...set, selectedTakeId: "t1" }).ok, false);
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
  // 质感逐项：缺失/空/表外 item/重复拒绝；总判定与逐项矛盾拒绝（ADR-026）
  assert.equal(parseContinuityCheck({ ...check, qualityItems: undefined }).ok, false);
  assert.equal(parseContinuityCheck({ ...check, qualityItems: [] }).ok, false);
  assert.equal(parseContinuityCheck({ ...check,
    qualityItems: [{ item: "vibe", verdict: "pass" }] }).ok, false);
  assert.equal(parseContinuityCheck({ ...check, qualityItems: [
    { item: "hands-integrity", verdict: "pass" },
    { item: "hands-integrity", verdict: "fail" }] }).ok, false);
  const itemDrift = parseContinuityCheck({ ...check, verdict: "pass",
    qualityItems: [{ item: "expression-tone", verdict: "drift" }] });
  assert.equal(itemDrift.ok, false);
  assert.equal(parseContinuityCheck({ ...check, verdict: "fail",
    qualityItems: [{ item: "expression-tone", verdict: "pass" }] }).ok, false);
  const driftCheck = parseContinuityCheck({ ...check, verdict: "drift",
    qualityItems: [{ item: "expression-tone", verdict: "drift" }] });
  assert.ok(driftCheck.ok);
  assert.equal(continuityNeedsRetake(driftCheck.value), true);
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
  e0["quality"] = { ...QUALITY, tone: "elegant-demure", bodyFraming: "full-body",
    tempo: "crisp", subjectHeightPermille: 850 };
  e0["beats"] = [
    { kind: "dialogue", speaker: "lin", text: "走吧。" },
    { kind: "action", cue: { atBeat: 0, beats: 2, name: "提裙起势", accent: "accent",
      body: ["feet", "skirt", "arms"], direction: "in-place",
      description: "指尖捏裙侧缝等高提裙，右脚交叉脚尖点地落拍定点" } },
    { kind: "action", cue: { atBeat: 2, beats: 4, name: "晃步往返", accent: "flow",
      body: ["feet", "skirt", "shoulders", "gaze"], direction: "left",
      description: "脚尖先行交叉晃步，肩部起伏眼神按拍调度" } },
    { kind: "action", cue: { atBeat: 8, beats: 2, name: "定格", accent: "hold",
      body: ["skirt", "head", "gaze"], direction: "in-place",
      description: "裙摆荡至顶点停顿定格，低头浅笑" } },
  ];
  const parsed = parseScriptIr(elegant, b);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  const flat = flattenScript(parsed.value)[0];
  assert.ok(flat);
  const compiled = compileShotPrompt(flat, b, "subject-first");
  assert.ok(compiled.ok);
  assert.match(compiled.value.prompt, /动作节拍表：第 1–2 拍「提裙起势」/);
  assert.match(compiled.value.prompt, /重音落拍/);
  assert.match(compiled.value.prompt, /on the beat/);
  assert.match(compiled.value.prompt, /accent and hold/);
  assert.match(compiled.value.prompt, /上身参与/);
  assert.match(compiled.value.prompt, /滞后身体半拍/);
  assert.match(compiled.value.prompt, /首锚=开头姿势.*尾锚=hold 落点/);
  assert.doesNotMatch(compiled.value.prompt, /缓慢执行/);
  assert.match(compiled.value.prompt, /优雅含蓄/);
  assert.match(compiled.value.prompt, /全身入镜/);
  // 景别警告带（850‰ 全身镜）：编译标注不硬拒
  assert.equal(compiled.value.warnings.length, 2);
  assert.match(compiled.value.warnings.join("；"), /景别风险.*600–700/);
  assert.match(compiled.value.warnings.join("；"), /单生成单元上限/);
  for (const term of ["魅惑表情", "扭胯", "慢动作抒情", "多余手指", "乱码文字", "无意推镜", "静态摆拍"]) {
    assert.match(compiled.value.negativePrompt, new RegExp(term));
  }
  // 负面词瘦身：禁活力词已删（ADR-023）
  for (const term of ["弹跳", "手势舞", "跳跃"]) {
    assert.doesNotMatch(compiled.value.negativePrompt, new RegExp(term));
  }
});

test("动作匹配：姿态对跨场景合法、编译携带、失效沿匹配边；不成对/无节拍/非匹配边姿态拒绝", () => {
  const pose = { poseId: "pose-a", description: "右手抬至头侧", screenPosition: "center", motionDirection: "up" };
  const raw = {
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "雨巷", locationId: "alley", shots: [shot("shot1", { exitPose: pose })] },
      { id: "s2", title: "车站", locationId: "station", shots: [
        shot("shot2", { continuity: "match-action", entryPose: pose, cutBeat: { kind: "beat-peak", beat: 10 }, danceMove: { name: "转圈", description: "转圈中场景切换" },
          beats: [
            { kind: "action", cue: { atBeat: 0, beats: 2, name: "转圈入点", accent: "accent",
              body: ["feet", "arms", "head"], direction: "spin", description: "转圈顶点切入，右手抬至头侧落拍" } },
            { kind: "dialogue", speaker: "lin", text: "走吧。" },
          ] }),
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

test("动作节拍表：舞蹈镜强校验、music 网格、narration 放宽、旧形拒绝", () => {
  const cue = (atBeat: number, beats: number, accent: string, body: string[]) => ({
    kind: "action",
    cue: { atBeat, beats, name: `动作${atBeat}`, accent, body,
      direction: "in-place", description: "具体动作描述" },
  });
  const danceRaw = (beats: unknown[], clock: unknown = { kind: "music", bpm: 100, beatsPerShot: 10 }) => ({
    clock,
    verificationShotId: "shot1",
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "雨巷", locationId: "alley", shots: [
        shot("shot1", { quality: { ...QUALITY, tempo: "crisp", bodyFraming: "full-body", subjectHeightPermille: 650 }, beats }),
      ] },
    ] }] }],
  });
  const valid = [cue(0, 2, "accent", ["feet", "skirt", "arms"]), cue(2, 4, "flow", ["feet", "shoulders", "gaze"]), cue(8, 2, "hold", ["skirt", "head"])];
  assert.ok(parseScriptIr(danceRaw(valid), bible()).ok);
  // 一镜一动作 / 无重音 / 只有脚：舞蹈镜解析期拒绝
  assert.equal(parseScriptIr(danceRaw([cue(0, 10, "accent", ["feet", "arms"])]), bible()).ok, false);
  assert.equal(parseScriptIr(danceRaw([cue(0, 5, "flow", ["feet", "arms"]), cue(5, 5, "flow", ["feet", "head"])]), bible()).ok, false);
  assert.equal(parseScriptIr(danceRaw([cue(0, 5, "accent", ["feet"]), cue(5, 5, "flow", ["feet"])]), bible()).ok, false);
  // 重叠 / 乱序 / 超 beatsPerShot
  assert.equal(parseScriptIr(danceRaw([cue(0, 4, "accent", ["feet", "arms"]), cue(2, 4, "flow", ["feet", "head"])]), bible()).ok, false);
  assert.equal(parseScriptIr(danceRaw([cue(4, 2, "accent", ["feet", "arms"]), cue(0, 2, "flow", ["feet", "head"])]), bible()).ok, false);
  assert.equal(parseScriptIr(danceRaw([cue(0, 2, "accent", ["feet", "arms"]), cue(8, 4, "flow", ["feet", "head"])]), bible()).ok, false);
  // narration 时钟放宽：单 cue 与对白共存合法，仍须升序不重叠
  assert.ok(parseScriptIr(danceRaw(
    [{ kind: "dialogue", speaker: "lin", text: "走吧。" }, cue(0, 1, "flow", ["arms"])],
    { kind: "narration" },
  ), bible()).ok);
  assert.equal(parseScriptIr(danceRaw(
    [cue(0, 2, "flow", ["arms"]), cue(1, 1, "flow", ["head"])],
    { kind: "narration" },
  ), bible()).ok, false);
  // 旧形零兼容拒绝：action 自由文本、quality.movement
  const oldAction = parseScriptIr(danceRaw([{ kind: "action", text: "转身回眸" }], { kind: "narration" }), bible());
  assert.equal(oldAction.ok, false);
  if (!oldAction.ok) assert.match(oldAction.error.message, /自由文本已删除/);
  const oldQuality = danceRaw(valid) as { episodes: { acts: { scenes: { shots: Record<string, unknown>[] }[] }[] }[] };
  (oldQuality.episodes[0]!.acts[0]!.scenes[0]!.shots[0] as Record<string, unknown>)["quality"] =
    { ...QUALITY, movement: { name: "原地动作", direction: "in-place", speed: "slow", beats: 10, description: "摊满" } };
  const oldQualityResult = parseScriptIr(oldQuality, bible());
  assert.equal(oldQualityResult.ok, false);
  if (!oldQualityResult.ok) assert.match(oldQualityResult.error.message, /movement 已删除/);
});

test("cutBeat 对齐：music 入点全局拍序 + 入点 accent cue", () => {
  const pose = { poseId: "pose-a", description: "右手抬至头侧", screenPosition: "center", motionDirection: "up" };
  const cues = (entryAccent: string) => [
    { kind: "action", cue: { atBeat: 0, beats: 2, name: "入点", accent: entryAccent,
      body: ["feet", "arms"], direction: "in-place", description: "入点动作" } },
    { kind: "action", cue: { atBeat: 2, beats: 4, name: "晃步", accent: "flow",
      body: ["feet", "shoulders"], direction: "left", description: "晃步" } },
  ];
  const quality = { ...QUALITY, tempo: "crisp", bodyFraming: "full-body", subjectHeightPermille: 650 };
  const raw = (cutBeat: number, entryAccent: string) => ({
    clock: { kind: "music", bpm: 100, beatsPerShot: 10 },
    verificationShotId: "shot1",
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "雨巷", locationId: "alley", shots: [
        shot("shot1", { quality, exitPose: pose, beats: cues("accent") }),
      ] },
      { id: "s2", title: "车站", locationId: "station", shots: [
        shot("shot2", { quality, continuity: "match-action", entryPose: pose,
          cutBeat: { kind: "beat-peak", beat: cutBeat },
          danceMove: { name: "转圈", description: "转圈中场景切换" },
          beats: cues(entryAccent) }),
      ] },
    ] }] }],
  });
  assert.ok(parseScriptIr(raw(10, "accent"), bible()).ok);
  assert.equal(parseScriptIr(raw(9, "accent"), bible()).ok, false);
  assert.equal(parseScriptIr(raw(10, "flow"), bible()).ok, false);
});

test("动态五项：单一事实源派生、QA 覆盖缺口可判定", () => {
  assert.deepEqual([...DYNAMIC_QUALITY_ITEM_IDS], [
    "action-density", "beat-accent", "upper-body", "cloth-physics", "anchor-pose-keyframe",
  ]);
  assert.deepEqual(
    missingDynamicQualityItems([{ item: "hands-integrity", verdict: "pass" }]),
    [...DYNAMIC_QUALITY_ITEM_IDS],
  );
  assert.deepEqual(missingDynamicQualityItems(
    DYNAMIC_QUALITY_ITEM_IDS.map((item) => ({ item, verdict: "pass" as const })),
  ), []);
});

test("验证镜与候选数：music 必填、存在性/生成镜校验、takesPerShot 默认 3 与范围", () => {
  const cue = (atBeat: number, beats: number, accent: string) => ({
    kind: "action",
    cue: { atBeat, beats, name: `动作${atBeat}`, accent,
      body: ["feet", "skirt", "arms"], direction: "in-place",
      description: "具体动作描述" },
  });
  const danceShot = (id: string, beats: unknown[]) => shot(id, {
    quality: { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 },
    beats,
  });
  const raw = (extra: Record<string, unknown> = {}) => ({
    clock: { kind: "music", bpm: 100, beatsPerShot: 10 },
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "舞台", locationId: "alley", shots: [
        danceShot("shot1", [cue(0, 6, "accent"), cue(6, 4, "hold")]),
        { ...danceShot("shot2", [cue(0, 6, "accent"), cue(6, 4, "hold")]), continuity: "cut" },
      ] },
    ] }] }],
    ...extra,
  });
  // music 无验证镜拒绝；声明后默认 takesPerShot=3
  assert.equal(parseScriptIr(raw(), bible()).ok, false);
  const declared = parseScriptIr(raw({ verificationShotId: "shot2" }), bible());
  assert.ok(declared.ok, JSON.stringify(declared));
  assert.equal(declared.value.verificationShotId, "shot2");
  assert.equal(declared.value.takesPerShot, 3);
  // 不存在的验证镜拒绝；takesPerShot 越界拒绝
  assert.equal(parseScriptIr(raw({ verificationShotId: "ghost" }), bible()).ok, false);
  assert.equal(parseScriptIr(raw({ verificationShotId: "shot1", takesPerShot: 0 }), bible()).ok, false);
  assert.equal(parseScriptIr(raw({ verificationShotId: "shot1", takesPerShot: 11 }), bible()).ok, false);
  const one = parseScriptIr(raw({ verificationShotId: "shot1", takesPerShot: 1 }), bible());
  assert.ok(one.ok && one.value.takesPerShot === 1);
});

test("beat map 对齐：accent 落重音、hold 落呼吸、跨乐句须声明、无图回退均匀网格", () => {
  const cue = (atBeat: number, beats: number, accent: string, extra: Record<string, unknown> = {}) => ({
    kind: "action",
    cue: { atBeat, beats, name: `动作${atBeat}`, accent,
      body: ["feet", "skirt", "arms"], direction: "in-place",
      description: "具体动作描述", ...extra },
  });
  const beatMap = {
    bpm: 100,
    phrases: [
      { startBeat: 0, beats: 20, accentBeats: [0, 10], breathBeats: [6, 16] },
      { startBeat: 20, beats: 20, accentBeats: [20, 30], breathBeats: [26, 36] },
    ],
  };
  const raw = (shot1Beats: unknown[], clockExtra: Record<string, unknown> = { beatMap }) => ({
    clock: { kind: "music", bpm: 100, beatsPerShot: 10, ...clockExtra },
    verificationShotId: "shot1",
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "舞台", locationId: "alley", shots: [
        shot("shot1", {
          quality: { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 },
          beats: shot1Beats,
        }),
        shot("shot2", {
          continuity: "cut",
          quality: { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 },
          beats: [cue(0, 6, "accent"), cue(6, 4, "hold")],
        }),
      ] },
    ] }] }],
  });
  // 对齐：accent@0=重音、hold@6=呼吸（shot2 全局 10/16 同理）
  assert.ok(parseScriptIr(raw([cue(0, 6, "accent"), cue(6, 4, "hold")]), bible()).ok);
  // accent 偏离重音拍拒绝
  const offAccent = parseScriptIr(raw([cue(1, 5, "accent"), cue(6, 4, "hold")]), bible());
  assert.equal(offAccent.ok, false);
  if (!offAccent.ok) assert.match(offAccent.error.message, /重音拍/);
  // hold 不在呼吸停顿拒绝
  const offBreath = parseScriptIr(raw([cue(0, 5, "accent"), cue(5, 5, "hold")]), bible());
  assert.equal(offBreath.ok, false);
  if (!offBreath.ok) assert.match(offBreath.error.message, /呼吸停顿/);
  // beatMap BPM 与时钟不一致拒绝
  assert.equal(parseScriptIr(raw([cue(0, 6, "accent"), cue(6, 4, "hold")],
    { beatMap: { ...beatMap, bpm: 120 } }), bible()).ok, false);
  // 无 beatMap：均匀网格回退仍可解析（标注在 script_validate 层）
  assert.ok(parseScriptIr(raw([cue(1, 5, "accent"), cue(6, 4, "hold")], {}), bible()).ok);
});

test("beat map 跨乐句：未声明拒绝、声明放行、虚假声明拒绝", () => {
  const cue = (atBeat: number, beats: number, accent: string, extra: Record<string, unknown> = {}) => ({
    kind: "action",
    cue: { atBeat, beats, name: `动作${atBeat}`, accent,
      body: ["feet", "skirt", "arms"], direction: "in-place",
      description: "具体动作描述", ...extra },
  });
  // 乐句边界在全局拍 15（shot2 中段）：shot2 accent@0 全局10 长6 跨界
  const beatMap = {
    bpm: 100,
    phrases: [
      { startBeat: 0, beats: 15, accentBeats: [0, 10], breathBeats: [6] },
      { startBeat: 15, beats: 15, accentBeats: [20], breathBeats: [16, 26] },
    ],
  };
  const raw = (shot2Beats: unknown[]) => ({
    clock: { kind: "music", bpm: 100, beatsPerShot: 10, beatMap },
    verificationShotId: "shot1",
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "舞台", locationId: "alley", shots: [
        shot("shot1", {
          quality: { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 },
          beats: [cue(0, 6, "accent"), cue(6, 4, "flow")],
        }),
        shot("shot2", {
          continuity: "cut",
          quality: { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 },
          beats: shot2Beats,
        }),
      ] },
    ] }] }],
  });
  assert.equal(parseScriptIr(raw([cue(0, 6, "accent"), cue(6, 4, "hold")]), bible()).ok, false);
  assert.ok(parseScriptIr(raw([
    cue(0, 6, "accent", { crossPhrase: true }), cue(6, 4, "hold"),
  ]), bible()).ok);
  // 虚假声明：cue 实际在乐句内却声明跨句
  assert.equal(parseScriptIr(raw([
    cue(0, 4, "accent", { crossPhrase: true }), cue(6, 4, "hold"),
  ]), bible()).ok, false);
});

test("生成组拆分：复杂度超限拒绝提示拆分、段缝合校验、累计入拍（ADR-029）", () => {
  const cue = (atBeat: number, beats: number, accent: string) => ({
    kind: "action",
    cue: { atBeat, beats, name: `动作${atBeat}`, accent,
      body: ["feet", "skirt", "arms", "head"], direction: "in-place",
      description: "具体动作描述" },
  });
  const quality = { ...QUALITY, tempo: "held", bodyFraming: "full-body", subjectHeightPermille: 650 };
  const pose = { poseId: "pose-seam", description: "提裙 hold 落点，裙摆沉降", screenPosition: "center", motionDirection: "left" };
  const segShot = (id: string, extra: Record<string, unknown> = {}) => shot(id, {
    framing: "wide", camera: { move: "static", speed: "normal", amplitudePermille: 0 },
    quality, ...extra,
  });
  const raw = (shots: unknown[]) => ({
    clock: { kind: "music", bpm: 100, beatsPerShot: 10 },
    verificationShotId: "seg-a",
    episodes: [{ id: "ep1", title: "集", acts: [{ id: "act1", title: "幕", scenes: [
      { id: "s1", title: "舞台", locationId: "alley", shots },
    ] }] }],
  });
  const segA = segShot("seg-a", {
    durationBeats: 5, segment: { groupId: "opening", index: 0 }, exitPose: pose,
    beats: [cue(0, 3, "accent"), cue(3, 2, "hold")],
  });
  const segB = segShot("seg-b", {
    segment: { groupId: "opening", index: 1 }, continuity: "segment-seam",
    entryPose: pose, cutBeat: { kind: "beat-peak", beat: 5 },
    danceMove: { name: "提腿点地接晃步", description: "提腿脚尖点地落点姿态直接接晃步重音" },
    beats: [cue(0, 6, "accent"), cue(6, 4, "hold")],
  });
  const parsed = parseScriptIr(raw([segA, segB]), bible());
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.deepEqual(shotStartBeats(parsed.value), [0, 5]);
  assert.deepEqual(segmentGroups(parsed.value).get("opening"), ["seg-a", "seg-b"]);
  // cue 4 个超限：拒绝且提示拆生成组
  const tooMany = parseScriptIr(raw([segShot("seg-a", {
    beats: [cue(0, 2, "accent"), cue(2, 2, "flow"), cue(4, 2, "flow"), cue(6, 2, "hold")],
  })]), bible());
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.error.message, /拆成生成组/);
  // accent 3 个复杂度超限拒绝
  assert.equal(parseScriptIr(raw([segShot("seg-a", {
    beats: [cue(0, 2, "accent"), cue(2, 2, "accent"), cue(4, 2, "accent")],
  })]), bible()).ok, false);
  // 段间构图不一致 / cutBeat 不等于累计入拍 / 非段镜 segment-seam 拒绝
  assert.equal(parseScriptIr(raw([segA, { ...segB, framing: "medium" }]), bible()).ok, false);
  assert.equal(parseScriptIr(raw([segA, { ...segB, cutBeat: { kind: "beat-peak", beat: 10 } }]), bible()).ok, false);
  assert.equal(parseScriptIr(raw([segA, { ...segB, segment: undefined }]), bible()).ok, false);
  // durationBeats 超整镜拒绝
  assert.equal(parseScriptIr(raw([{ ...segA, durationBeats: 11 }]), bible()).ok, false);
});
