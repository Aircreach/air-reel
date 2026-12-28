// script-ir：剧本 IR + 镜头规格 + 锚点图 + 提示词编译（docs/10.3-2/3/4，
// ADR-018）。集→幕→场（连续性单位）→镜（生成/审批最小单位）→节拍。
// 领域零 IO 纯函数；跨边界解析拒绝非法结构并指出位置。
// 【炫技标注】判别联合（节拍/画面来源/锚点来源/连续性边）消灭布尔
// 旗标拼凑的非法组合；锚点边校验把社区 morph 误用（跨场景首尾帧）
// 从"提示词自觉"降为解析期拒绝；运镜结构化 + 方言编译消灭换通道
// 重写提示词的漂移类别。
import {
  err,
  isIdString,
  ok,
  parseAssetHash,
  type AssetHash,
  type Result,
} from "@aircreach/air-reel-core";
import type { AssetRights } from "./asset.js";
import { isAssetRights } from "./asset.js";
import {
  parseActionCue,
  parseShotQuality,
  qualityNegativeTerms,
  qualityPromptText,
  subjectHeightWarning,
  type ActionCue,
  type ShotQuality,
} from "./quality.js";
import {
  parseTimeRemap,
  type TimeRemap,
} from "./mechanisms.js";
import {
  parseMasterClock,
  validateCuesAgainstBeatMap,
  type MasterClock,
} from "./music-clock.js";
import {
  bibleChangedEntries,
  referenceSetHashes,
  type BibleEntryKey,
  type SeriesBible,
} from "./bible.js";
import { parseContinuityFrame, validateContinuityFrames, type ContinuityFrameSignature } from "./annotation.js";

export type Framing =
  | "extreme-wide" | "wide" | "medium-wide" | "medium" | "medium-close-up"
  | "close-up" | "extreme-close-up";
export type CameraAngle = "eye-level" | "low" | "high" | "overhead" | "dutch";
export type CameraMove =
  | "static" | "push-in" | "pull-out" | "pan" | "tilt" | "track" | "crane"
  | "orbit" | "handheld";
export interface CameraSpec {
  readonly move: CameraMove;
  readonly speed: "slow" | "normal" | "fast";
  /** 幅度千分比 0..1000（static 必须 0，非法组合解析期拒绝）。 */
  readonly amplitudePermille: number;
  readonly direction?: "left" | "right" | "up" | "down";
}
export interface CastEntry {
  readonly characterId: string;
  readonly outfitId?: string;
  /** 站位/姿态描述（blocking）：画面内位置与朝向。 */
  readonly blocking?: string;
}
export type AnchorRole = "first" | "middle" | "last";
export type AnchorSource =
  | { readonly kind: "asset"; readonly assetHash: AssetHash }
  /** 上一镜尾帧接续：必须与 continuity=tail-head 边一致出现。 */
  | { readonly kind: "previous-tail" }
  /** 已有视频接续生成：源视频素材 + 锚定时刻（抽帧在平台动作层）。 */
  | { readonly kind: "source-video"; readonly assetHash: AssetHash; readonly atTicks: number }
  /** 续集锚定：上集尾帧素材，只许全剧首镜。 */
  | { readonly kind: "prior-episode-tail"; readonly assetHash: AssetHash };
export interface ShotAnchor {
  readonly role: AnchorRole;
  readonly source: AnchorSource;
}
/**
 * 姿态锚点（docs/10.7，ADR-020）：动作匹配剪辑的接缝。上镜 exitPose
 * 与本镜 entryPose 同 poseId 成对，切点在动作顶点、场景瞬间切换而
 * 动作连贯。screenPosition/motionDirection 是匹配成立的构图条件，
 * 结构化声明而非提示词自觉。
 */
export interface PoseAnchor {
  readonly poseId: string;
  readonly description: string;
  readonly screenPosition: "center" | "left" | "right";
  readonly motionDirection?: "left" | "right" | "up" | "down" | "toward-camera" | "spin";
}
/**
 * 接缝舞步（ADR-020 补充）：场景切换的接缝本身必须是舞步的一部分
 * （转圈/挥手遮镜/提裙/甩头回眸/踏步），不是额外转场特效。
 * 匹配边必填并标注舞步名，编译进提示词体现动作跨切点连续。
 */
export interface DanceMove {
  readonly name: string;
  readonly description: string;
}
/** 切点绑节拍顶点：beat 为本镜入点在主时钟节拍网格上的拍序。 */
export interface CutBeat {
  readonly kind: "beat-peak";
  readonly beat: number;
}
/** 镜头间连续性边（与上一镜的关系；首镜无边）。match-action /
 * occlusion-wipe 跨场景合法（剪辑切点，非首尾帧生成过渡）。 */
export type ContinuityEdge =
  | "tail-head" | "same-scene" | "cut" | "jump-cut"
  | "match-action" | "occlusion-wipe" | "segment-seam";
/** 姿态成对边：match-action/occlusion-wipe 跨场景切缝，
 * segment-seam 是生成组同场景段间缝合（ADR-029）。 */
export const isPoseMatchEdge = (edge: ContinuityEdge | undefined): boolean =>
  edge === "match-action" || edge === "occlusion-wipe" || edge === "segment-seam";
/**
 * 生成组段（ADR-029）：一个生成单元只承载一个动作乐句，复杂
 * 动作链在脚本层拆成同组连续段，剪辑层缝合（同场景同构图、
 * 接缝顶点切、段间锚帧链 exitPose=下段 entryPose）。index 自
 * 0 升序连续；组内段不得被其它镜插入。
 */
export interface GenerationSegment {
  readonly groupId: string;
  readonly index: number;
}
/** 单生成单元动作复杂度上限（ADR-029）：cue>3 或 accent>2
 * 解析期拒绝并提示拆分——模型一段只执行得了一个乐句。 */
export const MAX_ACTION_CUES_PER_GENERATION_UNIT = 3;
export const MAX_ACCENT_CUES_PER_GENERATION_UNIT = 2;
export type ShotVisual =
  | {
      readonly kind: "generation";
      readonly prompt: string;
      readonly mediaKind: "image" | "video";
      readonly keyframe: boolean;
    }
  | {
      readonly kind: "file";
      readonly file: string;
      readonly mediaKind: "image" | "video";
      readonly source: string;
      readonly license: string;
      readonly rights?: AssetRights;
      readonly generator?: string;
      readonly prompt?: string;
    }
  | { readonly kind: "code" };
export type Beat =
  | { readonly kind: "dialogue"; readonly speaker: string; readonly text: string; readonly subtitle?: string }
  | { readonly kind: "narration"; readonly text: string; readonly subtitle?: string }
  /** 动作节拍点（docs/11.1，ADR-023）：结构化 cue，自由文本已删。 */
  | { readonly kind: "action"; readonly cue: ActionCue; readonly subtitle?: string };
/** 本镜动作节拍表（beats 中 action cue 按声明序；解析期已验升序不重叠）。 */
export const shotActionCues = (shot: ShotSpec): readonly ActionCue[] =>
  shot.beats.flatMap((beat) => (beat.kind === "action" ? [beat.cue] : []));
