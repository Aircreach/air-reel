// timeline + text 投影：只读模型、生成命令，无自己的状态（docs/02）。
// 场景结构存在意见层 resolved.scenes 里，投影把它读成时间轴与字幕轨。
import {
  err,
  isIdString,
  ok,
  parseAssetHash,
  parseCommandId,
  parseLayerId,
  parseProposalId,
  type AssetHash,
  type Duration,
  type Interval,
  type JsonValue,
  type Result,
  type Tick,
} from "@aircreach/air-reel-core";
import type { Command, ProjectState, Proposal } from "./command.js";
import { resolveOpinions } from "./project.js";
import { parseTimeRemap, type TimeRemap } from "./mechanisms.js";

export type VisualKind = "image" | "video";
/** 词级边界：配音 Provider 数据随场景意见保存，偏移相对场景起点（tick）。 */
export interface NarrationWord {
  readonly text: string;
  readonly offsetTicks: number;
  readonly durationTicks: number;
}
export interface SceneGeneration {
  readonly prompt: string;
  readonly kind: VisualKind;
  readonly characterIds: readonly string[];
  /** true=先生成关键帧并经提案审批后才放行视频/图片生成请求。 */
  readonly keyframe: boolean;
  /**
   * 生成组：同组场景共享一次履约与关键帧审批（一镜头多句对白）。
   * 组内规格（prompt/kind/characterIds/keyframe）必须一致，
   * domain/generation 的 generationGroups 校验，请求时长=组总时长。
   */
  readonly groupId?: string;
}
/** 结构化说话人（对白轨标注；字幕文本另含说话人前缀供烧录）。 */
export interface SceneSpeaker {
  readonly id: string;
  readonly name: string;
}
/**
 * 源片段（导入长视频选段）：visualAsset 内的裁切起点与音频来源。
 * audio=source 保留源音频（与 narrationAsset 互斥），silent 静音；
 * 焦点千分比决定竖屏重构图裁切位置（500=居中）。
 */
export interface SceneSourceClip {
  readonly startTicks: number;
  readonly audio: "source" | "silent";
  readonly focusXPermille: number;
  readonly focusYPermille: number;
}
export interface Scene {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly narration: string;
  readonly durationTicks: Duration;
  readonly narrationAsset?: AssetHash;
  /** 生成/导入的画面素材（与代码镜头混排）；有 visualAsset 必有 visualKind。 */
  readonly visualAsset?: AssetHash;
  readonly visualKind?: VisualKind;
  readonly narrationWords?: readonly NarrationWord[];
  /** 配音文本已改、旧音频/词界失效，待重配音（不静默沿用）。 */
  readonly narrationStale?: boolean;
  /** 生成镜头规格（与 visualAsset 成品分开：规格是意图，素材是冻结结果）。 */
  readonly generation?: SceneGeneration;
  /** 首帧锚素材（双锚关键帧审批应用后，ADR-025）。 */
  readonly keyframeAsset?: AssetHash;
  /** 尾帧锚素材（与 keyframeAsset 成对）。 */
  readonly lastKeyframeAsset?: AssetHash;
  readonly speaker?: SceneSpeaker;
  readonly sourceClip?: SceneSourceClip;
  /** 剪辑救场时间重映射（ADR-030）。 */
  readonly timeRemap?: TimeRemap;
}

