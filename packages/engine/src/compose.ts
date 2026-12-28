// compose：F(t, canvas, seed) 求值。纯函数，禁止墙钟/未播种随机。
// 预览与导出同一 F 不同采样密度（铁律 7）。
import {
  deriveSeed,
  err,
  intervalContains,
  ok,
  type Result,
  type Seed,
  type Tick,
} from "@aircreach/air-reel-core";
import {
  projectTimeline,
  type Canvas,
  type ProjectState,
  type Scene,
} from "@aircreach/air-reel-domain";

export interface ComposedFrame {
  readonly tick: Tick;
  readonly canvas: Canvas;
  readonly scene: Scene;
  readonly sceneIndex: number;
  /** 场景内进度分子/分母（有理，避免浮点进内核状态）。 */
  readonly progressNumerator: number;
  readonly progressDenominator: number;
  readonly subtitle: string;
  readonly seed: Seed;
}

export function composeAt(state: ProjectState, tick: Tick): Result<ComposedFrame> {
  const timeline = projectTimeline(state);
  if (!timeline.ok) return timeline;
  const index = timeline.value.clips.findIndex((clip) => intervalContains(clip.interval, tick));
  if (index < 0) {
    return err({ kind: "validation", message: `tick ${tick} 超出时间轴` });
  }
  const clip = timeline.value.clips[index] as (typeof timeline.value.clips)[number];
  return ok({
    tick,
    canvas: state.meta.canvas,
    scene: clip.scene,
    sceneIndex: index,
    progressNumerator: tick - clip.interval.start,
    progressDenominator: clip.scene.durationTicks,
    subtitle: clip.scene.subtitle,
    seed: deriveSeed(state.meta.seed, clip.scene.id),
  });
}
