// music-clock：音乐节拍主时钟（docs/10.6，ADR-019）+ beat map
// 音乐结构（docs/11.8，ADR-027）。无对白片的时长来源：BPM
// 网格定镜长，tick 整数精确换算；beat map 是音乐分析的结构化
// 声明（乐句/重音/呼吸拍），cue 对齐校验在此，平台不做音频
// 分析本身。领域零 IO 纯函数。
// 【炫技标注】主时钟判别联合消灭"塞假旁白凑时长"的非法状态；
// 拍→tick 非整数/非帧对齐解析期拒绝，节拍对齐从自觉变可验。
import {
  err,
  ok,
  parseAssetHash,
  type AssetHash,
  type FrameRate,
  type Result,
} from "@aircreach/air-reel-core";
import type { ProjectState } from "./command.js";
import type { ActionCue } from "./quality.js";

export const TICKS_PER_SECOND = 120000;

/**
 * 音乐结构 beat map（ADR-027）：音乐轨分析派生的乐句/重音/
 * 呼吸停顿，全局时间轴拍坐标（0 起，offset 非 0 时分析方换算
 * 后声明）。cue 对齐乐句与重音而非均匀网格：accent 入拍∈
 * accentBeats、hold 入拍∈breathBeats、cue 整段落同一乐句
 * （跨乐句显式声明 crossPhrase）。
 */
export interface BeatMapPhrase {
  readonly startBeat: number;
  readonly beats: number;
  /** 重音拍（全局拍，乐句内升序不重复）。 */
  readonly accentBeats: readonly number[];
  /** 呼吸停顿拍（全局拍，乐句内升序不重复）。 */
  readonly breathBeats: readonly number[];
}
export interface BeatMap {
  readonly bpm: number;
  readonly phrases: readonly BeatMapPhrase[];
}

export interface MusicClock {
  readonly kind: "music";
  /** 每分钟拍数，正整数（整数 BPM 使拍长 tick 可精确判定）。 */
  readonly bpm: number;
  /** 每镜拍数，正整数。 */
  readonly beatsPerShot: number;
  /** 音乐生成提示词（聊天履约/导入时的人读规格；不进时长判定）。 */
  readonly musicPrompt?: string;
  /** 音乐结构（分析产物）；缺省回退均匀网格并标注（ADR-027）。 */
  readonly beatMap?: BeatMap;
}
export type MasterClock = { readonly kind: "narration" } | MusicClock;

export interface MusicTrack {
  readonly assetHash: AssetHash;
  readonly bpm: number;
  /** 交付轨的音乐结构分析（可选）；声明时校验 bpm 与脚本 cues 对齐。 */
  readonly beatMap?: BeatMap;
  /** 轨内对齐偏移 tick（从轨的此点开始贴时间轴 0）。 */
  readonly offsetTicks: number;
  /** 混音增益千分比 0..1000。 */
  readonly gainPermille: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });

/**
 * 一拍 tick（ADR-031 有理拍长）：真实音乐 BPM 任意（原曲 98），
 * 拍长是有理数 7200000/bpm，单拍量化到最近 tick（误差 <0.5 tick
 * ≈4µs）；镜长按累计拍位量化到帧网格（见 musicShotDurationTicks），
 * 不再拒绝非整除 BPM——旧口径逼人改 tempo 凑网格，音乐先行反了。
 */
export function ticksPerBeat(bpm: number): Result<number> {
  if (!Number.isInteger(bpm) || bpm <= 0 || bpm > 400) {
    return bad(`bpm 必须是 1..400 正整数: ${String(bpm)}`);
  }
  return ok(Math.round((TICKS_PER_SECOND * 60) / bpm));
}
/** 累计拍位 tick：beat×7200000/bpm 一次量化，误差不逐拍累积。 */
export function beatTick(bpm: number, beat: number): number {
  return Math.round((beat * TICKS_PER_SECOND * 60) / bpm);
}

/** BeatMap 跨边界解析：乐句升序不重叠、重音/呼吸拍在乐句内
 * 升序不重复、bpm 合法（与主时钟一致性由调用方校验）。 */