export interface TimelineClip {
  readonly scene: Scene;
  readonly interval: Interval;
}
export type TrackKind = "visual" | "narration" | "subtitle";
export interface TrackClip {
  readonly sceneId: string;
  readonly label: string;
  readonly interval: Interval;
  readonly detail: string;
}
export interface TimelineTrack {
  readonly kind: TrackKind;
  readonly label: string;
  readonly clips: readonly TrackClip[];
}
/** 场景意见来源：哪一层胜出、是否锁定（锁定/来源在 Timeline 可见）。 */
export interface OpinionSource {
  readonly opinionKey: string;
  readonly layerId: string;
  readonly author: string;
  readonly strength: number;
  readonly scope: string;
  readonly locksScope: boolean;
}
export interface Timeline {
  readonly clips: readonly TimelineClip[];
  readonly tracks: readonly TimelineTrack[];
  readonly source: OpinionSource | null;
  readonly totalDuration: Duration;
}
export interface TranscriptWord {
  readonly text: string;
  readonly interval: Interval;
}
export interface TranscriptSentence {
  readonly sceneId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly narration: string;
  readonly interval: Interval;
  /** word=词级对齐；sentence=无词界/配音失效，降级句级（显式标注）。 */
  readonly alignment: "word" | "sentence";
  readonly words: readonly TranscriptWord[];
  readonly narrationStale: boolean;
  readonly speaker?: SceneSpeaker;
}
export interface Transcript {
  readonly sentences: readonly TranscriptSentence[];
  readonly source: OpinionSource | null;
  readonly totalDuration: Duration;
}
export interface SubtitleCue {
  readonly sceneId: string;
  readonly text: string;
  readonly interval: Interval;
}

const asRecord = (v: JsonValue | undefined): Record<string, JsonValue> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, JsonValue>)
    : null;

/**
 * 场景投影。variant 给定时读变体解析后的意见（variant.<name>.scenes
 * 可覆盖结构，默认与基础规格同源——多规格派生不复制项目）。
 */
