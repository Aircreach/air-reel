// plan：项目→动作图、缓存键；增量子图用 L0 graph 算法。禁止执行动作。
// 每个动作声明完整输入，缓存键=输入内容哈希（docs/00.5）。
import {
  hashJson,
  invalidatedBy,
  ok,
  topologicalOrder,
  type ActionId,
  type AssetHash,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import {
  projectMusicTrack,
  projectTimeline,
  projectVariant,
  type ProjectState,
} from "@aircreach/air-reel-domain";
import { layoutFor } from "./layout.js";
import type { LoudnessTarget } from "./qa.js";

export type ActionKind = "render-scene" | "concat" | "qa";
export interface Action {
  readonly id: ActionId;
  readonly kind: ActionKind;
  readonly dependsOn: readonly ActionId[];
  readonly cacheKey: AssetHash;
  readonly payload: JsonValue;
}
export interface ActionPlan {
  readonly actions: readonly Action[];
  readonly order: readonly ActionId[];
}

const actionId = (raw: string): ActionId => raw as ActionId;

/** 单次渲染动作上限（场景 + concat + qa）：规模预检单一事实源。 */
export const MAX_PLAN_ACTIONS = 100;
export const MAX_SCENES_PER_RENDER = MAX_PLAN_ACTIONS - 2;

export interface PlanOptions {
  readonly providerId: string;
  /**
   * 可行 Provider 版本指纹（id@version 汇总）：进场景缓存键，
   * Provider 升级即失效旧镜头缓存（降级通道版本变化同样失效）。
   */
  readonly providerFingerprint: string;
  /** FFmpeg 版本指纹：进 concat/qa 与视觉镜头缓存键。 */
  readonly ffmpegVersion: string;
  /** 响度目标进 concat/qa 载荷：改目标只失效 concat+qa，不重渲镜头。 */
  readonly loudnessTarget: LoudnessTarget;
  /** 多规格派生：变体名（意见层声明），省略 = 基础规格。 */
  readonly variant?: string | null;
}

export function planProject(state: ProjectState, options: PlanOptions): Result<ActionPlan> {
  const { providerId, providerFingerprint, ffmpegVersion, loudnessTarget } = options;
  const variant = options.variant ?? null;
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;
  const spec = projectVariant(state, variant);
  if (!spec.ok) return spec;
  const canvas: JsonValue = {
    width: spec.value.canvas.width,
    height: spec.value.canvas.height,
    frameRate: { ...spec.value.canvas.frameRate },
  };
  const layout = layoutFor(spec.value.canvas, spec.value.subtitle);
  const actions: Action[] = timeline.value.clips.map((clip) => {
    const payload: JsonValue = {
      scene: {
        id: clip.scene.id,
        title: clip.scene.title,
        subtitle: clip.scene.subtitle,
        narration: clip.scene.narration,
        durationTicks: clip.scene.durationTicks,
        ...(clip.scene.narrationAsset ? { narrationAsset: clip.scene.narrationAsset } : {}),
        ...(clip.scene.visualAsset ? { visualAsset: clip.scene.visualAsset } : {}),
        ...(clip.scene.visualKind ? { visualKind: clip.scene.visualKind } : {}),
        // 说话人/选段进载荷：改对白标注或选段起点只失效该镜头。
        ...(clip.scene.speaker ? { speaker: { ...clip.scene.speaker } } : {}),
        ...(clip.scene.sourceClip ? { sourceClip: { ...clip.scene.sourceClip } } : {}),
        ...(clip.scene.timeRemap ? { timeRemap: JSON.parse(JSON.stringify(clip.scene.timeRemap)) as JsonValue } : {}),
      },
      canvas,
      // 变体与布局进载荷：换规格只失效该规格子图，基础规格缓存不受影响。
      variant,
      layout: { ...layout },
      subtitleSafeArea: { ...spec.value.subtitle },
      // 视觉镜头由 FFmpeg 解释、代码镜头由协商 Provider 解释，载荷如实标注。
      providerId: clip.scene.visualAsset ? "ffmpeg" : providerId,
      // 解释器版本指纹：视觉镜头认 ffmpeg，代码镜头认 Provider 汇总指纹。
      interpreterVersion: clip.scene.visualAsset ? ffmpegVersion : providerFingerprint,
      seed: state.meta.seed,
    };
    return {
      id: actionId(`render:${clip.scene.id}`),
      kind: "render-scene" as const,
      dependsOn: [],
      cacheKey: hashJson(payload),
      payload,
    };
  });
  const sceneIds = actions.map((a) => a.id);
  const loudness: JsonValue = {
    integratedLufsX100: loudnessTarget.integratedLufsX100,
    truePeakMaxDbX100: loudnessTarget.truePeakMaxDbX100,
  };
  const musicTrack = projectMusicTrack(state);
  if (!musicTrack.ok) return musicTrack;
  const concatPayload: JsonValue = {
    totalDurationTicks: timeline.value.totalDuration,
    // 音乐轨进 concat 载荷：换轨/改偏移只失效 concat+qa（ADR-019）。
    ...(musicTrack.value
      ? {
          musicTrack: {
            assetHash: musicTrack.value.assetHash,
            bpm: musicTrack.value.bpm,
            offsetTicks: musicTrack.value.offsetTicks,
            gainPermille: musicTrack.value.gainPermille,
            ...(musicTrack.value.beatMap
              ? {
                  beatMap: JSON.parse(JSON.stringify(musicTrack.value.beatMap)) as JsonValue,
                }
              : {}),
          },
        }
      : {}),
    scenes: timeline.value.clips.map((c) => c.scene.id),
    sceneKeys: actions.map((a) => a.cacheKey),
    canvas,
    variant,
    loudness,
    ffmpegVersion,
  };
  actions.push({
    id: actionId("concat"),
    kind: "concat",
    dependsOn: sceneIds,
    cacheKey: hashJson(concatPayload),
    payload: concatPayload,
  });
  const qaPayload: JsonValue = { concatKey: hashJson(concatPayload), canvas, loudness, ffmpegVersion };
  actions.push({
    id: actionId("qa"),
    kind: "qa",
    dependsOn: [actionId("concat")],
    cacheKey: hashJson(qaPayload),
    payload: qaPayload,
  });
  const order = topologicalOrder(actions);
  if (!order.ok) return order;
  return ok({ actions, order: order.value });
}

/**
 * 增量失效：对比新旧计划，缓存键变化的动作 + 其传递依赖者需要重跑。
 * 这是"改一镜头只重跑受影响子图"的判据。
 */
export function changedActions(
  previous: ActionPlan,
  next: ActionPlan,
): ReadonlySet<ActionId> {
  const prevKeys = new Map(previous.actions.map((a) => [a.id, a.cacheKey]));
  const changed = new Set<ActionId>();
  for (const action of next.actions) {
    if (prevKeys.get(action.id) !== action.cacheKey) changed.add(action.id);
  }
  return invalidatedBy(next.actions, changed);
}