export interface ShotSpec {
  readonly id: string;
  readonly title?: string;
  readonly framing: Framing;
  readonly angle: CameraAngle;
  readonly camera: CameraSpec;
  /** 动作描述（画面里发生什么；与对白节拍分开）。 */
  readonly action: string;
  readonly targetDurationTicks?: number;
  /** 本生成单元拍数（music 时钟，ADR-029）：缺省=beatsPerShot，
   * 段可短于整镜（如开头段 5 拍）；超 beatsPerShot 拒绝拆分。 */
  readonly durationBeats?: number;
  /** 生成组段声明（ADR-029）；缺省=独立生成单元。 */
  readonly segment?: GenerationSegment;
  /** 剪辑救场时间重映射（ADR-030）：变速曲线对拍点/handle/补帧。 */
  readonly rescue?: TimeRemap;
  readonly cast: readonly CastEntry[];
  readonly propIds: readonly string[];
  readonly visual: ShotVisual;
  /** 质感规格（docs/10.8）：生成镜必填、非生成镜禁止。 */
  readonly quality?: ShotQuality;
  readonly anchors: readonly ShotAnchor[];
  /** 与上一镜的连续性边；全剧首镜必须缺省，其余必填。 */
  readonly continuity?: ContinuityEdge;
  /** 入姿态（首锚=开头姿势/动势，ADR-029）：仅姿态成对边可
   * 声明，必须与上镜 exitPose 成对。 */
  readonly entryPose?: PoseAnchor;
  /** 出姿态（尾锚=hold 落点姿态，ADR-029）：不是摆幅/动作顶点
   * ——顶点帧裙摆夸张易崩；落点是动作收住、裙摆沉降的姿态。 */
  readonly exitPose?: PoseAnchor;
  /** 入/出接缝帧签名（ADR-032）：匹配边必填成对校验画面/光线/相位。 */
  readonly entryFrame?: ContinuityFrameSignature;
  readonly exitFrame?: ContinuityFrameSignature;
  /** 切点节拍顶点：匹配边必填，非匹配边禁止。 */
  readonly cutBeat?: CutBeat;
  /** 接缝舞步：匹配边必填（转场与舞蹈动作融合），非匹配边禁止。 */
  readonly danceMove?: DanceMove;
  readonly beats: readonly Beat[];
}
export interface ScriptScene {
  readonly id: string;
  readonly title: string;
  /** 圣经场景 id（连续性单位）；无圣经场景时可缺省。 */
  readonly locationId?: string;
  readonly shots: readonly ShotSpec[];
}
export interface ScriptAct {
  readonly id: string;
  readonly title: string;
  readonly scenes: readonly ScriptScene[];
}
export interface ScriptEpisode {
  readonly id: string;
  readonly title: string;
  readonly acts: readonly ScriptAct[];
}
export interface ScriptIr {
  /** 主时钟（ADR-019/023）：music 时 cues 绑节拍网格、舞蹈镜强校验；
   * narration 时 cue atBeat 为顺序位。缺省解析为 narration。 */
  readonly clock: MasterClock;
  /** 验证镜（docs/11.3，ADR-024）：music/舞蹈脚本必填、其余可选；
   * 声明时必须存在且为 generation 镜。整批关键帧批准后先只发
   * 验证镜 visual 多候选，QA 动态项全过+挑片才放行其余镜。 */
  readonly verificationShotId?: string;
  /** 每镜 visual 候选数（默认 3，1–10）：多候选挑片是常态，
   * 显式声明 1 即单抽（预算门按此预留预估）。 */
  readonly takesPerShot: number;
  readonly episodes: readonly ScriptEpisode[];
}
/** takesPerShot 缺省值（ADR-024：社区成品率约 1/4，默认 3 候选）。 */
export const DEFAULT_TAKES_PER_SHOT = 3;
/** 摊平镜头（带所属场/幕/集与全局序）：失效/锚点/编译的统一遍历口径。 */
export interface FlatShot {
  readonly episodeId: string;
  readonly actId: string;
  readonly sceneId: string;
  readonly locationId?: string;
  readonly index: number;
  readonly shot: ShotSpec;
}
export function flattenScript(script: ScriptIr): readonly FlatShot[] {
  const out: FlatShot[] = [];
  for (const ep of script.episodes)
    for (const act of ep.acts)
      for (const scene of act.scenes)
        for (const shot of scene.shots)
          out.push({
            episodeId: ep.id, actId: act.id, sceneId: scene.id,
            ...(scene.locationId !== undefined ? { locationId: scene.locationId } : {}),
            index: out.length, shot,
          });
  return out;
}
/** 各生成单元累计入拍（music 时钟，ADR-029）：段长 durationBeats
 * 缺省 beatsPerShot，累计而非镜序×均匀镜长。narration 全 0。 */
export function shotStartBeats(script: ScriptIr): readonly number[] {
  const out: number[] = [];
  let acc = 0;
  for (const flat of flattenScript(script)) {
    out.push(acc);
    if (script.clock.kind === "music") {
      acc += flat.shot.durationBeats ?? script.clock.beatsPerShot;
    }
  }
  return out;
}
/** 生成组索引：groupId → 段 shotId 序（剪辑缝合/失效范围用）。 */
export function segmentGroups(
  script: ScriptIr,
): ReadonlyMap<string, readonly string[]> {
  const groups = new Map<string, string[]>();
  for (const flat of flattenScript(script)) {
    if (flat.shot.segment) {
      const list = groups.get(flat.shot.segment.groupId) ?? [];
      list.push(flat.shot.id);
      groups.set(flat.shot.segment.groupId, list);
    }
  }
  return groups;
}
/** 镜头引用的圣经条目键（失效范围判定输入）。 */
export function shotBibleEntries(flat: FlatShot): readonly BibleEntryKey[] {
  const keys = new Set<BibleEntryKey>(["style"]);
  if (flat.locationId) keys.add(`location:${flat.locationId}`);
  for (const cast of flat.shot.cast) {
    keys.add(`character:${cast.characterId}`);
    if (cast.outfitId) keys.add(`outfit:${cast.characterId}/${cast.outfitId}`);
  }
  for (const beat of flat.shot.beats) {
    if (beat.kind === "dialogue") keys.add(`voice:${beat.speaker}`);
  }
  for (const propId of flat.shot.propIds) keys.add(`prop:${propId}`);
  return [...keys];
}
/**
 * 圣经改版失效范围：引用了指纹变化条目的镜头 id（画面面与音色面分开
 * 报告——改音色只失效配音不失效画面）。
 */
export function bibleInvalidation(
  script: ScriptIr,
  before: SeriesBible,
  after: SeriesBible,
): { readonly changedEntries: readonly BibleEntryKey[]; readonly visualShots: readonly string[]; readonly narrationShots: readonly string[] } {
  const changed = bibleChangedEntries(before, after);
  const changedSet = new Set(changed);
  const visualShots: string[] = [];
  const narrationShots: string[] = [];
  for (const flat of flattenScript(script)) {
    const entries = shotBibleEntries(flat);
    if (entries.some((e) => changedSet.has(e) && !e.startsWith("voice:"))) {
      visualShots.push(flat.shot.id);
    }
    if (entries.some((e) => changedSet.has(e) && e.startsWith("voice:"))) {
      narrationShots.push(flat.shot.id);
    }
  }
  return { changedEntries: changed, visualShots, narrationShots };
}
/**
 * 换选/重抽失效范围：该镜 + 经 tail-head / 姿态匹配边（传递）依赖
 * 它的下游镜。cut/same-scene 不传播——切镜后画面独立，失效不越过
 * 剪辑点；匹配边是姿态链依赖，上镜姿态变下镜接缝即失效。
 */
export function continuityDependents(
  script: ScriptIr,
  shotId: string,
): Result<readonly string[]> {
  const flat = flattenScript(script);
  const start = flat.findIndex((f) => f.shot.id === shotId);
  if (start < 0) return err({ kind: "not-found", message: `镜头不存在: ${shotId}` });
  const out = [shotId];
  for (let i = start + 1; i < flat.length; i++) {
    const edge = (flat[i] as FlatShot).shot.continuity;
    if (edge === "tail-head" || isPoseMatchEdge(edge)) {
      out.push((flat[i] as FlatShot).shot.id);
    } else break;
  }
  return ok(out);
}