export function projectScenes(
  state: ProjectState,
  variant?: string | null,
): Result<readonly Scene[]> {
  const resolved = variant ? resolveOpinions(state.layers, variant) : state.resolved;
  const raw = resolved["scenes"];
  if (!Array.isArray(raw)) {
    return err({ kind: "validation", message: "resolved.scenes 必须是数组（结构意见层）" });
  }
  const scenes: Scene[] = [];
  for (const [i, item] of raw.entries()) {
    const r = asRecord(item as JsonValue);
    if (!r) return err({ kind: "validation", message: `scenes[${i}] 必须是对象` });
    const { id, title, subtitle, narration, durationTicks } = r;
    if (!isIdString(id)) {
      return err({
        kind: "validation",
        message: `scenes[${i}].id 不合法: ${String(id)}（须为字母数字开头、仅含字母数字 . _ -，最长 128）`,
      });
    }
    if (
      typeof title !== "string" ||
      typeof subtitle !== "string" ||
      typeof narration !== "string" ||
      typeof durationTicks !== "number" ||
      !Number.isInteger(durationTicks) ||
      durationTicks <= 0
    ) {
      return err({ kind: "validation", message: `scenes[${i}] 字段不合法` });
    }
    const scene: Scene = { id, title, subtitle, narration, durationTicks: durationTicks as Duration };
    const withAssets: { -readonly [K in keyof Scene]: Scene[K] } = { ...scene };
    for (const key of ["narrationAsset", "visualAsset"] as const) {
      const v = r[key];
      if (v !== undefined) {
        const hash = parseAssetHash(v);
        if (!hash.ok) return hash;
        withAssets[key] = hash.value;
      }
    }
    const visualKind = r["visualKind"];
    if (visualKind !== undefined) {
      if (visualKind !== "image" && visualKind !== "video") {
        return err({ kind: "validation", message: `scenes[${i}].visualKind 不合法: ${String(visualKind)}` });
      }
      withAssets.visualKind = visualKind;
    }
    if ((withAssets.visualAsset === undefined) !== (withAssets.visualKind === undefined)) {
      return err({ kind: "validation", message: `scenes[${i}] visualAsset 与 visualKind 必须成对出现` });
    }
    const keyframeAsset = r["keyframeAsset"];
    if (keyframeAsset !== undefined) {
      const hash = parseAssetHash(keyframeAsset);
      if (!hash.ok) return hash;
      withAssets.keyframeAsset = hash.value;
    }
    const lastKeyframeAsset = r["lastKeyframeAsset"];
    if (lastKeyframeAsset !== undefined) {
      const hash = parseAssetHash(lastKeyframeAsset);
      if (!hash.ok) return hash;
      withAssets.lastKeyframeAsset = hash.value;
    }
    if ((withAssets.keyframeAsset === undefined) !==
        (withAssets.lastKeyframeAsset === undefined)) {
      return err({
        kind: "validation",
        message: `scenes[${i}] keyframeAsset/lastKeyframeAsset 首尾双锚必须成对出现（ADR-025）`,
      });
    }
    const generation = r["generation"];
    if (generation !== undefined) {
      const g = asRecord(generation as JsonValue);
      if (
        !g || typeof g["prompt"] !== "string" || g["prompt"] === "" ||
        (g["kind"] !== "image" && g["kind"] !== "video") ||
        !Array.isArray(g["characterIds"]) ||
        !g["characterIds"].every((c) => typeof c === "string" && c !== "") ||
        typeof g["keyframe"] !== "boolean"
      ) {
        return err({ kind: "validation", message: `scenes[${i}].generation 形状不合法` });
      }
      if (g["groupId"] !== undefined && !isIdString(g["groupId"])) {
        return err({ kind: "validation", message: `scenes[${i}].generation.groupId 不合法（ID 规则）` });
      }
      withAssets.generation = {
        prompt: g["prompt"] as string,
        kind: g["kind"] as VisualKind,
        characterIds: [...(g["characterIds"] as string[])],
        keyframe: g["keyframe"] as boolean,
        ...(g["groupId"] !== undefined ? { groupId: g["groupId"] as string } : {}),
      };
    }
    const stale = r["narrationStale"];
    if (stale !== undefined) {
      if (typeof stale !== "boolean") {
        return err({ kind: "validation", message: `scenes[${i}].narrationStale 必须是布尔` });
      }
      withAssets.narrationStale = stale;
    }
    const words = r["narrationWords"];
    if (words !== undefined) {
      if (!Array.isArray(words)) {
        return err({ kind: "validation", message: `scenes[${i}].narrationWords 必须是数组` });
      }
      const parsedWords: NarrationWord[] = [];
      let prevEnd = 0;
      for (const [j, rawWord] of words.entries()) {
        const w = asRecord(rawWord as JsonValue);
        if (
          !w || typeof w["text"] !== "string" || w["text"] === "" ||
          typeof w["offsetTicks"] !== "number" || !Number.isInteger(w["offsetTicks"]) ||
          typeof w["durationTicks"] !== "number" || !Number.isInteger(w["durationTicks"]) ||
          (w["offsetTicks"] as number) < prevEnd || (w["durationTicks"] as number) <= 0 ||
          (w["offsetTicks"] as number) + (w["durationTicks"] as number) > durationTicks
        ) {
          return err({ kind: "validation", message: `scenes[${i}].narrationWords[${j}] 不合法（须单调且落在场景内）` });
        }
        prevEnd = (w["offsetTicks"] as number) + (w["durationTicks"] as number);
        parsedWords.push({
          text: w["text"] as string,
          offsetTicks: w["offsetTicks"] as number,
          durationTicks: w["durationTicks"] as number,
        });
      }
      withAssets.narrationWords = parsedWords;
    }
    const speaker = r["speaker"];
    if (speaker !== undefined) {
      const s = asRecord(speaker as JsonValue);
      if (!s || !isIdString(s["id"]) || typeof s["name"] !== "string" || s["name"] === "") {
        return err({ kind: "validation", message: `scenes[${i}].speaker 须含合法 id 与非空 name` });
      }
      withAssets.speaker = { id: s["id"] as string, name: s["name"] as string };
    }
    const sourceClip = r["sourceClip"];
    if (sourceClip !== undefined) {
      const c = asRecord(sourceClip as JsonValue);
      const permilleOk = (v: JsonValue | undefined): v is number =>
        typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 1000;
      if (
        !c || typeof c["startTicks"] !== "number" || !Number.isInteger(c["startTicks"]) ||
        (c["startTicks"] as number) < 0 ||
        (c["audio"] !== "source" && c["audio"] !== "silent") ||
        !permilleOk(c["focusXPermille"]) || !permilleOk(c["focusYPermille"])
      ) {
        return err({
          kind: "validation",
          message: `scenes[${i}].sourceClip 形状不合法（startTicks 非负整数、audio=source|silent、焦点 0..1000 千分比）`,
        });
      }
      // 非法组合不可表示：选段须有视频成品素材、不得与生成意图并存、
      // 源音频不得与配音素材双音频源。
      if (withAssets.visualKind !== "video" || withAssets.generation !== undefined) {
        return err({
          kind: "validation",
          message: `scenes[${i}].sourceClip 须 visualKind=video 且不得与 generation 并存（成品选段或生成意图二选一）`,
        });
      }
      if (c["audio"] === "source" && withAssets.narrationAsset !== undefined) {
        return err({
          kind: "validation",
          message: `scenes[${i}] sourceClip.audio=source 与 narrationAsset 双音频源互斥`,
        });
      }
      withAssets.sourceClip = {
        startTicks: c["startTicks"] as number,
        audio: c["audio"] as "source" | "silent",
        focusXPermille: c["focusXPermille"] as number,
        focusYPermille: c["focusYPermille"] as number,
      };
    }
    if (r["timeRemap"] !== undefined) {
      const remap = parseTimeRemap(r["timeRemap"], `scenes[${i}].timeRemap`);
      if (!remap.ok) return remap;
      withAssets.timeRemap = remap.value;
    }
    scenes.push(withAssets);
  }
  if (scenes.length === 0) return err({ kind: "validation", message: "至少需要一个场景" });
  const ids = new Set(scenes.map((s) => s.id));
  if (ids.size !== scenes.length) return err({ kind: "validation", message: "场景 id 重复" });
  return ok(scenes);
}

