// timeline + text 投影：只读模型、生成命令，无自己的状态（docs/02）。
// 场景结构存在意见层 resolved.scenes 里，投影把它读成时间轴与字幕轨。
import {
  err,
  ok,
  parseAssetHash,
  type AssetHash,
  type Duration,
  type Interval,
  type JsonValue,
  type Result,
  type Tick,
} from "@aircreach/air-reel-core";
import type { ProjectState } from "./command.js";
import { resolveOpinions } from "./project.js";

export type VisualKind = "image" | "video";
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
}

export interface TimelineClip {
  readonly scene: Scene;
  readonly interval: Interval;
}
export interface Timeline {
  readonly clips: readonly TimelineClip[];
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
    if (
      typeof id !== "string" ||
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
    scenes.push(withAssets);
  }
  if (scenes.length === 0) return err({ kind: "validation", message: "至少需要一个场景" });
  const ids = new Set(scenes.map((s) => s.id));
  if (ids.size !== scenes.length) return err({ kind: "validation", message: "场景 id 重复" });
  return ok(scenes);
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
  return ok({ clips, totalDuration: cursor as Duration });
}

/** 文稿投影：字幕轨与时间轴互为投影，同一真相。 */
export function projectSubtitles(
  state: ProjectState,
  variant?: string | null,
): Result<readonly SubtitleCue[]> {
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;
  return ok(
    timeline.value.clips.map((clip) => ({
      sceneId: clip.scene.id,
      text: clip.scene.subtitle,
      interval: clip.interval,
    })),
  );
}
