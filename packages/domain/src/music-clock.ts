// music-clock：音乐节拍主时钟（docs/10.6，ADR-019）。无对白片的
// 时长来源：BPM 网格定镜长，tick 整数精确换算。领域零 IO 纯函数。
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

export const TICKS_PER_SECOND = 120000;

export interface MusicClock {
  readonly kind: "music";
  /** 每分钟拍数，正整数（整数 BPM 使拍长 tick 可精确判定）。 */
  readonly bpm: number;
  /** 每镜拍数，正整数。 */
  readonly beatsPerShot: number;
  /** 音乐生成提示词（聊天履约/导入时的人读规格；不进时长判定）。 */
  readonly musicPrompt?: string;
}
export type MasterClock = { readonly kind: "narration" } | MusicClock;

export interface MusicTrack {
  readonly assetHash: AssetHash;
  readonly bpm: number;
  /** 轨内对齐偏移 tick（从轨的此点开始贴时间轴 0）。 */
  readonly offsetTicks: number;
  /** 混音增益千分比 0..1000。 */
  readonly gainPermille: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });

/** 一拍 tick：120000×60/bpm 必须整数，否则节拍网格与 tick 域不对齐。 */
export function ticksPerBeat(bpm: number): Result<number> {
  if (!Number.isInteger(bpm) || bpm <= 0 || bpm > 400) {
    return bad(`bpm 必须是 1..400 正整数: ${String(bpm)}`);
  }
  const numerator = TICKS_PER_SECOND * 60;
  if (numerator % bpm !== 0) {
    return bad(
      `bpm=${bpm} 一拍不是整数 tick（7200000/${bpm}）；出路：选能整除的 BPM（如 100/120/96）`,
    );
  }
  return ok(numerator / bpm);
}

/** 每镜时长 tick：拍数×拍长，且须落在帧网格（渲染帧数整数）。 */
export function musicShotDurationTicks(
  clock: MusicClock,
  frameRate: FrameRate,
): Result<number> {
  const perBeat = ticksPerBeat(clock.bpm);
  if (!perBeat.ok) return perBeat;
  if (!Number.isInteger(clock.beatsPerShot) || clock.beatsPerShot <= 0) {
    return bad(`beatsPerShot 必须是正整数: ${String(clock.beatsPerShot)}`);
  }
  const ticks = perBeat.value * clock.beatsPerShot;
  // 帧网格：ticks × fpsNum 须被 120000×fpsDen 整除。
  if ((ticks * frameRate.num) % (TICKS_PER_SECOND * frameRate.den) !== 0) {
    return bad(
      `音乐镜长 ${ticks} tick 不在 ${frameRate.num}/${frameRate.den}fps 帧网格；` +
      `出路：调整 bpm/beatsPerShot 使每镜为整帧数`,
    );
  }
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
  return ok({
    kind: "music", bpm, beatsPerShot,
    ...(musicPrompt !== undefined ? { musicPrompt } : {}),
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
  return ok({ assetHash: hash.value, bpm, offsetTicks, gainPermille });
}