/** 场景意见的胜出来源层（variant 覆盖优先于基础键，与 resolveOpinions 同序）。 */
export function sceneOpinionSource(
  state: ProjectState,
  variant?: string | null,
): OpinionSource | null {
  const sorted = [...state.layers].sort((a, b) => a.strength - b.strength);
  let source: OpinionSource | null = null;
  const keys = variant ? ["scenes", `variant.${variant}.scenes`] : ["scenes"];
  for (const key of keys) {
    for (const layer of sorted) {
      if (key in layer.opinions) {
        source = {
          opinionKey: key, layerId: layer.id, author: layer.author,
          strength: layer.strength, scope: layer.scope, locksScope: layer.locksScope,
        };
      }
    }
  }
  return source;
}

export function projectTimeline(
  state: ProjectState,
  variant?: string | null,
): Result<Timeline> {
  const scenes = projectScenes(state, variant);
  if (!scenes.ok) return scenes;
  let cursor = 0;
  const clips: TimelineClip[] = scenes.value.map((scene) => {
    const interval: Interval = {
      start: cursor as Tick,
      end: (cursor + scene.durationTicks) as Tick,
    };
    cursor += scene.durationTicks;
    return { scene, interval };
  });
  const track = (kind: TrackKind, label: string, detail: (s: Scene) => string): TimelineTrack => ({
    kind,
    label,
    clips: clips.map((clip) => ({
      sceneId: clip.scene.id,
      label: kind === "subtitle" ? clip.scene.subtitle : clip.scene.title,
      interval: clip.interval,
      detail: detail(clip.scene),
    })),
  });
  return ok({
    clips,
    tracks: [
      track("visual", "画面", (s) => s.visualKind ?? "code-scene"),
      track("narration", "配音", (s) =>
        s.narrationStale
          ? "待重配音"
          : s.sourceClip?.audio === "source"
            ? "源音频"
            : s.narrationAsset
              ? s.speaker ? `已配音（${s.speaker.name}）` : "已配音"
              : "无配音"),
      track("subtitle", "字幕", (s) => s.subtitle),
    ],
    source: sceneOpinionSource(state, variant),
    totalDuration: cursor as Duration,
  });
}

/**
 * 文稿投影：字幕轨与时间轴互为投影，同一真相。
 * 空字幕（空白）场景不生成 cue——cue 存在即有字幕，QA 覆盖判定
 * 数 cue 即实查，不被空 cue 充数（空字幕场景由 QA detail 标注）。
 */