// ---- 提示词编译（纯函数，方言可扩展）----
export type PromptDialect = "camera-first" | "subject-first";
export interface CompiledShotPrompt {
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly referenceAssets: readonly AssetHash[];
  readonly dialect: PromptDialect;
  /** 编译期风险标注（景别警告带等）：不硬拒，调用方/QA 须可见。 */
  readonly warnings: readonly string[];
}
const FRAMING_ZH: Readonly<Record<Framing, string>> = {
  "extreme-wide": "大远景", wide: "远景", "medium-wide": "中远景",
  medium: "中景", "medium-close-up": "中近景", "close-up": "特写",
  "extreme-close-up": "大特写",
};
const ANGLE_ZH: Readonly<Record<CameraAngle, string>> = {
  "eye-level": "平视机位", low: "低角度机位", high: "高角度机位",
  overhead: "俯拍机位", dutch: "倾斜机位",
};
const MOVE_ZH: Readonly<Record<CameraMove, string>> = {
  static: "固定镜头", "push-in": "缓慢推近", "pull-out": "缓慢拉远",
  pan: "横摇", tilt: "纵摇", track: "跟随移动", crane: "升降镜头",
  orbit: "环绕镜头", handheld: "手持镜头",
};
const CAMERA_SPEED_ZH = { slow: "慢速", normal: "匀速", fast: "快速" } as const;
const DIRECTION_ZH = { left: "向左", right: "向右", up: "向上", down: "向下" } as const;

const applyTemplate = (template: string, prompt: string): string =>
  template === ""
    ? prompt
    : template.includes("{prompt}")
      ? template.replaceAll("{prompt}", prompt)
      : `${template} ${prompt}`.trim();

/**
 * 镜头规格 → 通道提示词。圣经角色/换装/场景/道具/风格模板合成；
 * camera-first 方言机位运镜前置（Veo 类口径），subject-first 主体
 * 动作前置（Kling 类口径）——同一 ShotSpec 两方言，运镜不重写。
 * 非 generation 画面镜头拒绝编译（代码/文件镜头无提示词）。
 */
export function compileShotPrompt(
  flat: FlatShot,
  bible: SeriesBible,
  dialect: PromptDialect,
): Result<CompiledShotPrompt> {
  const { shot } = flat;
  if (shot.visual.kind !== "generation") {
    return err({ kind: "validation", message: `镜头 ${shot.id} 画面 kind=${shot.visual.kind}，无生成提示词可编译` });
  }
  const byCharacter = new Map(bible.characters.map((c) => [c.id, c]));
  let subject = shot.visual.prompt;
  const negatives: string[] = [];
  const refs: AssetHash[] = [];
  for (const cast of shot.cast) {
    const character = byCharacter.get(cast.characterId);
    if (!character) {
      return err({ kind: "not-found", message: `角色不存在: ${cast.characterId}（镜头 ${shot.id} 出镜）` });
    }
    subject = applyTemplate(character.promptTemplate, subject);
    if (cast.outfitId) {
      const outfit = character.outfits.find((o) => o.id === cast.outfitId);
      if (!outfit) {
        return err({ kind: "not-found", message: `换装不存在: ${cast.characterId}/${cast.outfitId}（镜头 ${shot.id}）` });
      }
      subject = applyTemplate(outfit.promptTemplate, subject);
      refs.push(...referenceSetHashes(outfit.referenceSet));
    }
    if (cast.blocking) subject = `${subject}，${character.name}${cast.blocking}`;
    if (character.negativePrompt) negatives.push(character.negativePrompt);
    refs.push(...referenceSetHashes(character.referenceSet));
  }
  if (flat.locationId) {
    const location = bible.locations.find((l) => l.id === flat.locationId);
    if (!location) {
      return err({ kind: "not-found", message: `场景不存在: ${flat.locationId}（镜头 ${shot.id}）` });
    }
    subject = applyTemplate(location.promptTemplate, subject);
    if (location.negativePrompt) negatives.push(location.negativePrompt);
    refs.push(...referenceSetHashes(location.referenceSet));
  }
  for (const propId of shot.propIds) {
    const prop = bible.props.find((p) => p.id === propId);
    if (!prop) return err({ kind: "not-found", message: `道具不存在: ${propId}（镜头 ${shot.id}）` });
    subject = applyTemplate(prop.promptTemplate, subject);
    refs.push(...referenceSetHashes(prop.referenceSet));
  }
  if (shot.action) subject = `${subject}。${shot.action}`;
  // 姿态锚点对进提示词（ADR-020）：首帧=入姿态、尾帧=出姿态，
  // 关键帧按首帧锚点生成、相邻镜同姿态不同场景成对。
  if (shot.entryPose) {
    subject = `${subject}。首帧姿态（与上一镜尾帧同姿态、场景已切换）：${shot.entryPose.description}`;
  }
  if (shot.exitPose) {
    subject = `${subject}。尾帧姿态（下一镜以同姿态接续）：${shot.exitPose.description}`;
  }
  if (shot.cutBeat) {
    subject = `${subject}。入点切在第 ${shot.cutBeat.beat} 拍节拍顶点、动作最快瞬间`;
  }
  if (shot.danceMove) {
    subject = `${subject}。接缝舞步「${shot.danceMove.name}」跨切点连续完成：${shot.danceMove.description}，场景在舞步动作中瞬间切换、无额外转场特效、动作不断`;
  }
  const cues = shotActionCues(shot);
  const warnings: string[] = [];
  if (shot.quality) {
    subject = `${subject}。${qualityPromptText(shot.quality, cues)}`;
    negatives.push(...qualityNegativeTerms(shot.quality));
    const heightWarning = subjectHeightWarning(shot.quality);
    if (heightWarning) warnings.push(heightWarning);
  }
  // 动态项 anchor-pose-keyframe 编译注入（ADR-029）：首锚开头
  // 姿势/动势、尾锚 hold 落点（非摆幅顶点）。
  if (shot.visual.keyframe && cues.length > 0) {
    subject = `${subject}。首尾双锚关键帧语义（ADR-029）：首锚=开头姿势带起势动势，尾锚=hold 落点姿态（动作收住、裙摆沉降回落），尾锚不是摆幅顶点/动作最高点`;
    negatives.push("静态摆拍", "standing still", "posing", "裙摆摆幅顶点夸张帧");
  }
  if (cues.length >= MAX_ACTION_CUES_PER_GENERATION_UNIT) {
    warnings.push(
      `镜头 ${shot.id} action cue ${cues.length} 个已达单生成单元上限 ${MAX_ACTION_CUES_PER_GENERATION_UNIT}（ADR-029）：再加动作须拆生成组段`,
    );
  }
  subject = applyTemplate(bible.style.prompt, subject);
  if (bible.style.negativePrompt) negatives.push(bible.style.negativePrompt);
  refs.push(...referenceSetHashes(bible.style.referenceSet));

  const cameraText = [
    FRAMING_ZH[shot.framing],
    ANGLE_ZH[shot.angle],
    shot.camera.move === "static"
      ? MOVE_ZH.static
      : `${CAMERA_SPEED_ZH[shot.camera.speed]}${MOVE_ZH[shot.camera.move]}` +
        (shot.camera.direction ? DIRECTION_ZH[shot.camera.direction] : "") +
        `（幅度 ${shot.camera.amplitudePermille}‰）`,
  ].join("，");
  const prompt = dialect === "camera-first"
    ? `${cameraText}。${subject}`
    : `${subject}。${cameraText}`;
  return ok({
    prompt,
    negativePrompt: [...new Set(negatives)].join("，"),
    referenceAssets: [...new Set(refs)],
    dialect,
    warnings,
  });
}

// ---- 跨边界解析 ----
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });
const reqStr = (r: Record<string, unknown>, key: string, where: string): Result<string> =>
  typeof r[key] === "string" && r[key] !== ""
    ? ok(r[key] as string)
    : bad(`${where}.${key} 必须是非空字符串`);
const optStr = (r: Record<string, unknown>, key: string, where: string): Result<string | undefined> =>
  r[key] === undefined
    ? ok(undefined)
    : typeof r[key] === "string" && r[key] !== ""
      ? ok(r[key] as string)
      : bad(`${where}.${key} 必须是非空字符串`);