export function parseBeatMap(raw: unknown, where = "beatMap"): Result<BeatMap> {
  if (!isRecord(raw)) return bad(`${where} 必须是对象 {bpm, phrases[]}`);
  const bpm = raw["bpm"];
  if (typeof bpm !== "number" || !ticksPerBeat(bpm).ok) {
    return bad(`${where}.bpm 不合法: ${String(bpm)}`);
  }
  if (!Array.isArray(raw["phrases"]) || raw["phrases"].length === 0) {
    return bad(`${where}.phrases 必须是非空数组（乐句边界）`);
  }
  const phrases: BeatMapPhrase[] = [];
  for (const [i, item] of raw["phrases"].entries()) {
    const pWhere = `${where}.phrases[${i}]`;
    if (!isRecord(item)) return bad(`${pWhere} 必须是对象`);
    const startBeat = item["startBeat"];
    const beats = item["beats"];
    if (typeof startBeat !== "number" || !Number.isInteger(startBeat) || startBeat < 0) {
      return bad(`${pWhere}.startBeat 必须是非负整数（全局拍）`);
    }
    if (typeof beats !== "number" || !Number.isInteger(beats) || beats < 1) {
      return bad(`${pWhere}.beats 必须是正整数（乐句拍数）`);
    }
    const parseBeats = (value: unknown, field: string): Result<readonly number[]> => {
      if (!Array.isArray(value) ||
          !value.every((b) => typeof b === "number" && Number.isInteger(b))) {
        return bad(`${pWhere}.${field} 必须是整数拍数组（全局拍）`);
      }
      const list = value as number[];
      for (const [j, beat] of list.entries()) {
        if (beat < startBeat || beat >= startBeat + beats) {
          return bad(`${pWhere}.${field}[${j}]=${beat} 不在乐句 ${startBeat}–${startBeat + beats - 1} 内`);
        }
        if (j > 0 && beat <= (list[j - 1] as number)) {
          return bad(`${pWhere}.${field} 必须升序不重复`);
        }
      }
      return ok(list);
    };
    const accentBeats = parseBeats(item["accentBeats"], "accentBeats");
    if (!accentBeats.ok) return accentBeats;
    const breathBeats = parseBeats(item["breathBeats"], "breathBeats");
    if (!breathBeats.ok) return breathBeats;
    const prev = phrases[phrases.length - 1];
    if (prev && startBeat < prev.startBeat + prev.beats) {
      return bad(
        `${pWhere}.startBeat=${startBeat} 与前乐句 ${prev.startBeat}–${prev.startBeat + prev.beats - 1} 重叠/乱序（乐句升序不重叠）`,
      );
    }
    phrases.push({ startBeat, beats, accentBeats: accentBeats.value, breathBeats: breathBeats.value });
  }
  return ok({ bpm, phrases });
}

/**
 * cue 与 beat map 对齐校验（ADR-027/029）：全局入拍 =
 * 本生成单元累计入拍 startBeat + atBeat（段长可变，不再假定
 * 均匀镜长）。accent 入拍须∈重音拍、hold
 * 入拍须∈呼吸拍、cue 整段落同一乐句（跨乐句/落乐句外须
 * crossPhrase 显式声明，声明了却未跨同样拒绝）。
 */
export function validateCuesAgainstBeatMap(
  beatMap: BeatMap,
  startBeat: number,
  cues: readonly ActionCue[],
  where: string,
): Result<void> {
  const accentSet = new Set(beatMap.phrases.flatMap((p) => p.accentBeats));
  const breathSet = new Set(beatMap.phrases.flatMap((p) => p.breathBeats));
  for (const cue of cues) {
    const globalStart = startBeat + cue.atBeat;
    const globalEnd = globalStart + cue.beats;
    if (cue.accent === "accent" && !accentSet.has(globalStart)) {
      return bad(
        `${where} accent cue「${cue.name}」全局入拍 ${globalStart} 不在 beatMap 重音拍 ` +
        `[${[...accentSet].join(",")}]（动作重音对齐音乐重音，ADR-027）`,
      );
    }
    if (cue.accent === "hold" && !breathSet.has(globalStart)) {
      return bad(
        `${where} hold cue「${cue.name}」全局入拍 ${globalStart} 不在 beatMap 呼吸停顿拍 ` +
        `[${[...breathSet].join(",")}]（停顿落在音乐呼吸处，ADR-027）`,
      );
    }
    const withinPhrase = beatMap.phrases.some(
      (p) => globalStart >= p.startBeat && globalEnd <= p.startBeat + p.beats,
    );
    if (!withinPhrase && cue.crossPhrase !== true) {
      return bad(
        `${where} cue「${cue.name}」全局拍跨 ${globalStart}–${globalEnd - 1} 跨乐句边界/落乐句外，` +
        `须显式声明 crossPhrase:true 或改 cue 对齐乐句（ADR-027）`,
      );
    }
    if (withinPhrase && cue.crossPhrase === true) {
      return bad(
        `${where} cue「${cue.name}」声明 crossPhrase 但整段落在同一乐句内（声明须真实，删声明或改 cue）`,
      );
    }
  }
  return ok(undefined);
}