export function projectSubtitles(
  state: ProjectState,
  variant?: string | null,
): Result<readonly SubtitleCue[]> {
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;
  return ok(
    timeline.value.clips
      .filter((clip) => clip.scene.subtitle.trim() !== "")
      .map((clip) => ({
        sceneId: clip.scene.id,
        text: clip.scene.subtitle,
        interval: clip.interval,
      })),
  );
}

/** Transcript 投影：逐句对齐；词界齐全且配音未失效才标 word，否则降级句级。 */
export function projectTranscript(
  state: ProjectState,
  variant?: string | null,
): Result<Transcript> {
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;
  return ok({
    sentences: timeline.value.clips.map((clip) => {
      const stale = clip.scene.narrationStale === true;
      const words = !stale && clip.scene.narrationWords && clip.scene.narrationWords.length > 0
        ? clip.scene.narrationWords.map((w) => ({
            text: w.text,
            interval: {
              start: (clip.interval.start + w.offsetTicks) as Tick,
              end: (clip.interval.start + w.offsetTicks + w.durationTicks) as Tick,
            },
          }))
        : [];
      return {
        sceneId: clip.scene.id,
        title: clip.scene.title,
        subtitle: clip.scene.subtitle,
        narration: clip.scene.narration,
        interval: clip.interval,
        alignment: words.length > 0 ? "word" as const : "sentence" as const,
        words,
        narrationStale: stale,
        ...(clip.scene.speaker ? { speaker: clip.scene.speaker } : {}),
      };
    }),
    source: timeline.value.source,
    totalDuration: timeline.value.totalDuration,
  });
}

/** 选中语义：选中/播放头是投影参数不进状态；三视图共享同一解析结果。 */
export interface Selection {
  readonly revision: number;
  readonly sceneId: string | null;
  readonly sceneIndex: number;
  readonly interval: Interval | null;
  readonly playheadTick: number;
}
export function resolveSelection(
  state: ProjectState,
  selectedSceneId: string | null,
  playheadTick: number | null,
  variant?: string | null,
): Result<Selection> {
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;
  const total = timeline.value.totalDuration as number;
  const playhead = Math.min(Math.max(playheadTick ?? 0, 0), total);
  let index = timeline.value.clips.findIndex((c) => c.scene.id === selectedSceneId);
  if (index < 0) {
    index = timeline.value.clips.findIndex(
      (c) => playhead >= c.interval.start && playhead < c.interval.end);
  }
  if (index < 0) index = timeline.value.clips.length - 1;
  const clip = timeline.value.clips[index];
  return ok({
    revision: state.revision,
    sceneId: clip?.scene.id ?? null,
    sceneIndex: index,
    interval: clip?.interval ?? null,
    playheadTick: playheadTick === null && clip ? clip.interval.start : playhead,
  });
}

// ---- 编辑意图 → 提案命令（投影生成命令，无状态零 IO，docs/02）----
// 【炫技标注】判别联合消灭"编辑类型字符串 + 可选字段拼凑"的非法组合；
// 每条意图一命令，部分接受粒度与 Agent 提案一致。
export type EditIntent =
  | { readonly kind: "move-scene"; readonly sceneId: string; readonly toIndex: number }
  | { readonly kind: "trim-scene"; readonly sceneId: string; readonly durationTicks: number }
  | { readonly kind: "delete-scene"; readonly sceneId: string }
  | { readonly kind: "split-scene"; readonly sceneId: string;
      readonly atTick: number; readonly newSceneId: string }
  | { readonly kind: "edit-subtitle"; readonly sceneId: string; readonly text: string }
  | { readonly kind: "edit-narration"; readonly sceneId: string; readonly text: string };

const INTENT_KINDS: readonly string[] = [
  "move-scene", "trim-scene", "delete-scene", "split-scene", "edit-subtitle", "edit-narration",
];

