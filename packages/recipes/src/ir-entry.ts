// ir-entry：讲解/生成/切片脚本 → 剧本 IR 入口适配（docs/10.3-2）。
// 外部语法仍是配方入口形，内部转 IR 并经 domain 解析校验后才执行，
// 结构真相只认 IR 一份；漫剧外部语法已是 IR 形（comic-drama.ts）。
// 主时钟随 IR 一并传入（ADR-023）：music 时生成场景即舞蹈镜，
// actionCues 节拍表经 domain 强校验（≥2 cue/≥1 accent/上身参与），
// 配方不合成假动作点冒充编排。
import { ok, type Result } from "@aircreach/air-reel-core";
import {
  parseScriptIr,
  type ActionCue,
  type MasterClock,
  type ScriptIr,
} from "@aircreach/air-reel-domain";
import type { ClipScript } from "./clip.js";
import type { ExplainerScript } from "./explainer.js";
import type { GeneratedScript } from "./generated.js";

const shotBase = {
  framing: "medium", angle: "eye-level",
  camera: { move: "static", speed: "normal", amplitudePermille: 0 },
  action: "", cast: [], propIds: [], anchors: [],
} as const;

/** 讲解/生成场景表 → IR：一集一幕一场，每场景一镜、切镜边。
 * 对白/旁白节拍与 action cue 节拍共存；音乐主时钟场景无旁白，
 * 动作节拍表承载画面（不塞假旁白文本，ADR-019）。 */
export function scenesToScriptIr(
  scenes: readonly {
    readonly id: string;
    readonly title: string;
    readonly subtitle: string;
    readonly narration: string;
    readonly visual?: { readonly file: string; readonly kind: "image" | "video"; readonly source: string; readonly license: string };
    readonly generation?: { readonly prompt: string; readonly kind: "image" | "video"; readonly characterIds: readonly string[]; readonly keyframe: boolean };
    readonly speaker?: { readonly id: string };
    readonly actionCues?: readonly ActionCue[];
    readonly durationBeats?: number;
    readonly segment?: { readonly groupId: string; readonly index: number };
  }[],
  clock: MasterClock = { kind: "narration" },
  plan: {
    readonly verificationShotId?: string;
    readonly takesPerShot?: number;
  } = {},
): Result<ScriptIr> {
  return parseScriptIr({
    clock,
    // 验证镜声明只在与场景 id 对应时进合成 IR；生成组 id 形
    // （漫剧）由真 IR extraOpinions 承载，计划意见另行落盘。
    ...(plan.verificationShotId !== undefined &&
        scenes.some((scene) => scene.id === plan.verificationShotId)
      ? { verificationShotId: plan.verificationShotId }
      : clock.kind === "music" && plan.verificationShotId !== undefined
        ? { verificationShotId: plan.verificationShotId }
        : {}),
    ...(plan.takesPerShot !== undefined ? { takesPerShot: plan.takesPerShot } : {}),
    episodes: [{
      id: "ep1", title: "正片",
      acts: [{
        id: "act1", title: "正片",
        scenes: [{
          id: "scene1", title: "正片",
          shots: scenes.map((scene, index) => {
            const spoken = scene.speaker
              ? [{ kind: "dialogue", speaker: scene.speaker.id, text: scene.narration, subtitle: scene.subtitle }]
              : scene.narration === ""
                ? []
                : [{ kind: "narration", text: scene.narration, subtitle: scene.subtitle }];
            const cueBeats = (scene.actionCues ?? []).map((cue, cueIndex) => ({
              kind: "action", cue,
              // 音乐镜字幕挂首个动作点（原 action beat 字幕口径）。
              ...(spoken.length === 0 && cueIndex === 0 && scene.subtitle
                ? { subtitle: scene.subtitle }
                : {}),
            }));
            const beats = [...spoken, ...cueBeats];
            return {
              ...shotBase,
              id: scene.id, title: scene.title,
              cast: (scene.generation?.characterIds ?? []).map((characterId) => ({ characterId })),
              ...(scene.generation ? { quality: {
                tempo: "flowing",
                tone: "neutral", bodyFraming: "upper-body", subjectHeightPermille: 700,
                lighting: { description: "均匀柔光", colorTempK: 4500 }, negativeTerms: [],
              }, } : {}),
              visual: scene.generation
                ? { kind: "generation", prompt: scene.generation.prompt, mediaKind: scene.generation.kind, keyframe: scene.generation.keyframe }
                : scene.visual
                  ? { kind: "file", file: scene.visual.file, mediaKind: scene.visual.kind, source: scene.visual.source, license: scene.visual.license }
                  : { kind: "code" },
              ...(scene.durationBeats !== undefined ? { durationBeats: scene.durationBeats } : {}),
              ...(index > 0 ? { continuity: "cut" } : {}),
              // 无对白无 cues 的非生成场景（文件/代码画面）：标题动作点
              // 承载节拍位；生成镜在 music 时钟下会被舞蹈镜校验拒绝，
              // 不靠此兜底冒充编排（单 cue 无 accent）。
              beats: beats.length > 0 ? beats : [{
                kind: "action",
                cue: {
                  atBeat: 0, beats: 1, name: scene.title, accent: "flow",
                  body: ["gaze"], direction: "in-place", description: scene.title,
                },
                ...(scene.subtitle ? { subtitle: scene.subtitle } : {}),
              }],
            };
          }),
        }],
      }],
    }],
  });
}
export const explainerToScriptIr = (script: ExplainerScript): Result<ScriptIr> =>
  scenesToScriptIr(script.scenes);
export const generatedToScriptIr = (script: GeneratedScript): Result<ScriptIr> => {
  const clock: MasterClock = script.music?.clock ?? { kind: "narration" };
  return script.scenes.length === 0
    ? ok({
        clock,
        ...(script.verificationShotId !== undefined
          ? { verificationShotId: script.verificationShotId }
          : {}),
        takesPerShot: script.takesPerShot ?? 3,
        episodes: [],
      })
    : scenesToScriptIr(script.scenes, clock, {
        ...(script.verificationShotId !== undefined
          ? { verificationShotId: script.verificationShotId }
          : {}),
        ...(script.takesPerShot !== undefined
          ? { takesPerShot: script.takesPerShot }
          : {}),
      });
};
/** 切片选段 → IR：每条切片一镜（源视频锚点=选段起点），字幕 cues 为节拍。 */
export function clipToScriptIr(script: ClipScript): Result<ScriptIr> {
  return parseScriptIr({
    clock: { kind: "narration" },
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
              : [{
                  kind: "action",
                  cue: {
                    atBeat: 0, beats: 1, name: "选段播放", accent: "flow",
                    body: ["gaze"], direction: "in-place",
                    description: `播放源选段 ${clip.startTicks}-${clip.endTicks} tick`,
                  },
                }],
          })),
        }],
      }],
    }],
  });
}
