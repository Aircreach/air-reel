// render：组合根的渲染管线（CLI render 与 service RenderPort 共用一份）。
// 动作图执行：render-scene（代码镜头 HyperFrames / 视觉镜头 FFmpeg 混排）
// → concat（拼接 + loudnorm 两遍归一化）→ qa（LUFS 等逐项判定）。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  err,
  hashBytes,
  ok,
  parseAssetHash,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  projectSubtitles,
  projectTimeline,
  type ProjectState,
} from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  cheapestPolicy,
  defaultLoudnessTarget,
  executeWithFallback,
  judgeAll,
  negotiate,
  planProject,
  type Action,
  type LoudnessTarget,
  type QaMeasurements,
  type QaVerdict,
} from "@aircreach/air-reel-engine";
import {
  PluginHost,
  runPlan,
  type ActionHandler,
  type CommandBus,
  type FileStore,
  type RenderOutcome,
} from "@aircreach/air-reel-platform";
import { hyperframesProvider, renderScene } from "@aircreach/air-reel-providers-hyperframes";
import {
  loudnormNormalize,
  measureLoudness,
  probe,
  renderVisualScene,
  runFfmpeg,
} from "./ffmpeg.js";

export interface RenderProjectResult extends RenderOutcome {
  readonly qaPath: string;
  readonly contactSheetPath: string;
  readonly verdicts: readonly QaVerdict[];
}

interface ScenePayload {
  readonly scene: {
    readonly id: string;
    readonly title: string;
    readonly subtitle: string;
    readonly durationTicks: number;
    readonly narrationAsset?: string;
    readonly visualAsset?: string;
    readonly visualKind?: "image" | "video";
  };
  readonly canvas: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly num: number; readonly den: number };
  };
}

export async function measureProject(
  bus: CommandBus,
  id: ProjectId,
  file: string,
  loudnessTarget: LoudnessTarget,
): Promise<Result<QaMeasurements>> {
  const state = await bus.state(id);
  if (!state.ok) return state;
  const timeline = projectTimeline(state.value);
  if (!timeline.ok) return timeline;
  const cues = projectSubtitles(state.value);
  if (!cues.ok) return cues;
  const assets = await bus.assets(id);
  if (!assets.ok) return assets;
  const probed = await probe(file);
  if (!probed.ok) return probed;
  const loudness = await measureLoudness(file, loudnessTarget);
  if (!loudness.ok) return loudness;
  return ok({
    durationTicks: Math.round(probed.value.durationSeconds * 120000),
    expectedDurationTicks: timeline.value.totalDuration,
    width: probed.value.width,
    height: probed.value.height,
    expectedWidth: state.value.meta.canvas.width,
    expectedHeight: state.value.meta.canvas.height,
    integratedLufsX100: loudness.value.integratedLufsX100,
    truePeakDbX100: loudness.value.truePeakDbX100,
    loudnessTarget,
    subtitleCueCount: cues.value.length,
    sceneCount: timeline.value.clips.length,
    assetsWithProvenance: assets.value.filter(
      (a) => a.provenance.source && a.provenance.license,
    ).length,
    assetCount: assets.value.length,
  });
}

