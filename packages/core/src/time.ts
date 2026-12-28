// time：整数 tick、有理帧率、区间代数、音频采样域有理换算（唯一量化点）。
// 【炫技标注】品牌 Tick/Duration/SampleCount 消灭单位混用；有理数消灭帧率漂移。
import { err, ok, type Brand, type Result } from "./kernel.js";

export const TICKS_PER_SECOND = 120000;
export type Tick = Brand<number, "Tick">;
export type Duration = Brand<number, "Duration">;
export type SampleCount = Brand<number, "SampleCount">;
export type SampleRate = Brand<number, "SampleRate">;

export function tick(raw: number): Result<Tick> {
  return Number.isInteger(raw) && raw >= 0
    ? ok(raw as Tick)
    : err({ kind: "validation", message: `Tick 必须是非负整数: ${raw}` });
}
export function duration(raw: number): Result<Duration> {
  return Number.isInteger(raw) && raw >= 0
    ? ok(raw as Duration)
    : err({ kind: "validation", message: `Duration 必须是非负整数: ${raw}` });
}
export const ZERO_TICK = 0 as Tick;
export const addTick = (t: Tick, d: Duration): Tick => (t + d) as Tick;
export const subTick = (a: Tick, b: Tick): Duration => Math.max(0, a - b) as Duration;
export const cmpTick = (a: Tick, b: Tick): number => a - b;

/** 有理帧率 {num, den}，构造时约分。 */
export interface FrameRate {
  readonly num: number;
  readonly den: number;
}
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
export function frameRate(num: number, den: number): Result<FrameRate> {
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return err({ kind: "validation", message: `帧率必须为正有理数: ${num}/${den}` });
  }
  const g = gcd(num, den);
  const rate = { num: num / g, den: den / g };
  if ((TICKS_PER_SECOND * rate.den) % rate.num !== 0) {
    return err({ kind: "validation", message: `帧率 ${num}/${den} 不在 tick 网格上` });
  }
  return ok(rate);
}
export const ticksPerFrame = (rate: FrameRate): Duration =>
  ((TICKS_PER_SECOND * rate.den) / rate.num) as Duration;
export const frameToTick = (frame: number, rate: FrameRate): Tick =>
  (frame * ticksPerFrame(rate)) as Tick;
/** 向下量化到帧网格（唯一允许的帧量化）。 */
export const quantizeDownToFrame = (t: Tick, rate: FrameRate): Tick => {
  const per = ticksPerFrame(rate);
  return (Math.floor(t / per) * per) as Tick;
};
export const quantizeUpToFrame = (t: Tick, rate: FrameRate): Tick => {
  const per = ticksPerFrame(rate);
  return (Math.ceil(t / per) * per) as Tick;
};

/**
 * 音频采样域 <-> tick 域有理换算：全系统唯一量化点，误差有界可查。
 * 返回 tick 与误差（以采样为单位的有理余数分子/分母），不假装零误差。
 */
export interface AudioQuantization {
  readonly tick: Tick;
  /** 误差 = errorNumerator / sampleRate 秒，正值表示 tick 时刻晚于采样时刻。 */
  readonly errorNumerator: number;
  readonly sampleRate: SampleRate;
}
export function samplesToTick(samples: SampleCount, rate: SampleRate): AudioQuantization {
  // tick = samples * 120000 / rate，向上取整保证镜头不截断配音尾巴。
  const numerator = samples * TICKS_PER_SECOND;
  const t = Math.ceil(numerator / rate);
  return {
    tick: t as Tick,
    errorNumerator: t * rate - numerator,
    sampleRate: rate,
  };
}
export function tickToSamples(t: Tick, rate: SampleRate): SampleCount {
  return Math.round((t * rate) / TICKS_PER_SECOND) as SampleCount;
}
export function sampleRate(raw: number): Result<SampleRate> {
  return Number.isInteger(raw) && raw > 0
    ? ok(raw as SampleRate)
    : err({ kind: "validation", message: `采样率必须为正整数: ${raw}` });
}
export function sampleCount(raw: number): Result<SampleCount> {
  return Number.isInteger(raw) && raw >= 0
    ? ok(raw as SampleCount)
    : err({ kind: "validation", message: `采样数必须是非负整数: ${raw}` });
}

/** 半开区间 [start, end) 代数。 */
export interface Interval {
  readonly start: Tick;
  readonly end: Tick;
}
export function interval(start: Tick, end: Tick): Result<Interval> {
  return end >= start
    ? ok({ start, end })
    : err({ kind: "validation", message: `区间终点早于起点: [${start}, ${end})` });
}
export const intervalLength = (i: Interval): Duration => (i.end - i.start) as Duration;
export const intervalContains = (i: Interval, t: Tick): boolean => t >= i.start && t < i.end;
export function intervalIntersect(a: Interval, b: Interval): Interval | null {
  const start = Math.max(a.start, b.start) as Tick;
  const end = Math.min(a.end, b.end) as Tick;
  return end > start ? { start, end } : null;
}
export function intervalUnion(a: Interval, b: Interval): Interval | null {
  if (a.end < b.start || b.end < a.start) return null;
  return {
    start: Math.min(a.start, b.start) as Tick,
    end: Math.max(a.end, b.end) as Tick,
  };
}
/** a \ b，最多两段。 */
export function intervalSubtract(a: Interval, b: Interval): readonly Interval[] {
  const cut = intervalIntersect(a, b);
  if (!cut) return [a];
  const out: Interval[] = [];
  if (cut.start > a.start) out.push({ start: a.start, end: cut.start });
  if (cut.end < a.end) out.push({ start: cut.end, end: a.end });
  return out;
}
/** 吸附：把 t 吸到最近的候选点（容差内），否则原样返回。 */
export function snap(t: Tick, candidates: readonly Tick[], tolerance: Duration): Tick {
  let best: Tick = t;
  let bestDist = tolerance + 1;
  for (const c of candidates) {
    const dist = Math.abs(c - t);
    if (dist <= tolerance && dist < bestDist) {
      best = c;
      bestDist = dist;
    }
  }
  return best;
}