const oneOf = <T extends string>(
  value: unknown, allowed: readonly T[], where: string,
): Result<T> =>
  typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? ok(value as T)
    : bad(`${where} 必须是 ${allowed.join("|")}，得到 ${String(value)}`);

const FRAMINGS: readonly Framing[] = [
  "extreme-wide", "wide", "medium-wide", "medium", "medium-close-up",
  "close-up", "extreme-close-up",
];
const ANGLES: readonly CameraAngle[] = ["eye-level", "low", "high", "overhead", "dutch"];
const MOVES: readonly CameraMove[] = [
  "static", "push-in", "pull-out", "pan", "tilt", "track", "crane", "orbit", "handheld",
];

function parseCamera(raw: unknown, where: string): Result<CameraSpec> {
  if (raw === undefined) return ok({ move: "static", speed: "normal", amplitudePermille: 0 });
  if (!isRecord(raw)) return bad(`${where}.camera 必须是对象`);
  const move = oneOf(raw["move"], MOVES, `${where}.camera.move`);
  if (!move.ok) return move;
  const speed = raw["speed"] === undefined
    ? ok("normal" as const)
    : oneOf(raw["speed"], ["slow", "normal", "fast"] as const, `${where}.camera.speed`);
  if (!speed.ok) return speed;
  const amplitude = raw["amplitudePermille"] === undefined ? 500 : raw["amplitudePermille"];
  if (typeof amplitude !== "number" || !Number.isInteger(amplitude) || amplitude < 0 || amplitude > 1000) {
    return bad(`${where}.camera.amplitudePermille 必须是 0..1000 整数`);
  }
  if (move.value === "static" && amplitude !== 0) {
    return bad(`${where}.camera 固定镜头幅度必须为 0（非法组合）`);
  }
  if (move.value !== "static" && amplitude === 0) {
    return bad(`${where}.camera 运镜 ${move.value} 幅度不得为 0（静止请用 static）`);
  }
  const direction = raw["direction"] === undefined
    ? ok(undefined)
    : oneOf(raw["direction"], ["left", "right", "up", "down"] as const, `${where}.camera.direction`);
  if (!direction.ok) return direction;
  return ok({
    move: move.value, speed: speed.value, amplitudePermille: amplitude,
    ...(direction.value !== undefined ? { direction: direction.value } : {}),
  });
}

function parseAnchor(raw: unknown, where: string): Result<ShotAnchor> {
  if (!isRecord(raw)) return bad(`${where} 必须是对象`);
  const role = oneOf(raw["role"], ["first", "middle", "last"] as const, `${where}.role`);
  if (!role.ok) return role;
  if (!isRecord(raw["source"])) return bad(`${where}.source 必须是对象`);
  const s = raw["source"];
  switch (s["kind"]) {
    case "asset": {
      const hash = parseAssetHash(s["assetHash"]);
      return hash.ok
        ? ok({ role: role.value, source: { kind: "asset", assetHash: hash.value } })
        : bad(`${where}.source.assetHash 非法`);
    }
    case "previous-tail":
      if (role.value !== "first") return bad(`${where} previous-tail 锚点只能是首帧（role=first）`);
      return ok({ role: role.value, source: { kind: "previous-tail" } });
    case "source-video": {
      const hash = parseAssetHash(s["assetHash"]);
      if (!hash.ok) return bad(`${where}.source.assetHash 非法`);
      if (typeof s["atTicks"] !== "number" || !Number.isInteger(s["atTicks"]) || s["atTicks"] < 0) {
        return bad(`${where}.source.atTicks 必须是非负整数 tick`);
      }
      return ok({ role: role.value, source: { kind: "source-video", assetHash: hash.value, atTicks: s["atTicks"] } });
    }
    case "prior-episode-tail": {
      const hash = parseAssetHash(s["assetHash"]);
      if (!hash.ok) return bad(`${where}.source.assetHash 非法`);
      if (role.value !== "first") return bad(`${where} prior-episode-tail 锚点只能是首帧`);
      return ok({ role: role.value, source: { kind: "prior-episode-tail", assetHash: hash.value } });
    }
    default:
      return bad(`${where}.source.kind 必须是 asset|previous-tail|source-video|prior-episode-tail`);
  }
}

function parsePoseAnchor(raw: unknown, where: string): Result<PoseAnchor> {
  if (!isRecord(raw)) return bad(`${where} 必须是对象`);
  const poseId = reqStr(raw, "poseId", where);
  if (!poseId.ok) return poseId;
  if (!isIdString(poseId.value)) return bad(`${where}.poseId 不合法（ID 规则）`);
  const description = reqStr(raw, "description", where);
  if (!description.ok) return description;
  const screenPosition = oneOf(raw["screenPosition"], ["center", "left", "right"] as const, `${where}.screenPosition`);
  if (!screenPosition.ok) return screenPosition;
  const motionDirection = raw["motionDirection"] === undefined
    ? ok(undefined)
    : oneOf(raw["motionDirection"], ["left", "right", "up", "down", "toward-camera", "spin"] as const, `${where}.motionDirection`);
  if (!motionDirection.ok) return motionDirection;
  return ok({
    poseId: poseId.value, description: description.value,
    screenPosition: screenPosition.value,
    ...(motionDirection.value !== undefined ? { motionDirection: motionDirection.value } : {}),
  });
}

function parseShotVisual(raw: unknown, where: string): Result<ShotVisual> {
  if (raw === undefined) return ok({ kind: "code" });
  if (!isRecord(raw)) return bad(`${where}.visual 必须是对象`);
  switch (raw["kind"]) {
    case "code":
      return ok({ kind: "code" });
    case "generation": {
      const prompt = reqStr(raw, "prompt", `${where}.visual`);
      if (!prompt.ok) return prompt;
      const mediaKind = oneOf(raw["mediaKind"], ["image", "video"] as const, `${where}.visual.mediaKind`);
      if (!mediaKind.ok) return mediaKind;
      if (typeof raw["keyframe"] !== "boolean") {
        return bad(`${where}.visual.keyframe 必须是布尔（关键帧先批开关）`);
      }
      return ok({ kind: "generation", prompt: prompt.value, mediaKind: mediaKind.value, keyframe: raw["keyframe"] });
    }
    case "file": {
      const file = reqStr(raw, "file", `${where}.visual`);
      const source = reqStr(raw, "source", `${where}.visual`);
      const license = reqStr(raw, "license", `${where}.visual`);
      if (!file.ok || !source.ok || !license.ok) {
        return bad(`${where}.visual 必须含 file/source/license（出处即数据，铁律 9）`);
      }
      const mediaKind = oneOf(raw["mediaKind"], ["image", "video"] as const, `${where}.visual.mediaKind`);
      if (!mediaKind.ok) return mediaKind;
      if (raw["rights"] !== undefined && !isAssetRights(raw["rights"])) {
        return bad(`${where}.visual.rights 不合法`);
      }
      const generator = optStr(raw, "generator", `${where}.visual`);
      if (!generator.ok) return generator;
      const prompt = optStr(raw, "prompt", `${where}.visual`);
      if (!prompt.ok) return prompt;
      return ok({
        kind: "file", file: file.value, mediaKind: mediaKind.value,
        source: source.value, license: license.value,
        ...(raw["rights"] !== undefined ? { rights: raw["rights"] as AssetRights } : {}),
        ...(generator.value !== undefined ? { generator: generator.value } : {}),
        ...(prompt.value !== undefined ? { prompt: prompt.value } : {}),
      });
    }
    default:
      return bad(`${where}.visual.kind 必须是 generation|file|code`);
  }
}

/**
 * IR 跨边界解析 + 圣经引用校验（bible 给定时）：未定义角色/场景/道具/
 * 换装、重复 id、空结构、锚点边非法、跨场景首尾帧 morph 误用，
 * 全部解析期拒绝并指出位置。bible 缺省时只验结构与锚点边。
 */