export async function renderProject(
  store: FileStore,
  bus: CommandBus,
  id: ProjectId,
  output: string,
  options: {
    readonly signal?: AbortSignal;
    readonly loudnessTarget?: LoudnessTarget;
  } = {},
): Promise<Result<RenderProjectResult>> {
  const loudnessTarget = options.loudnessTarget ?? defaultLoudnessTarget;
  const stateResult = await bus.state(id);
  if (!stateResult.ok) return stateResult;
  const state: ProjectState = stateResult.value;
  const timeline = projectTimeline(state);
  if (!timeline.ok) return timeline;

  // 协商选代码镜头 Provider（机制+策略），host 发放能力后才可运行。
  const registry = new ProviderRegistry();
  const registered = registry.register(hyperframesProvider);
  if (!registered.ok) return registered;
  const negotiation = negotiate(
    {
      mediaKind: "code-scene",
      width: state.meta.canvas.width,
      height: state.meta.canvas.height,
      rightsRequirement: "any",
    },
    registry.list(),
    cheapestPolicy,
  );
  if (!negotiation.chosen) {
    return err({ kind: "provider", message: "无可行代码镜头渲染 Provider" });
  }
  const host = new PluginHost();
  host.grant(hyperframesProvider.id, [...hyperframesProvider.capabilities]);
  const context = host.contextFor(hyperframesProvider);
  if (!context.ok) return context;

  const plan = planProject(state, { providerId: hyperframesProvider.id, loudnessTarget });
  if (!plan.ok) return plan;
  const workDir = join(store.root, "work", id);
  await mkdir(workDir, { recursive: true });
  const assets = await bus.assets(id);
  if (!assets.ok) return assets;

  const handlers: Record<string, ActionHandler> = {
    "render-scene": async (action, ctx) => {
      const payload = action.payload as unknown as ScenePayload;
      const scene = payload.scene;
      let silentBytes: Uint8Array;
      if (scene.visualAsset && scene.visualKind) {
        // 视觉镜头：图片/视频素材 + 字幕烧录（FFmpeg），与代码镜头混排同管线。
        const hash = parseAssetHash(scene.visualAsset);
        if (!hash.ok) return hash;
        const rendered = await renderVisualScene(
          {
            assetPath: store.blobPath(hash.value),
            visualKind: scene.visualKind,
            subtitle: scene.subtitle,
            durationTicks: scene.durationTicks,
            width: payload.canvas.width,
            height: payload.canvas.height,
            fpsNum: payload.canvas.frameRate.num,
            fpsDen: payload.canvas.frameRate.den,
            workDir,
            sceneId: scene.id,
          },
          ctx.signal,
        );
        if (!rendered.ok) return rendered;
        silentBytes = rendered.value;
      } else {
        // 代码镜头：经协商+降级执行，失败自动切备选并留痕。
        const outcome = await executeWithFallback(
          {
            mediaKind: "code-scene",
            width: payload.canvas.width,
            height: payload.canvas.height,
            rightsRequirement: "any",
          },
          registry.list(),
          cheapestPolicy,
          async (provider) => {
            if (provider.id !== hyperframesProvider.id) {
              return {
                ok: false as const,
                error: new Error(`未知渲染 Provider: ${provider.id}`),
              };
            }
            const r = await renderScene(
              {
                sceneId: scene.id,
                title: scene.title,
                subtitle: scene.subtitle,
                durationTicks: scene.durationTicks,
                width: payload.canvas.width,
                height: payload.canvas.height,
                fpsNum: payload.canvas.frameRate.num,
                fpsDen: payload.canvas.frameRate.den,
              },
              { workDir, signal: ctx.signal },
            );
            return r.ok
              ? { ok: true as const, value: r.value }
              : { ok: false as const, error: new Error(r.error.message) };
          },
        );
        if (!outcome.ok) {
          return err({
            kind: "provider",
            message: `全部 Provider 失败: ${JSON.stringify(outcome.attempts)}`,
          });
        }
        if (outcome.result.attempts.length > 1) {
          console.error(
            `Provider 降级记录 ${scene.id}: ${JSON.stringify(outcome.result.attempts)}`,
          );
        }
        silentBytes = outcome.result.value;
      }
      // mux：配音补静音/裁到镜头时长；无配音补静音轨，保证 concat 音轨齐全。
      const silentPath = join(workDir, `${scene.id}-silent.mp4`);
      const muxedPath = join(workDir, `${scene.id}-muxed.mp4`);
      await writeFile(silentPath, silentBytes);
      const seconds = (scene.durationTicks / 120000).toFixed(6);
      const muxArgs = scene.narrationAsset
        ? [
            "-i", silentPath,
            "-i", store.blobPath(
              (() => {
                const h = parseAssetHash(scene.narrationAsset as string);
                if (!h.ok) throw new Error(h.error.message);
                return h.value;
              })(),
            ),
            "-filter_complex", `[1:a]apad,atrim=0:${seconds},aresample=48000[a]`,
            "-map", "0:v", "-map", "[a]",
          ]
        : [
            "-i", silentPath,
            "-f", "lavfi", "-t", seconds, "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-map", "0:v", "-map", "1:a",
          ];
      const mux = await runFfmpeg(
        [...muxArgs, "-c:v", "copy", "-c:a", "aac", "-t", seconds, muxedPath],
        ctx.signal,
      );
      if (!mux.ok) return mux;
      const hash = await store.putBlob(await readFile(muxedPath));
      return hash.ok ? ok({ blob: hash.value, sceneId: scene.id }) : hash;
    },
    concat: async (action, ctx) => {
      const inputs: string[] = [];
      for (const dep of action.dependsOn) {
        const result = ctx.results.get(dep) as { blob: string };
        const hash = parseAssetHash(result.blob);
        if (!hash.ok) return hash;
        inputs.push(store.blobPath(hash.value));
      }
      const rawPath = join(workDir, "concat-raw.mp4");
      const outPath = join(workDir, "concat.mp4");
      const payload = action.payload as unknown as {
        totalDurationTicks: number;
        loudness: LoudnessTarget;
      };
      const seconds = (payload.totalDurationTicks / 120000).toFixed(6);
      // 重编码拼接并精确裁到时间轴总时长：concat copy 会带入 AAC priming 漂移。
      const filter =
        inputs.map((_, i) => `[${i}:v][${i}:a]`).join("") +
        `concat=n=${inputs.length}:v=1:a=1[v][a0];[a0]apad,atrim=0:${seconds}[a]`;
      const totalFrames = Math.round(
        (payload.totalDurationTicks * state.meta.canvas.frameRate.num) /
          (120000 * state.meta.canvas.frameRate.den),
      );
      const concatenated = await runFfmpeg(
        [
          ...inputs.flatMap((p) => ["-i", p]),
          "-filter_complex", filter,
          "-map", "[v]", "-map", "[a]",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-r", `${state.meta.canvas.frameRate.num}/${state.meta.canvas.frameRate.den}`,
          "-frames:v", String(totalFrames),
          "-c:a", "aac", "-t", seconds, rawPath,
        ],
        ctx.signal,
      );
      if (!concatenated.ok) return concatenated;
      // loudnorm 两遍：测量 → 归一化到目标 LUFS（QA 再独立测量判定）。
      const measured = await measureLoudness(rawPath, payload.loudness, ctx.signal);
      if (!measured.ok) return measured;
      const normalized = await loudnormNormalize(
        rawPath,
        outPath,
        payload.loudness,
        measured.value,
        ctx.signal,
        payload.totalDurationTicks / 120000,
      );
      if (!normalized.ok) return normalized;
      const hash = await store.putBlob(await readFile(outPath));
      return hash.ok
        ? ok({
            blob: hash.value,
            loudnessBefore: {
              integratedLufsX100: measured.value.integratedLufsX100,
              truePeakDbX100: measured.value.truePeakDbX100,
            },
          })
        : hash;
    },
    qa: async (_action, ctx) => {
      const concat = ctx.results.get("concat" as Action["id"]) as { blob: string };
      const hash = parseAssetHash(concat.blob);
      if (!hash.ok) return hash;
      const file = store.blobPath(hash.value);
      const measurements = await measureProject(bus, id, file, loudnessTarget);
      if (!measurements.ok) return measurements;
      const verdicts = judgeAll(measurements.value);
      return ok({
        pass: verdicts.every((v) => v.pass),
        verdicts: verdicts.map((v) => ({ ...v })),
        loudness: {
          integratedLufsX100: measurements.value.integratedLufsX100,
          truePeakDbX100: measurements.value.truePeakDbX100,
          targetLufsX100: loudnessTarget.integratedLufsX100,
          targetTruePeakMaxDbX100: loudnessTarget.truePeakMaxDbX100,
        },
        assets: assets.value.length,
        scenes: timeline.value.clips.length,
      } as unknown as JsonValue);
    },
  };

  const report = await runPlan(plan.value, handlers, store, {
    concurrency: 2,
    maxActions: 100,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!report.ok) return report;
  const concat = report.value.results.get("concat" as Action["id"]) as { blob: string };
  const concatHash = parseAssetHash(concat.blob);
  if (!concatHash.ok) return concatHash;
  const finalBytes = await store.readBlob(concatHash.value);
  if (!finalBytes.ok) return finalBytes;
  const outputPath = resolve(output);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, finalBytes.value);
  const qaResult = report.value.results.get("qa" as Action["id"]) as unknown as {
    pass: boolean;
    verdicts: QaVerdict[];
  };
  const qaPath = `${outputPath}.qa.json`;
  await writeFile(qaPath, JSON.stringify(qaResult, null, 2));
  // 联系表：抽帧拼图，QA 一等公民（docs/07）。
  const contactSheetPath = `${outputPath}.contact.jpg`;
  const sceneCount = timeline.value.clips.length;
  const totalSeconds = timeline.value.totalDuration / 120000;
  const cols = Math.min(3, sceneCount);
  const rows = Math.ceil(sceneCount / cols);
  await runFfmpeg([
    "-i", outputPath,
    "-vf", `fps=${(sceneCount / totalSeconds).toFixed(4)},scale=426:240,tile=${cols}x${rows}`,
    "-frames:v", "1", contactSheetPath,
  ]);
  return ok({
    outputPath,
    qaPath,
    contactSheetPath,
    qaPass: qaResult.pass,
    qaVerdicts: qaResult as unknown as JsonValue,
    verdicts: qaResult.verdicts,
    executed: report.value.executed,
    cached: report.value.cached,
    finalHash: hashBytes(finalBytes.value),
    durationTicks: timeline.value.totalDuration,
  });
}