/** 跨边界解析编辑意图（HTTP 输入运行时校验，类型不冒充防线）。 */
export function parseEditIntent(raw: unknown): Result<EditIntent> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err({ kind: "validation", message: "编辑意图必须是对象" });
  }
  const r = raw as Record<string, unknown>;
  const kind = r["kind"];
  const sceneId = r["sceneId"];
  if (typeof kind !== "string" || !INTENT_KINDS.includes(kind)) {
    return err({ kind: "validation", message: `编辑意图 kind 不合法: ${String(kind)}` });
  }
  if (typeof sceneId !== "string" || sceneId === "") {
    return err({ kind: "validation", message: "编辑意图 sceneId 必须是非空字符串" });
  }
  switch (kind) {
    case "move-scene": {
      const toIndex = r["toIndex"];
      if (typeof toIndex !== "number" || !Number.isInteger(toIndex) || toIndex < 0) {
        return err({ kind: "validation", message: "move-scene.toIndex 必须是非负整数" });
      }
      return ok({ kind, sceneId, toIndex });
    }
    case "trim-scene": {
      const durationTicks = r["durationTicks"];
      if (typeof durationTicks !== "number" || !Number.isInteger(durationTicks) || durationTicks <= 0) {
        return err({ kind: "validation", message: "trim-scene.durationTicks 必须是正整数 tick" });
      }
      return ok({ kind, sceneId, durationTicks });
    }
    case "delete-scene":
      return ok({ kind, sceneId });
    case "split-scene": {
      const atTick = r["atTick"]; const newSceneId = r["newSceneId"];
      if (typeof atTick !== "number" || !Number.isInteger(atTick) || atTick <= 0 ||
          !isIdString(newSceneId)) {
        return err({ kind: "validation", message: "split-scene 需要正整数 atTick 与合法 newSceneId（ID 规则）" });
      }
      return ok({ kind, sceneId, atTick, newSceneId });
    }
    default: {
      const text = r["text"];
      if (typeof text !== "string" || text.trim() === "") {
        return err({ kind: "validation", message: `${kind}.text 必须是非空字符串` });
      }
      return ok({ kind: kind as "edit-subtitle" | "edit-narration", sceneId, text: text.trim() });
    }
  }
}

/** 场景→意见 JSON（编辑命令/生成回填共用同一序列化，防第二份形状）。 */
export const sceneToOpinionJson = (scene: Scene): JsonValue => ({
  id: scene.id,
  title: scene.title,
  subtitle: scene.subtitle,
  narration: scene.narration,
  durationTicks: scene.durationTicks,
  ...(scene.narrationAsset ? { narrationAsset: scene.narrationAsset } : {}),
  ...(scene.visualAsset ? { visualAsset: scene.visualAsset } : {}),
  ...(scene.visualKind ? { visualKind: scene.visualKind } : {}),
  ...(scene.narrationWords
    ? { narrationWords: scene.narrationWords.map((w) => ({ ...w })) }
    : {}),
  ...(scene.narrationStale !== undefined ? { narrationStale: scene.narrationStale } : {}),
  ...(scene.generation
    ? { generation: { ...scene.generation, characterIds: [...scene.generation.characterIds] } }
    : {}),
  ...(scene.keyframeAsset ? { keyframeAsset: scene.keyframeAsset } : {}),
  ...(scene.lastKeyframeAsset ? { lastKeyframeAsset: scene.lastKeyframeAsset } : {}),
  ...(scene.speaker ? { speaker: { ...scene.speaker } } : {}),
  ...(scene.sourceClip ? { sourceClip: { ...scene.sourceClip } } : {}),
  ...(scene.timeRemap ? { timeRemap: JSON.parse(JSON.stringify(scene.timeRemap)) as JsonValue } : {}),
});