export function parseScriptIr(raw: unknown, bible?: SeriesBible): Result<ScriptIr> {
  if (!isRecord(raw)) return bad("script 必须是对象");
  const clock = parseMasterClock(raw["clock"]);
  if (!clock.ok) return clock;
  let takesPerShot = DEFAULT_TAKES_PER_SHOT;
  if (raw["takesPerShot"] !== undefined) {
    const v = raw["takesPerShot"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 10) {
      return bad("script.takesPerShot 必须是 1..10 整数（每镜 visual 候选数，默认 3）");
    }
    takesPerShot = v;
  }
  let verificationShotId: string | undefined;
  if (raw["verificationShotId"] !== undefined) {
    if (typeof raw["verificationShotId"] !== "string" || raw["verificationShotId"] === "") {
      return bad("script.verificationShotId 必须是非空字符串（验证镜 shotId）");
    }
    verificationShotId = raw["verificationShotId"];
  } else if (clock.value.kind === "music") {
    return bad(
      "script.verificationShotId music/舞蹈脚本必填（docs/11.3）：指定动作最具代表性的一镜先验证，QA 动态项全过才整批",
    );
  }
  if (!Array.isArray(raw["episodes"]) || raw["episodes"].length === 0) {
    return bad("script.episodes 必须是非空数组（集/幕/场/镜/节拍）");
  }
  const characterIds = new Set(bible?.characters.map((c) => c.id) ?? []);
  const locationIds = new Set(bible?.locations.map((l) => l.id) ?? []);
  const propIds = new Set(bible?.props.map((p) => p.id) ?? []);
  const outfitsOf = new Map(
    (bible?.characters ?? []).map((c) => [c.id, new Set(c.outfits.map((o) => o.id))]),
  );
  const episodes: ScriptEpisode[] = [];
  const seenEpisode = new Set<string>();
  const seenShot = new Set<string>();
  // 锚点边跨镜校验需要全局序：先收集后统一验。
  const flat: { shot: ShotSpec; locationId?: string; where: string }[] = [];

  for (const [ei, epRaw] of raw["episodes"].entries()) {
    const epWhere = `episodes[${ei}]`;
    if (!isRecord(epRaw)) return bad(`${epWhere} 必须是对象`);
    const epId = reqStr(epRaw, "id", epWhere);
    if (!epId.ok) return epId;
    if (!isIdString(epId.value)) return bad(`${epWhere}.id 不合法（ID 规则）`);
    if (seenEpisode.has(epId.value)) return bad(`集 id 重复: ${epId.value}`);
    seenEpisode.add(epId.value);
    const epTitle = reqStr(epRaw, "title", epWhere);
    if (!epTitle.ok) return epTitle;
    if (!Array.isArray(epRaw["acts"]) || epRaw["acts"].length === 0) {
      return bad(`${epWhere}.acts 必须是非空数组`);
    }
    const acts: ScriptAct[] = [];
    const seenAct = new Set<string>();
    for (const [ai, actRaw] of epRaw["acts"].entries()) {
      const actWhere = `${epWhere}.acts[${ai}]`;
      if (!isRecord(actRaw)) return bad(`${actWhere} 必须是对象`);
      const actId = reqStr(actRaw, "id", actWhere);
      if (!actId.ok) return actId;
      if (!isIdString(actId.value)) return bad(`${actWhere}.id 不合法（ID 规则）`);
      if (seenAct.has(actId.value)) return bad(`幕 id 重复（集 ${epId.value}）: ${actId.value}`);
      seenAct.add(actId.value);
      const actTitle = reqStr(actRaw, "title", actWhere);
      if (!actTitle.ok) return actTitle;
      if (!Array.isArray(actRaw["scenes"]) || actRaw["scenes"].length === 0) {
        return bad(`${actWhere}.scenes 必须是非空数组（场是连续性单位）`);
      }
      const scenes: ScriptScene[] = [];
      const seenScene = new Set<string>();
      for (const [ci, sceneRaw] of actRaw["scenes"].entries()) {
        const sceneWhere = `${actWhere}.scenes[${ci}]`;
        if (!isRecord(sceneRaw)) return bad(`${sceneWhere} 必须是对象`);
        const sceneId = reqStr(sceneRaw, "id", sceneWhere);
        if (!sceneId.ok) return sceneId;
        if (!isIdString(sceneId.value)) return bad(`${sceneWhere}.id 不合法（ID 规则）`);
        if (seenScene.has(sceneId.value)) return bad(`场 id 重复（${epId.value}/${actId.value}）: ${sceneId.value}`);
        seenScene.add(sceneId.value);
        const sceneTitle = reqStr(sceneRaw, "title", sceneWhere);
        if (!sceneTitle.ok) return sceneTitle;
        const locationId = optStr(sceneRaw, "locationId", sceneWhere);
        if (!locationId.ok) return locationId;
        if (bible && locationId.value !== undefined && !locationIds.has(locationId.value)) {
          return bad(`${sceneWhere} 引用未定义圣经场景: ${locationId.value}`);
        }
        if (!Array.isArray(sceneRaw["shots"]) || sceneRaw["shots"].length === 0) {
          return bad(`${sceneWhere}.shots 必须是非空数组`);
        }
        const shots: ShotSpec[] = [];
        for (const [si, shotRaw] of sceneRaw["shots"].entries()) {
          const where = `${sceneWhere}.shots[${si}]`;
          if (!isRecord(shotRaw)) return bad(`${where} 必须是对象`);
          const shotId = reqStr(shotRaw, "id", where);
          if (!shotId.ok) return shotId;
          if (!isIdString(shotId.value)) return bad(`${where}.id 不合法（ID 规则）`);
          if (seenShot.has(shotId.value)) return bad(`镜头 id 全剧重复: ${shotId.value}`);
          seenShot.add(shotId.value);
          const title = optStr(shotRaw, "title", where);
          if (!title.ok) return title;
          const framing = shotRaw["framing"] === undefined
            ? ok("medium" as Framing)
            : oneOf(shotRaw["framing"], FRAMINGS, `${where}.framing`);
          if (!framing.ok) return framing;
          const angle = shotRaw["angle"] === undefined
            ? ok("eye-level" as CameraAngle)
            : oneOf(shotRaw["angle"], ANGLES, `${where}.angle`);
          if (!angle.ok) return angle;
          const camera = parseCamera(shotRaw["camera"], where);
          if (!camera.ok) return camera;
          const action = shotRaw["action"] === undefined || shotRaw["action"] === ""
            ? ok("")
            : typeof shotRaw["action"] === "string"
              ? ok(shotRaw["action"])
              : bad(`${where}.action 必须是字符串`);
          if (!action.ok) return action;
          let targetDurationTicks: number | undefined;
          if (shotRaw["targetDurationTicks"] !== undefined) {
            const v = shotRaw["targetDurationTicks"];
            if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
              return bad(`${where}.targetDurationTicks 必须是正整数 tick`);
            }
            targetDurationTicks = v;
          }
          let durationBeats: number | undefined;
          if (shotRaw["durationBeats"] !== undefined) {
            const v = shotRaw["durationBeats"];
            if (clock.value.kind !== "music") {
              return bad(`${where}.durationBeats 只许 clock.kind=music（拍数是音乐网格概念）`);
            }
            if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > clock.value.beatsPerShot) {
              return bad(`${where}.durationBeats 必须是 1..${clock.value.beatsPerShot} 整数（单生成单元不超整镜拍数，超长拆生成组段 ADR-029）`);
            }
            durationBeats = v;
          }
          let segment: GenerationSegment | undefined;
          if (shotRaw["segment"] !== undefined) {
            const seg = shotRaw["segment"];
            if (!isRecord(seg)) return bad(`${where}.segment 必须是对象 {groupId,index}（生成组段 ADR-029）`);
            const groupId = reqStr(seg, "groupId", `${where}.segment`);
            if (!groupId.ok) return groupId;
            if (!isIdString(groupId.value)) return bad(`${where}.segment.groupId 不合法（ID 规则）`);
            if (typeof seg["index"] !== "number" || !Number.isInteger(seg["index"]) || seg["index"] < 0) {
              return bad(`${where}.segment.index 必须是非负整数（组内自 0 升序）`);
            }
            segment = { groupId: groupId.value, index: seg["index"] };
          }
          let rescue: TimeRemap | undefined;
          if (shotRaw["rescue"] !== undefined) {
            const parsedRescue = parseTimeRemap(shotRaw["rescue"], `${where}.rescue`);
            if (!parsedRescue.ok) return parsedRescue;
            rescue = parsedRescue.value;
          }
          const cast: CastEntry[] = [];
          if (shotRaw["cast"] !== undefined) {
            if (!Array.isArray(shotRaw["cast"])) return bad(`${where}.cast 必须是数组`);
            for (const [ki, castRaw] of shotRaw["cast"].entries()) {
              const kWhere = `${where}.cast[${ki}]`;
              if (!isRecord(castRaw)) return bad(`${kWhere} 必须是对象`);
              const characterId = reqStr(castRaw, "characterId", kWhere);
              if (!characterId.ok) return characterId;
              if (bible && !characterIds.has(characterId.value)) {
                return bad(`${kWhere} 引用未定义角色: ${characterId.value}`);
              }
              const outfitId = optStr(castRaw, "outfitId", kWhere);
              if (!outfitId.ok) return outfitId;
              if (bible && outfitId.value !== undefined &&
                  !(outfitsOf.get(characterId.value)?.has(outfitId.value) ?? false)) {
                return bad(`${kWhere} 引用未定义换装: ${characterId.value}/${outfitId.value}`);
              }
              const blocking = optStr(castRaw, "blocking", kWhere);
              if (!blocking.ok) return blocking;
              cast.push({
                characterId: characterId.value,
                ...(outfitId.value !== undefined ? { outfitId: outfitId.value } : {}),
                ...(blocking.value !== undefined ? { blocking: blocking.value } : {}),
              });
            }
          }
          const shotPropIds: string[] = [];
          if (shotRaw["propIds"] !== undefined) {
            if (!Array.isArray(shotRaw["propIds"]) ||
                !shotRaw["propIds"].every((p) => typeof p === "string" && p !== "")) {
              return bad(`${where}.propIds 必须是字符串数组`);
            }
            for (const propId of shotRaw["propIds"] as string[]) {
              if (bible && !propIds.has(propId)) {
                return bad(`${where} 引用未定义道具: ${propId}`);
              }
              shotPropIds.push(propId);
            }
          }
          const visual = parseShotVisual(shotRaw["visual"], where);
          if (!visual.ok) return visual;
          if (segment !== undefined && visual.value.kind !== "generation") {
            return bad(`${where}.segment 只许 generation 镜（生成组是生成单元拆分，非生成镜无此概念）`);
          }
          let quality: ShotQuality | undefined;
          if (visual.value.kind === "generation") {
            if (shotRaw["quality"] === undefined) {
              return bad(`${where}.quality 生成镜必填（质感检查表 docs/10.8：动作词表/基调/构图/光线/负面词）`);
            }
            const parsedQuality = parseShotQuality(shotRaw["quality"], where);
            if (!parsedQuality.ok) return parsedQuality;
            quality = parsedQuality.value;
            if (quality.bodyFraming === "full-body" &&
                (framing.value === "close-up" || framing.value === "extreme-close-up" || framing.value === "medium-close-up")) {
              return bad(`${where} bodyFraming=full-body 与 framing=${framing.value} 矛盾（全身头脚完整需 wide/medium-wide/medium）`);
            }
          } else if (shotRaw["quality"] !== undefined) {
            return bad(`${where}.quality 只许生成镜声明（当前 visual=${visual.value.kind}，无生成提示词可约束）`);
          }
          const anchors: ShotAnchor[] = [];
          if (shotRaw["anchors"] !== undefined) {
            if (!Array.isArray(shotRaw["anchors"])) return bad(`${where}.anchors 必须是数组`);
            for (const [ni, anchorRaw] of shotRaw["anchors"].entries()) {
              const anchor = parseAnchor(anchorRaw, `${where}.anchors[${ni}]`);
              if (!anchor.ok) return anchor;
              anchors.push(anchor.value);
            }
            const roles = anchors.map((a) => a.role);
            if (new Set(roles).size !== roles.length) {
              return bad(`${where}.anchors 同 role 重复（首/中间/尾各至多一锚）`);
            }
          }
          const continuity = shotRaw["continuity"] === undefined
            ? ok(undefined)
            : oneOf(shotRaw["continuity"], ["tail-head", "same-scene", "cut", "jump-cut", "match-action", "occlusion-wipe", "segment-seam"] as const, `${where}.continuity`);
          if (!continuity.ok) return continuity;
          const entryPose = shotRaw["entryPose"] === undefined
            ? ok(undefined) : parsePoseAnchor(shotRaw["entryPose"], `${where}.entryPose`);
          if (!entryPose.ok) return entryPose;
          const exitPose = shotRaw["exitPose"] === undefined
            ? ok(undefined) : parsePoseAnchor(shotRaw["exitPose"], `${where}.exitPose`);
          if (!exitPose.ok) return exitPose;
          const entryFrame = shotRaw["entryFrame"] === undefined
            ? ok(undefined) : parseContinuityFrame(shotRaw["entryFrame"], `${where}.entryFrame`);
          if (!entryFrame.ok) return entryFrame;
          const exitFrame = shotRaw["exitFrame"] === undefined
            ? ok(undefined) : parseContinuityFrame(shotRaw["exitFrame"], `${where}.exitFrame`);
          if (!exitFrame.ok) return exitFrame;
          let cutBeat: CutBeat | undefined;
          if (shotRaw["cutBeat"] !== undefined) {
            const cb = shotRaw["cutBeat"];
            if (!isRecord(cb) || cb["kind"] !== "beat-peak" ||
                typeof cb["beat"] !== "number" || !Number.isInteger(cb["beat"]) || cb["beat"] < 1) {
              return bad(`${where}.cutBeat 必须是 {kind:"beat-peak", beat:正整数}（切点绑节拍顶点）`);
            }
            cutBeat = { kind: "beat-peak", beat: cb["beat"] };
          }
          let danceMove: DanceMove | undefined;
          if (shotRaw["danceMove"] !== undefined) {
            const dm = shotRaw["danceMove"];
            if (!isRecord(dm)) return bad(`${where}.danceMove 必须是对象`);
            const dmName = reqStr(dm, "name", `${where}.danceMove`);
            if (!dmName.ok) return dmName;
            const dmDesc = reqStr(dm, "description", `${where}.danceMove`);
            if (!dmDesc.ok) return dmDesc;
            danceMove = { name: dmName.value, description: dmDesc.value };
          }
          if (!Array.isArray(shotRaw["beats"]) || shotRaw["beats"].length === 0) {
            return bad(`${where}.beats 必须是非空数组（对白/旁白/动作节拍）`);
          }
          const beats: Beat[] = [];
          for (const [bi, beatRaw] of shotRaw["beats"].entries()) {
            const bWhere = `${where}.beats[${bi}]`;
            if (!isRecord(beatRaw)) return bad(`${bWhere} 必须是对象`);
            const subtitle = optStr(beatRaw, "subtitle", bWhere);
            if (!subtitle.ok) return subtitle;
            switch (beatRaw["kind"]) {
              case "dialogue": {
                const speaker = reqStr(beatRaw, "speaker", bWhere);
                if (!speaker.ok) return speaker;
                const text = reqStr(beatRaw, "text", bWhere);
                if (!text.ok) return text;
                if (bible && !characterIds.has(speaker.value)) {
                  return bad(`${bWhere} 未定义角色说台词: ${speaker.value}（先在圣经声明）`);
                }
                beats.push({
                  kind: "dialogue", speaker: speaker.value, text: text.value,
                  ...(subtitle.value !== undefined ? { subtitle: subtitle.value } : {}),
                });
                break;
              }
              case "narration": {
                const text = reqStr(beatRaw, "text", bWhere);
                if (!text.ok) return text;
                beats.push({
                  kind: "narration", text: text.value,
                  ...(subtitle.value !== undefined ? { subtitle: subtitle.value } : {}),
                });
                break;
              }
              case "action": {
                if (beatRaw["text"] !== undefined) {
                  return bad(`${bWhere} action 自由文本已删除（零兼容，ADR-023）：改声明 cue{atBeat,beats,name,accent,body,direction,description} 动作节拍点`);
                }
                const cue = parseActionCue(beatRaw["cue"], bWhere);
                if (!cue.ok) return cue;
                beats.push({
                  kind: "action", cue: cue.value,
                  ...(subtitle.value !== undefined ? { subtitle: subtitle.value } : {}),
                });
                break;
              }
              default:
                return bad(`${bWhere}.kind 必须是 dialogue|narration|action`);
            }
          }
          // 动作节拍表序列校验（docs/11.1）：升序不重叠恒成立；music
          // 时钟不超 beatsPerShot；舞蹈镜（music+generation）至少
          // 2 cue、至少 1 accent、body 并集含 feet 之外至少一项——
          // 「一镜一动作、上身冻结」解析期拒绝。narration 放宽为
          // 升序不重叠（atBeat 顺序位，不假装节拍网格）。
          const cues = beats.flatMap((beat) => (beat.kind === "action" ? [beat.cue] : []));
          for (const [ci, cue] of cues.entries()) {
            const prevCue = cues[ci - 1];
            if (prevCue && cue.atBeat <= prevCue.atBeat) {
              return bad(`${where} action cues atBeat 必须升序（第 ${ci + 1} 个 cue atBeat=${cue.atBeat} ≤ 前一 ${prevCue.atBeat}）`);
            }
            if (prevCue && cue.atBeat < prevCue.atBeat + prevCue.beats) {
              return bad(`${where} action cues 不得重叠（「${prevCue.name}」占拍 ${prevCue.atBeat}–${prevCue.atBeat + prevCue.beats - 1}，「${cue.name}」atBeat=${cue.atBeat}）`);
            }
            const unitBeats = clock.value.kind === "music"
              ? (durationBeats ?? clock.value.beatsPerShot) : 0;
            if (clock.value.kind === "music" && cue.atBeat + cue.beats > unitBeats) {
              return bad(`${where} action cue「${cue.name}」atBeat+beats=${cue.atBeat + cue.beats} 超本生成单元拍数 ${unitBeats}（durationBeats/beatsPerShot）`);
            }
          }
          if (visual.value.kind === "generation" && cues.length > MAX_ACTION_CUES_PER_GENERATION_UNIT) {
            return bad(`${where} action cue ${cues.length} 个超单生成单元上限 ${MAX_ACTION_CUES_PER_GENERATION_UNIT}（ADR-029：一个生成单元只承载一个动作乐句）：拆成生成组连续段（segment{groupId,index}，同场景同构图、段间锚帧链），不要塞进一段生成`);
          }
          if (visual.value.kind === "generation" &&
              cues.filter((cue) => cue.accent === "accent").length > MAX_ACCENT_CUES_PER_GENERATION_UNIT) {
            return bad(`${where} accent cue 超单生成单元上限 ${MAX_ACCENT_CUES_PER_GENERATION_UNIT}（ADR-029 复杂度超限）：拆成生成组连续段，每段一个乐句`);
          }
          if (clock.value.kind === "music" && visual.value.kind === "generation") {
            if (cues.length < 2) {
              return bad(`${where} 舞蹈镜（clock=music 且 visual=generation）至少 2 个 action cue（当前 ${cues.length}）：一镜一动作摊满全拍只会匀速慢动作`);
            }
            if (!cues.some((cue) => cue.accent === "accent")) {
              return bad(`${where} 舞蹈镜至少 1 个 accent 重音 cue（落拍定点，舞蹈的「点」不可缺）`);
            }
            const bodyUnion = new Set(cues.flatMap((cue) => cue.body));
            if (![...bodyUnion].some((part) => part !== "feet")) {
              return bad(`${where} 舞蹈镜 cues body 并集须含 feet 之外至少一项（skirt/arms/shoulders/head/gaze）：上身冻结解析期拒绝`);
            }
          }
          const shot: ShotSpec = {
            id: shotId.value,
            ...(title.value !== undefined ? { title: title.value } : {}),
            framing: framing.value, angle: angle.value, camera: camera.value,
            action: action.value,
            ...(targetDurationTicks !== undefined ? { targetDurationTicks } : {}),
            ...(durationBeats !== undefined ? { durationBeats } : {}),
            ...(segment !== undefined ? { segment } : {}),
            ...(rescue !== undefined ? { rescue } : {}),
            cast, propIds: shotPropIds, visual: visual.value, anchors,
            ...(quality !== undefined ? { quality } : {}),
            ...(continuity.value !== undefined ? { continuity: continuity.value } : {}),
            ...(entryPose.value !== undefined ? { entryPose: entryPose.value } : {}),
            ...(exitPose.value !== undefined ? { exitPose: exitPose.value } : {}),
            ...(entryFrame.value !== undefined ? { entryFrame: entryFrame.value } : {}),
            ...(exitFrame.value !== undefined ? { exitFrame: exitFrame.value } : {}),
            ...(cutBeat !== undefined ? { cutBeat } : {}),
            ...(danceMove !== undefined ? { danceMove } : {}),
            beats,
          };
          shots.push(shot);
          flat.push({
            shot, where,
            ...(locationId.value !== undefined ? { locationId: locationId.value } : {}),
          });
        }
        scenes.push({
          id: sceneId.value, title: sceneTitle.value,
          ...(locationId.value !== undefined ? { locationId: locationId.value } : {}),
          shots,
        });
      }
      acts.push({ id: actId.value, title: actTitle.value, scenes });
    }
    episodes.push({ id: epId.value, title: epTitle.value, acts });
  }

  // 锚点图跨镜校验：连续性边与锚点来源必须自洽，morph 误用拒绝。
  let startBeatAcc = 0;
  const seenGroups = new Set<string>();
  for (const [index, entry] of flat.entries()) {
    const { shot, where } = entry;
    const startBeat = startBeatAcc;
    if (clock.value.kind === "music") {
      startBeatAcc += shot.durationBeats ?? clock.value.beatsPerShot;
    }
    // beat map 对齐（ADR-027）：有 beatMap 时 accent/hold/乐句
    // 边界按音乐结构校验；无 beatMap 回退均匀网格（标注在
    // script_validate/订单层，不在此假装对齐）。
    if (clock.value.kind === "music" && clock.value.beatMap) {
      const aligned = validateCuesAgainstBeatMap(
        clock.value.beatMap, startBeat,
        shotActionCues(shot), where,
      );
      if (!aligned.ok) return aligned;
    }
    const prev = flat[index - 1];
    if (index === 0 && shot.continuity !== undefined) {
      return bad(`${where} 全剧首镜不得声明 continuity（无上一镜；续集用 prior-episode-tail 锚点）`);
    }
    if (index > 0 && shot.continuity === undefined) {
      return bad(`${where} 必须声明 continuity（tail-head|same-scene|cut|jump-cut|match-action|occlusion-wipe|segment-seam，与上一镜关系显式）`);
    }
    const hasPreviousTail = shot.anchors.some((a) => a.source.kind === "previous-tail");
    if (hasPreviousTail && shot.continuity !== "tail-head") {
      return bad(`${where} previous-tail 锚点必须配 continuity=tail-head`);
    }
    if (shot.continuity === "tail-head" && !hasPreviousTail) {
      return bad(`${where} continuity=tail-head 必须有 previous-tail 首帧锚点`);
    }
    if (shot.anchors.some((a) => a.source.kind === "prior-episode-tail") && index !== 0) {
      return bad(`${where} prior-episode-tail 只许全剧首镜（续集入口唯一）`);
    }
    // 生成组缝合（ADR-029）：同组连续、index 自 0 升序、同场景
    // 同构图（location/framing/camera/subjectHeight 一致）、段间
    // continuity=segment-seam + 锚帧链（下方姿态对校验承载）。
    if (shot.segment) {
      const seg = shot.segment;
      if (seg.index === 0) {
        if (seenGroups.has(seg.groupId)) {
          return bad(`${where} 生成组 ${seg.groupId} 段不连续（组被其它镜插入后又出现 index=0，ADR-029）`);
        }
        seenGroups.add(seg.groupId);
        if (shot.continuity === "segment-seam") {
          return bad(`${where} 生成组首段（index=0）不得 continuity=segment-seam（无组内上一段）`);
        }
      } else {
        if (!prev?.shot.segment || prev.shot.segment.groupId !== seg.groupId ||
            prev.shot.segment.index !== seg.index - 1) {
          return bad(`${where} 生成组 ${seg.groupId} 段 index=${seg.index} 前一段缺失/不连续（须紧接同组 index=${seg.index - 1}，ADR-029）`);
        }
        if (shot.continuity !== "segment-seam") {
          return bad(`${where} 生成组段 index=${seg.index} 必须 continuity=segment-seam（段间缝合边，ADR-029）`);
        }
        if (entry.locationId !== prev.locationId || shot.framing !== prev.shot.framing ||
            JSON.stringify(shot.camera) !== JSON.stringify(prev.shot.camera) ||
            shot.quality?.subjectHeightPermille !== prev.shot.quality?.subjectHeightPermille) {
          return bad(`${where} 生成组段间须同场景同构图（location/framing/camera/subjectHeight 与上一段一致，ADR-029 缝合条件）`);
        }
      }
    } else if (shot.continuity === "segment-seam") {
      return bad(`${where} continuity=segment-seam 必须声明 segment{groupId,index}（生成组段，ADR-029）`);
    }
    // 姿态锚点对（ADR-020）：匹配边必须成对且构图条件一致，
    // 跨场景合法；非匹配边声明 entryPose/cutBeat 是无边承载的非法状态。
    if (isPoseMatchEdge(shot.continuity)) {
      if (!prev) return bad(`${where} ${shot.continuity} 无上一镜可匹配`);
      if (!shot.entryPose) {
        return bad(`${where} continuity=${shot.continuity} 必须声明 entryPose（入姿态首帧锚点）`);
      }
      if (!shot.entryFrame || !prev.shot.exitFrame) {
        return bad(`${where} continuity=${shot.continuity} 必须成对声明 entryFrame/exitFrame 接缝签名（ADR-032：画面/光线/相位量化校验）`);
      }
      const frameCheck = validateContinuityFrames(prev.shot.exitFrame, shot.entryFrame, undefined, where);
      if (!frameCheck.ok) return frameCheck;
      if (!prev.shot.exitPose) {
        return bad(`${where} continuity=${shot.continuity} 上一镜必须声明 exitPose（出姿态尾帧锚点，与本镜 entryPose 成对）`);
      }
      if (prev.shot.exitPose.poseId !== shot.entryPose.poseId) {
        return bad(`${where} 姿态对 poseId 不一致（上镜出 ${prev.shot.exitPose.poseId} ≠ 本镜入 ${shot.entryPose.poseId}）：动作接缝断裂`);
      }
      if (prev.shot.exitPose.screenPosition !== shot.entryPose.screenPosition) {
        return bad(`${where} 姿态对 screenPosition 不一致（${prev.shot.exitPose.screenPosition} → ${shot.entryPose.screenPosition}）：人物画面位置跳变，匹配不成立`);
      }
      if (prev.shot.exitPose.motionDirection !== shot.entryPose.motionDirection) {
        return bad(`${where} 姿态对 motionDirection 不一致（${prev.shot.exitPose.motionDirection ?? "无"} → ${shot.entryPose.motionDirection ?? "无"}）：运动方向断裂，匹配不成立`);
      }
      if (!shot.cutBeat) {
        return bad(`${where} continuity=${shot.continuity} 必须声明 cutBeat（切点绑节拍顶点）`);
      }
      if (!shot.danceMove) {
        return bad(`${where} continuity=${shot.continuity} 必须声明 danceMove（接缝即舞步：转场与舞蹈动作融合，非额外特效）`);
      }
      // cutBeat 对齐 accent cue（docs/11.1）：切点钉重音不只是节拍
      // 顶点——入点 cue（atBeat=0）必须是 accent；music 时钟下
      // cutBeat.beat 须等于本单元累计入拍（ADR-029 段长可变）。
      const entryCue = shotActionCues(shot)[0];
      if (!entryCue || entryCue.atBeat !== 0 || entryCue.accent !== "accent") {
        return bad(`${where} continuity=${shot.continuity} 入点 cue 须为 atBeat=0 的 accent 重音 cue（cutBeat 对齐重音，切点钉动作顶点）`);
      }
      if (clock.value.kind === "music" && shot.cutBeat.beat !== startBeat) {
        return bad(`${where} cutBeat.beat=${shot.cutBeat.beat} 与本生成单元累计入拍 ${startBeat} 不对齐（段长 durationBeats 累计，ADR-029）`);
      }
    } else {
      if (shot.entryPose) {
        return bad(`${where} entryPose 只许 match-action/occlusion-wipe/segment-seam 边声明（当前 ${shot.continuity ?? "首镜无边"}）`);
      }
      if (shot.cutBeat) {
        return bad(`${where} cutBeat 只许 match-action/occlusion-wipe/segment-seam 边声明（当前 ${shot.continuity ?? "首镜无边"}）`);
      }
      if (shot.danceMove) {
        return bad(`${where} danceMove 只许 match-action/occlusion-wipe/segment-seam 边声明（当前 ${shot.continuity ?? "首镜无边"}）`);
      }
    }
    // morph 误用：尾帧接续/同场延续跨场景 = 首尾不同场景硬接，
    // 生成通道只会 morph 不会切镜（docs/10.2）——拒绝并给出路。
    if ((shot.continuity === "tail-head" || shot.continuity === "same-scene") &&
        prev && entry.locationId !== prev.locationId) {
      return bad(
        `${where} continuity=${shot.continuity} 跨场景（${prev.locationId ?? "无"} → ${entry.locationId ?? "无"}）：` +
        `首尾帧是同镜头运镜过渡不是转场，跨场景硬接只会 morph；出路：改 continuity=cut 并靠圣经参考保一致`,
      );
    }
    // 首+尾双锚（首尾帧生成）同理：两锚来源场景不可判定即要求本镜
    // 有明确 locationId 锚定同一场景，防无场景双锚 morph。
    const hasFirst = shot.anchors.some((a) => a.role === "first");
    const hasLast = shot.anchors.some((a) => a.role === "last");
    if (hasFirst && hasLast && entry.locationId === undefined) {
      return bad(`${where} 首尾双锚必须声明场 locationId（同场景锚定，防 morph）`);
    }
  }
  if (verificationShotId !== undefined) {
    const verification = flat.find((entry) => entry.shot.id === verificationShotId);
    if (!verification) {
      return bad(`script.verificationShotId 引用不存在的镜头: ${verificationShotId}`);
    }
    if (verification.shot.visual.kind !== "generation") {
      return bad(
        `script.verificationShotId ${verificationShotId} 必须是 generation 镜（当前 visual=${verification.shot.visual.kind}，验证镜要先抽生成候选验动作）`,
      );
    }
  }
  return ok({
    clock: clock.value,
    ...(verificationShotId !== undefined ? { verificationShotId } : {}),
    takesPerShot,
    episodes,
  });
}