/** 每镜时长 tick：拍数×拍长，且须落在帧网格（渲染帧数整数）。 */
export function musicShotDurationTicks(
  clock: MusicClock,
  frameRate: FrameRate,
  beats: number = clock.beatsPerShot,
): Result<number> {
  const perBeat = ticksPerBeat(clock.bpm);
  if (!perBeat.ok) return perBeat;
  if (!Number.isInteger(beats) || beats <= 0 || beats > clock.beatsPerShot) {
    return bad(`生成单元拍数必须是 1..beatsPerShot(${clock.beatsPerShot}) 正整数: ${String(beats)}（超长先拆生成组段，ADR-029）`);
  }
  void perBeat;
  // 帧网格量化：镜长秒数 beats×60/bpm 量化到最近整帧（误差 ≤半帧），
  // tick=帧数×帧长；98BPM×10拍@30fps=184帧=736000tick。
  const frames = Math.round((beats * 60 * frameRate.num) / (clock.bpm * frameRate.den));
  if (frames < 1) return bad(`音乐镜长不足一帧（bpm=${clock.bpm} beats=${beats}）`);
  const ticks = Math.round((frames * TICKS_PER_SECOND * frameRate.den) / frameRate.num);
  return ok(ticks);
}

export function parseMasterClock(raw: unknown): Result<MasterClock> {
  if (raw === undefined) return ok({ kind: "narration" });
  if (!isRecord(raw)) return bad("script.clock 必须是对象（{kind:narration|music,...}）");
  if (raw["kind"] === "narration") return ok({ kind: "narration" });
  if (raw["kind"] !== "music") {
    return bad(`script.clock.kind 必须是 narration|music，得到 ${String(raw["kind"])}`);
  }
  const bpm = raw["bpm"];
  const beatsPerShot = raw["beatsPerShot"];
  if (typeof bpm !== "number") return bad("script.clock.bpm 必须是数字");
  const perBeat = ticksPerBeat(bpm);
  if (!perBeat.ok) return perBeat;
  if (typeof beatsPerShot !== "number" || !Number.isInteger(beatsPerShot) || beatsPerShot <= 0) {
    return bad("script.clock.beatsPerShot 必须是正整数");
  }
  const musicPrompt = raw["musicPrompt"];
  if (musicPrompt !== undefined && (typeof musicPrompt !== "string" || musicPrompt === "")) {
    return bad("script.clock.musicPrompt 必须是非空字符串");
  }
  let beatMap: BeatMap | undefined;
  if (raw["beatMap"] !== undefined) {
    const parsed = parseBeatMap(raw["beatMap"], "script.clock.beatMap");
    if (!parsed.ok) return parsed;
    if (parsed.value.bpm !== bpm) {
      return bad(`script.clock.beatMap.bpm=${parsed.value.bpm} 与主时钟 bpm=${bpm} 不一致`);
    }
    beatMap = parsed.value;
  }
  return ok({
    kind: "music", bpm, beatsPerShot,
    ...(musicPrompt !== undefined ? { musicPrompt } : {}),
    ...(beatMap ? { beatMap } : {}),
  });
}

/** 项目意见 musicClock 投影：无 = null，形状坏报错不静默。 */
export function projectMusicClock(state: ProjectState): Result<MusicClock | null> {
  const raw = state.resolved["musicClock"];
  if (raw === undefined) return ok(null);
  const parsed = parseMasterClock(raw);
  if (!parsed.ok) return parsed;
  return ok(parsed.value.kind === "music" ? parsed.value : null);
}

/** 项目意见 musicTrack 投影：无 = null（无轨渲染由前置检查拒绝）。 */
export function projectMusicTrack(state: ProjectState): Result<MusicTrack | null> {
  const raw = state.resolved["musicTrack"];
  if (raw === undefined) return ok(null);
  if (!isRecord(raw)) return bad("musicTrack 意见必须是对象");
  const hash = parseAssetHash(raw["assetHash"]);
  if (!hash.ok) return bad("musicTrack.assetHash 非法");
  const bpm = raw["bpm"];
  if (typeof bpm !== "number" || !ticksPerBeat(bpm).ok) {
    return bad(`musicTrack.bpm 不合法: ${String(bpm)}`);
  }
  const offsetTicks = raw["offsetTicks"] === undefined ? 0 : raw["offsetTicks"];
  if (typeof offsetTicks !== "number" || !Number.isInteger(offsetTicks) || offsetTicks < 0) {
    return bad("musicTrack.offsetTicks 必须是非负整数 tick");
  }
  const gainPermille = raw["gainPermille"] === undefined ? 1000 : raw["gainPermille"];
  if (
    typeof gainPermille !== "number" || !Number.isInteger(gainPermille) ||
    gainPermille < 0 || gainPermille > 1000
  ) {
    return bad("musicTrack.gainPermille 必须是 0..1000 整数");
  }
  let beatMap: BeatMap | undefined;
  if (raw["beatMap"] !== undefined) {
    const parsed = parseBeatMap(raw["beatMap"], "musicTrack.beatMap");
    if (!parsed.ok) return parsed;
    if (parsed.value.bpm !== bpm) {
      return bad(`musicTrack.beatMap.bpm=${parsed.value.bpm} 与轨 bpm=${bpm} 不一致`);
    }
    beatMap = parsed.value;
  }
  return ok({
    assetHash: hash.value, bpm, offsetTicks, gainPermille,
    ...(beatMap ? { beatMap } : {}),
  });
}