function applyIntent(scenes: readonly Scene[], intent: EditIntent): Result<readonly Scene[]> {
  const index = scenes.findIndex((s) => s.id === intent.sceneId);
  if (index < 0) return err({ kind: "not-found", message: `场景不存在: ${intent.sceneId}` });
  const scene = scenes[index] as Scene;
  switch (intent.kind) {
    case "move-scene": {
      if (intent.toIndex >= scenes.length) {
        return err({ kind: "validation", message: `move-scene.toIndex 超出范围: ${intent.toIndex}` });
      }
      const next = [...scenes];
      next.splice(index, 1);
      next.splice(intent.toIndex, 0, scene);
      return ok(next);
    }
    case "trim-scene": {
      // 裁短到词界之外会让词界越界：显式拒绝，不静默截断对齐数据。
      const lastWordEnd = (scene.narrationWords ?? []).reduce(
        (max, w) => Math.max(max, w.offsetTicks + w.durationTicks), 0);
      if (!scene.narrationStale && intent.durationTicks < lastWordEnd) {
        return err({
          kind: "validation",
          message: `裁剪时长 ${intent.durationTicks} 小于词级对齐末端 ${lastWordEnd}，先改配音文本或保留时长`,
        });
      }
      return ok(scenes.map((s, i) => i === index
        ? { ...s, durationTicks: intent.durationTicks as Duration } : s));
    }
    case "delete-scene": {
      if (scenes.length <= 1) {
        return err({ kind: "validation", message: "至少保留一个场景，不能删空" });
      }
      return ok(scenes.filter((_, i) => i !== index));
    }
    case "split-scene": {
      if (intent.atTick >= scene.durationTicks) {
        return err({ kind: "validation", message: `split-scene.atTick 必须落在场景内: ${intent.atTick}` });
      }
      if (scenes.some((s) => s.id === intent.newSceneId)) {
        return err({ kind: "validation", message: `新场景 id 已存在: ${intent.newSceneId}` });
      }
      const words = scene.narrationWords ?? [];
      if (words.some((w) => w.offsetTicks < intent.atTick &&
          intent.atTick < w.offsetTicks + w.durationTicks)) {
        return err({ kind: "validation", message: "分割点落在词内，请选词边界 tick" });
      }
      const firstWords = words.filter((w) => w.offsetTicks + w.durationTicks <= intent.atTick);
      const secondWords = words.filter((w) => w.offsetTicks >= intent.atTick)
        .map((w) => ({ ...w, offsetTicks: w.offsetTicks - intent.atTick }));
      // 字幕按时长比例分字；配音文本有词界时按词分，无词界时整句留前段。
      // 两段都标记待重配音并去掉旧音频：分割后旧音频与任一段都不对应。
      const subtitleChars = [...scene.subtitle];
      const cut = Math.min(subtitleChars.length,
        Math.round(subtitleChars.length * intent.atTick / scene.durationTicks));
      const { narrationAsset: _a, visualAsset: _v, visualKind: _k, narrationWords: _w, ...base } = scene;
      const { generation: _g, keyframeAsset: _kf, lastKeyframeAsset: _lkf, ...secondBase } = base;
      const first: Scene = {
        ...base,
        subtitle: subtitleChars.slice(0, cut).join("") || scene.subtitle,
        narration: firstWords.length > 0 ? firstWords.map((w) => w.text).join("") : scene.narration,
        durationTicks: intent.atTick as Duration,
        ...(scene.visualAsset ? { visualAsset: scene.visualAsset } : {}),
        ...(scene.visualKind ? { visualKind: scene.visualKind } : {}),
        ...(firstWords.length > 0 ? { narrationWords: firstWords } : {}),
        narrationStale: true,
      };
      const second: Scene = {
        ...secondBase,
        // 选段分割：后段裁切起点随分割点后移，源时间轴不断裂。
        ...(scene.sourceClip
          ? { sourceClip: { ...scene.sourceClip, startTicks: scene.sourceClip.startTicks + intent.atTick } }
          : {}),
        id: intent.newSceneId,
        title: `${scene.title}（续）`,
        subtitle: subtitleChars.slice(cut).join("") || scene.subtitle,
        narration: secondWords.length > 0 ? secondWords.map((w) => w.text).join("") : scene.narration,
        durationTicks: (scene.durationTicks - intent.atTick) as Duration,
        ...(secondWords.length > 0 ? { narrationWords: secondWords } : {}),
        narrationStale: true,
      };
      return ok([...scenes.slice(0, index), first, second, ...scenes.slice(index + 1)]);
    }
    case "edit-subtitle":
      return ok(scenes.map((s, i) => i === index ? { ...s, subtitle: intent.text } : s));
    case "edit-narration":
      // 改配音文本：旧音频与词界失效，显式标记待重配音并移除词界，
      // 对齐降级句级；不静默沿用（docs/07）。
      return ok(scenes.map((s, i) => {
        if (i !== index) return s;
        const { narrationWords: _dropped, ...rest } = s;
        return { ...rest, narration: intent.text, narrationStale: true };
      }));
  }
}

