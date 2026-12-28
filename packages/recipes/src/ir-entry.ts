// ir-entry：讲解/生成/切片脚本 → 剧本 IR 入口适配（docs/10.3-2）。
// 外部语法仍是配方入口形，内部转 IR 并经 domain 解析校验后才执行，
// 结构真相只认 IR 一份；漫剧外部语法已是 IR 形（comic-drama.ts）。
import { ok, type Result } from "@aircreach/air-reel-core";
import { parseScriptIr, type ScriptIr } from "@aircreach/air-reel-domain";
import type { ClipScript } from "./clip.js";
import type { ExplainerScript } from "./explainer.js";
import type { GeneratedScript } from "./generated.js";

const shotBase = {
  framing: "medium", angle: "eye-level",
  camera: { move: "static", speed: "normal", amplitudePermille: 0 },
  action: "", cast: [], propIds: [], anchors: [],
} as const;

/** 讲解/生成场景表 → IR：一集一幕一场，每场景一镜、旁白节拍、切镜边。 */
export function scenesToScriptIr(
  scenes: readonly {
    readonly id: string;
    readonly title: string;
    readonly subtitle: string;
    readonly narration: string;
    readonly visual?: { readonly file: string; readonly kind: "image" | "video"; readonly source: string; readonly license: string };
    readonly generation?: { readonly prompt: string; readonly kind: "image" | "video"; readonly characterIds: readonly string[]; readonly keyframe: boolean };
    readonly speaker?: { readonly id: string };
  }[],
): Result<ScriptIr> {
  return parseScriptIr({
    episodes: [{
      id: "ep1", title: "正片",
      acts: [{
        id: "act1", title: "正片",
        scenes: [{
          id: "scene1", title: "正片",
          shots: scenes.map((scene, index) => ({
            ...shotBase,
            id: scene.id, title: scene.title,
            cast: (scene.generation?.characterIds ?? []).map((characterId) => ({ characterId })),
            ...(scene.generation ? { quality: {
              movement: { name: "原地讲述", direction: "in-place", speed: "moderate", beats: 4, description: "主体原地自然动作配合讲述" },
              tone: "neutral", bodyFraming: "upper-body", subjectHeightPermille: 700,
              lighting: { description: "均匀柔光", colorTempK: 4500 }, negativeTerms: [],
            }, } : {}),
            visual: scene.generation
              ? { kind: "generation", prompt: scene.generation.prompt, mediaKind: scene.generation.kind, keyframe: scene.generation.keyframe }
              : scene.visual
                ? { kind: "file", file: scene.visual.file, mediaKind: scene.visual.kind, source: scene.visual.source, license: scene.visual.license }
                : { kind: "code" },
            ...(index > 0 ? { continuity: "cut" } : {}),
            // 音乐主时钟场景无旁白（ADR-019）：动作节拍承载标题，
            // 不塞假旁白文本。
            beats: [scene.speaker
              ? { kind: "dialogue", speaker: scene.speaker.id, text: scene.narration, subtitle: scene.subtitle }
              : scene.narration === ""
                ? { kind: "action", text: scene.title, ...(scene.subtitle ? { subtitle: scene.subtitle } : {}) }
                : { kind: "narration", text: scene.narration, subtitle: scene.subtitle }],
          })),
        }],
      }],
    }],
  });
}
export const explainerToScriptIr = (script: ExplainerScript): Result<ScriptIr> =>
  scenesToScriptIr(script.scenes);
export const generatedToScriptIr = (script: GeneratedScript): Result<ScriptIr> =>
  script.scenes.length === 0 ? ok({ episodes: [] }) : scenesToScriptIr(script.scenes);
/** 切片选段 → IR：每条切片一镜（源视频锚点=选段起点），字幕 cues 为节拍。 */
export function clipToScriptIr(script: ClipScript): Result<ScriptIr> {
  return parseScriptIr({
    episodes: [{
      id: "ep1", title: script.title,
      acts: [{
        id: "act1", title: "切片",
        scenes: [{
          id: "scene1", title: "切片",
          shots: script.clips.map((clip, index) => ({
            ...shotBase,
            id: clip.id,
            targetDurationTicks: clip.endTicks - clip.startTicks,
            visual: {
              kind: "file", file: script.source.file, mediaKind: "video",
              source: script.source.source, license: script.source.license,
              rights: script.source.rights,
            },
            ...(index > 0 ? { continuity: "cut" } : {}),
            beats: clip.subtitles.kind === "cues" && clip.subtitles.cues.length > 0
              ? clip.subtitles.cues.map((cue) => ({ kind: "narration", text: cue.text }))
              : [{ kind: "action", text: `选段 ${clip.startTicks}-${clip.endTicks}` }],
          })),
        }],
      }],
    }],
  });
}
