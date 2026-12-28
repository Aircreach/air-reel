// signal：时间函数组合子与关键帧/缓动代数。禁止具体媒体类型。
// 【炫技标注】Signal<T> 把"随时间变化"收敛为一个组合子代数，
// 消灭各模块自写插值/窗口逻辑导致的语义漂移。
import type { Duration, Interval, Tick } from "./time.js";
import { intervalContains } from "./time.js";

export interface Signal<T> {
  readonly sample: (t: Tick) => T;
}
export const signalOf = <T>(sample: (t: Tick) => T): Signal<T> => ({ sample });
export const constant = <T>(value: T): Signal<T> => signalOf(() => value);
export const mapSignal = <T, U>(s: Signal<T>, f: (v: T) => U): Signal<U> =>
  signalOf((t) => f(s.sample(t)));
export const zipSignal = <A, B>(a: Signal<A>, b: Signal<B>): Signal<readonly [A, B]> =>
  signalOf((t) => [a.sample(t), b.sample(t)] as const);
/** 时间扭曲：warp 把求值时刻映射到另一时刻（变速/倒放的代数基础）。 */
export const warpSignal = <T>(s: Signal<T>, warp: (t: Tick) => Tick): Signal<T> =>
  signalOf((t) => s.sample(warp(t)));
export const shiftSignal = <T>(s: Signal<T>, by: Duration): Signal<T> =>
  warpSignal(s, (t) => Math.max(0, t - by) as Tick);
/** 窗函数：区间外取 outside。 */
export const windowSignal = <T>(s: Signal<T>, window: Interval, outside: T): Signal<T> =>
  signalOf((t) => (intervalContains(window, t) ? s.sample(t) : outside));

// ---- 缓动与关键帧 ----
export type Easing = (x: number) => number;
export const linear: Easing = (x) => x;
export const easeInOutCubic: Easing = (x) =>
  x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
export const easeOutCubic: Easing = (x) => 1 - Math.pow(1 - x, 3);

export interface Keyframe {
  readonly at: Tick;
  readonly value: number;
  readonly easing: Easing;
}
/** 关键帧信号：段内按左关键帧的缓动插值，段外钳制。输入须按 at 升序。 */
export function keyframeSignal(frames: readonly Keyframe[]): Signal<number> {
  if (frames.length === 0) throw new Error("keyframeSignal 至少需要一个关键帧");
  return signalOf((t) => {
    const first = frames[0] as Keyframe;
    const last = frames[frames.length - 1] as Keyframe;
    if (t <= first.at) return first.value;
    if (t >= last.at) return last.value;
    for (let i = 0; i + 1 < frames.length; i++) {
      const a = frames[i] as Keyframe;
      const b = frames[i + 1] as Keyframe;
      if (t >= a.at && t < b.at) {
        const x = (t - a.at) / (b.at - a.at);
        return a.value + (b.value - a.value) * a.easing(x);
      }
    }
    return last.value;
  });
}