const intentReason = (intent: EditIntent): string => {
  switch (intent.kind) {
    case "move-scene": return `移动场景 ${intent.sceneId} 到第 ${intent.toIndex + 1} 位`;
    case "trim-scene": return `裁剪场景 ${intent.sceneId} 时长到 ${intent.durationTicks} tick`;
    case "delete-scene": return `删除场景 ${intent.sceneId}`;
    case "split-scene": return `在 tick ${intent.atTick} 分割场景 ${intent.sceneId}`;
    case "edit-subtitle": return `改场景 ${intent.sceneId} 字幕`;
    case "edit-narration": return `改场景 ${intent.sceneId} 配音文本（待重配音）`;
  }
};

export interface EditProposalOptions {
  readonly proposalId: string;
  readonly author: string;
  readonly variant?: string | null;
  /** 命令/层 id 前缀，调用方注入唯一性（确定性：内核不生成随机）。 */
  readonly idPrefix: string;
}

/**
 * 编辑意图序列 → 提案（每意图一命令，顺序模拟）。锁定 scope 被他人
 * 锁定时直接冲突拒绝并给出路；命令 scope 沿用来源层 scope，
 * 总线折叠时锁定检查同样生效（双防线）。
 */
export function generateEditProposal(
  state: ProjectState,
  intents: readonly EditIntent[],
  options: EditProposalOptions,
): Result<Proposal<"proposed">> {
  if (intents.length === 0) {
    return err({ kind: "validation", message: "至少一条编辑意图" });
  }
  const proposalId = parseProposalId(options.proposalId);
  if (!proposalId.ok) return proposalId;
  const scenes = projectScenes(state, options.variant ?? null);
  if (!scenes.ok) return scenes;
  const source = sceneOpinionSource(state, options.variant ?? null);
  const scope = source?.scope ?? "structure";
  for (const layer of state.layers) {
    if (layer.locksScope && layer.scope === scope && layer.author !== options.author) {
      return err({
        kind: "conflict",
        message: `scope ${scope} 已被 ${layer.author} 锁定，编辑被拒绝；请锁定者解锁（撤锁定层）或由锁定者提案`,
      });
    }
  }
  const opinionKey = source?.opinionKey ?? "scenes";
  const baseStrength = Math.max(0, ...state.layers.map((l) => l.strength));
  const commands: Command[] = [];
  let current: readonly Scene[] = scenes.value;
  for (const [i, intent] of intents.entries()) {
    const next = applyIntent(current, intent);
    if (!next.ok) return next;
    current = next.value;
    const commandId = parseCommandId(`${options.idPrefix}-cmd-${i + 1}`);
    if (!commandId.ok) return commandId;
    const layerId = parseLayerId(`${options.idPrefix}-layer-${i + 1}`);
    if (!layerId.ok) return layerId;
    commands.push({
      id: commandId.value,
      expectedRevision: state.revision + i,
      author: options.author,
      reason: intentReason(intent),
      scope,
      reversibility: "reversible",
      body: {
        kind: "add-layer",
        layer: {
          id: layerId.value,
          strength: baseStrength + 10 * (i + 1),
          scope,
          author: options.author,
          locksScope: false,
          opinions: { [opinionKey]: current.map(sceneToOpinionJson) },
        },
      },
    });
  }
  return ok({
    id: proposalId.value,
    baseRevision: state.revision,
    author: options.author,
    commands,
    acceptedCommandIds: [],
    status: "proposed",
  });
}
