// render：组合根的渲染管线（CLI render / service RenderPort / 配方共用一份）。
// 动作图执行：render-scene（代码镜头双解释器协商 / 视觉镜头 FFmpeg 混排）
// → concat（拼接 + loudnorm 两遍归一化）→ qa（LUFS 等逐项判定）。
// 二期：多规格 variant、runtime 锁定、提案预览模拟、成本账本记录、进度回调。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  err,
  hashBytes,
  hashJson,
  ok,
  parseAssetHash,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  foldLog,
  projectRuntimeLock,
  projectSubtitles,
  projectTimeline,
  projectVariant,
  rebaseCommands,
  zeroCost,
  type CostVector,
  type ProjectState,
} from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  cheapestPolicy,
  defaultLoudnessTarget,
  executeWithFallback,
  judgeAll,
  layoutFor,
  negotiate,
  planProject,
  type Action,
  type CodeSceneInput,
  type LicenseRequirement,
  type LoudnessTarget,
  type ProviderContract,
  type QaMeasurements,
  type QaVerdict,
  type RightsRequirement,
  type SceneLayout,
} from "@aircreach/air-reel-engine";
import {
  PluginHost,
  runPlan,
  type ActionHandler,
  type CommandBus,
  type FileStore,
  type RenderOutcome,
} from "@aircreach/air-reel-platform";
import {
  hyperframesProvider,
  renderScene as renderHyperframesScene,
} from "@aircreach/air-reel-providers-hyperframes";
import {
  remotionProvider,
  renderScene as renderRemotionScene,
} from "@aircreach/air-reel-providers-remotion";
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

export interface RenderProjectOptions {
  readonly signal?: AbortSignal;
  readonly loudnessTarget?: LoudnessTarget;
  readonly variant?: string | null;
  readonly providerId?: string;
  readonly proposalId?: ProposalId;
  readonly licenseRequirement?: LicenseRequirement;
  readonly rightsRequirement?: RightsRequirement;
  readonly onProgress?: (progress: {
    readonly done: number;
    readonly total: number;
    readonly current: string;
  }) => void;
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
  readonly variant: string | null;
  readonly layout: SceneLayout;
}

/**
 * 渲染协商策略：最便宜优先，但受限许可通道加惩罚——默认落宽松许可
 * 通道（HyperFrames），Remotion 只在锁定/指定/降级时使用（ADR-012）。
 */
const renderPolicy = {
  name: "cheapest-prefer-permissive",
  score: (cost: CostVector, provider: ProviderContract): number =>
    cheapestPolicy.score(cost, provider) +
    (provider.caps.license.class === "permissive" ? 0 : 1_000_000_000),
};

/** 代码镜头解释器注册表：组合根唯一组装点，新 Provider 在此加一行。 */
const codeSceneRenderers: Readonly<
  Record<
    string,
    {
      readonly contract: ProviderContract;
      readonly render: (
        input: CodeSceneInput,
        options: { readonly workDir: string; readonly signal?: AbortSignal },
      ) => Promise<Result<Uint8Array>>;
    }
  >
> = {
  [hyperframesProvider.id]: {
    contract: hyperframesProvider,
    render: (input, options) => renderHyperframesScene(input, options),
  },
  [remotionProvider.id]: {
    contract: remotionProvider,
    render: (input, options) =>
      renderRemotionScene(input, {
        workDir: options.workDir,
        bundleDir: join(options.workDir, "..", "_remotion-bundle"),
        ...(process.env["AIR_REEL_CHROME_EXECUTABLE"]
          ? { browserExecutable: process.env["AIR_REEL_CHROME_EXECUTABLE"] }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
  },
};

export async function measureProject(
  bus: CommandBus,
  id: ProjectId,
  file: string,
  loudnessTarget: LoudnessTarget,
  variant?: string | null,
  stateOverride?: ProjectState,
): Promise<Result<QaMeasurements>> {
  const state = stateOverride ? ok(stateOverride) : await bus.state(id);
  if (!state.ok) return state;
  const spec = projectVariant(state.value, variant ?? null);
  if (!spec.ok) return spec;
  const timeline = projectTimeline(state.value, variant ?? null);
  if (!timeline.ok) return timeline;
  const cues = projectSubtitles(state.value, variant ?? null);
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
    expectedWidth: spec.value.canvas.width,
    expectedHeight: spec.value.canvas.height,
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
  options: RenderProjectOptions = {},
): Promise<Result<RenderProjectResult>> {
  // 输出路径入口即绝对化：解释器（bundler）可能改变进程 cwd，
  // 相对路径晚解析会漂移到错误目录（实测坑）。
  const outputPath = resolve(output);
  const loudnessTarget = options.loudnessTarget ?? defaultLoudnessTarget;
  const variant = options.variant ?? null;
  const licenseRequirement: LicenseRequirement = options.licenseRequirement ?? "any";
  const rightsRequirement: RightsRequirement = options.rightsRequirement ?? "any";

  let state: ProjectState;
  if (options.proposalId) {
    const proposals = await bus.proposals(id);
    if (!proposals.ok) return proposals;
    const target = proposals.value.find((p) => p.id === options.proposalId);
    if (!target) {
      return err({ kind: "not-found", message: `提案不存在: ${options.proposalId}` });
    }
    const meta = await bus.meta(id);
    if (!meta.ok) return meta;
    const log = await bus.log(id);
    if (!log.ok) return log;
    const simulated = foldLog(meta.value, [
      ...log.value,
      ...rebaseCommands(target.commands, log.value.length),
    ]);
    if (!simulated.ok) {
      return err({
        kind: "conflict",
        message: `提案预览模拟失败（冲突）: ${simulated.error.message}`,
      });
    }
    state = simulated.value;
  } else {
    const stateResult = await bus.state(id);
    if (!stateResult.ok) return stateResult;
    state = stateResult.value;
  }

  const spec = projectVariant(state, variant);
  if (!spec.ok) return spec;
  const timeline = projectTimeline(state, variant);
  if (!timeline.ok) return timeline;

  const lock = projectRuntimeLock(state);
  if (!lock.ok) return lock;
  if (lock.value && options.providerId && lock.value !== options.providerId) {
    return err({
      kind: "conflict",
      message: `项目 runtime 已锁定 ${lock.value}，与指定 Provider ${options.providerId} 冲突`,
    });
  }
  const lockedProviderId = lock.value ?? options.providerId ?? null;

  const registry = new ProviderRegistry();
  for (const entry of Object.values(codeSceneRenderers)) {
    const registered = registry.register(entry.contract);
    if (!registered.ok) return registered;
  }
  const request = {
    mediaKind: "code-scene" as const,
    width: spec.value.canvas.width,
    height: spec.value.canvas.height,
    rightsRequirement,
    licenseRequirement,
  };
  const negotiation = negotiate(request, registry.list(), renderPolicy);
  let feasible = negotiation.feasible;
  if (lockedProviderId) {
    feasible = feasible.filter((p) => p.id === lockedProviderId);
    if (feasible.length === 0) {
      const rejected = negotiation.rejected.find((r) => r.provider.id === lockedProviderId);
      return err({
        kind: "provider",
        message:
          `锁定/指定 Provider ${lockedProviderId} 不可行` +
          (rejected ? `：${rejected.reason}` : "（未注册或不满足 caps）") +
          "；不静默切换通道",
      });
    }
  }
  const chosen = feasible[0];
  if (!chosen) {
    return err({
      kind: "provider",
      message:
        "无可行代码镜头渲染 Provider: " +
        negotiation.rejected.map((r) => `${r.provider.id}(${r.reason})`).join("; "),
    });
  }
  const host = new PluginHost();
  for (const provider of feasible) {
    host.grant(provider.id, [...provider.capabilities]);
    const context = host.contextFor(provider);
    if (!context.ok) return context;
  }

  const plan = planProject(state, { providerId: chosen.id, loudnessTarget, variant });
  if (!plan.ok) return plan;
  const workDir = join(store.root, "work", id, variant ?? "base");
  await mkdir(workDir, { recursive: true });
  const assets = await bus.assets(id);
  if (!assets.ok) return assets;
  const layout = layoutFor(spec.value.canvas, spec.value.subtitle);

  let ledgerSeq = 0;
  const recordLedger = async (entry: {
    readonly actionKind: string;
    readonly providerId: string;
    readonly sceneId?: string;
    readonly estimate: CostVector;
    readonly actual: CostVector;
    readonly outcome: "succeeded" | "failed" | "cached";
    readonly detail?: string;
  }): Promise<void> => {
    await store.appendLedger(id, {
      id: `ledger-${hashJson({
        project: id,
        kind: entry.actionKind,
        scene: entry.sceneId ?? null,
        variant,
        at: Date.now(),
        seq: ledgerSeq++,
        detail: entry.detail ?? null,
        estimate: entry.estimate.wallClockMs,
        actual: entry.actual.wallClockMs,
      }).slice(0, 16)}`,
      actionKind: entry.actionKind,
      providerId: entry.providerId,
      ...(entry.sceneId ? { sceneId: entry.sceneId } : {}),
      ...(variant ? { variant } : {}),
      estimate: entry.estimate,
      actual: entry.actual,
      estimateSource: "provider-estimate",
      outcome: entry.outcome,
      recordedAtMs: Date.now(),
      ...(entry.detail ? { detail: entry.detail } : {}),
    });
  };

  const handlers: Record<string, ActionHandler> = {
    "render-scene": async (action, ctx) => {
      const payload = action.payload as unknown as ScenePayload;
      const scene = payload.scene;
      const started = Date.now();
      let silentBytes: Uint8Array;
      let actualProviderId = chosen.id;
      if (scene.visualAsset && scene.visualKind) {
        actualProviderId = "ffmpeg-visual";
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
            subtitleFontPx: payload.layout.subtitleFontPx,
            subtitleBottomPx: payload.layout.subtitleBottomPx,
          },
          ctx.signal,
        );
        if (!rendered.ok) {
          await recordLedger({
            actionKind: "render-scene",
            providerId: actualProviderId,
            sceneId: scene.id,
            estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 1000 },
            actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
            outcome: "failed",
            detail: rendered.error.message,
          });
          return rendered;
        }
        silentBytes = rendered.value;
      } else {
        const input: CodeSceneInput = {
          sceneId: scene.id,
          title: scene.title,
          subtitle: scene.subtitle,
          durationTicks: scene.durationTicks,
          width: payload.canvas.width,
          height: payload.canvas.height,
          fpsNum: payload.canvas.frameRate.num,
          fpsDen: payload.canvas.frameRate.den,
          layout: payload.layout,
        };
        const outcome = await executeWithFallback(
          request,
          feasible,
          renderPolicy,
          async (provider) => {
            const renderer = codeSceneRenderers[provider.id];
            if (!renderer) {
              return { ok: false as const, error: new Error(`未知渲染 Provider: ${provider.id}`) };
            }
            const r = await renderer.render(input, { workDir, signal: ctx.signal });
            return r.ok
              ? { ok: true as const, value: r.value }
              : { ok: false as const, error: new Error(r.error.message) };
          },
        );
        if (!outcome.ok) {
          await recordLedger({
            actionKind: "render-scene",
            providerId: chosen.id,
            sceneId: scene.id,
            estimate: chosen.estimateCost({
              durationTicks: scene.durationTicks,
              width: payload.canvas.width,
              height: payload.canvas.height,
            }),
            actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
            outcome: "failed",
            detail: JSON.stringify(outcome.attempts),
          });
          return err({
            kind: "provider",
            message: `全部 Provider 失败: ${JSON.stringify(outcome.attempts)}`,
          });
        }
        actualProviderId = outcome.result.providerId;
        if (outcome.result.attempts.length > 1) {
          console.error(
            `Provider 降级记录 ${scene.id}: ${JSON.stringify(outcome.result.attempts)}`,
          );
        }
        silentBytes = outcome.result.value;
      }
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
      if (!hash.ok) return hash;
      const estimateProvider = codeSceneRenderers[actualProviderId]?.contract ?? chosen;
      await recordLedger({
        actionKind: "render-scene",
        providerId: actualProviderId,
        sceneId: scene.id,
        estimate:
          actualProviderId === "ffmpeg-visual"
            ? { currencyMinor: 0, quotaUnits: 0, wallClockMs: 1000 }
            : estimateProvider.estimateCost({
                durationTicks: scene.durationTicks,
                width: payload.canvas.width,
                height: payload.canvas.height,
              }),
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
      return ok({ blob: hash.value, sceneId: scene.id, providerId: actualProviderId });
    },
    concat: async (action, ctx) => {
      const started = Date.now();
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
      const filter =
        inputs.map((_, i) => `[${i}:v][${i}:a]`).join("") +
        `concat=n=${inputs.length}:v=1:a=1[v][a0];[a0]apad,atrim=0:${seconds}[a]`;
      const totalFrames = Math.round(
        (payload.totalDurationTicks * spec.value.canvas.frameRate.num) /
          (120000 * spec.value.canvas.frameRate.den),
      );
      const concatenated = await runFfmpeg(
        [
          ...inputs.flatMap((p) => ["-i", p]),
          "-filter_complex", filter,
          "-map", "[v]", "-map", "[a]",
          "-c:v", "libx264", "-pix_fmt", "yuv420p",
          "-r", `${spec.value.canvas.frameRate.num}/${spec.value.canvas.frameRate.den}`,
          "-frames:v", String(totalFrames),
          "-c:a", "aac", "-t", seconds, rawPath,
        ],
        ctx.signal,
      );
      if (!concatenated.ok) return concatenated;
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
      if (!hash.ok) return hash;
      await recordLedger({
        actionKind: "concat",
        providerId: "ffmpeg",
        estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 7000 },
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
      return ok({
        blob: hash.value,
        loudnessBefore: {
          integratedLufsX100: measured.value.integratedLufsX100,
          truePeakDbX100: measured.value.truePeakDbX100,
        },
      });
    },
    qa: async (_action, ctx) => {
      const started = Date.now();
      const concat = ctx.results.get("concat" as Action["id"]) as { blob: string };
      const hash = parseAssetHash(concat.blob);
      if (!hash.ok) return hash;
      const file = store.blobPath(hash.value);
      const measurements = await measureProject(bus, id, file, loudnessTarget, variant, state);
      if (!measurements.ok) return measurements;
      const verdicts = judgeAll(measurements.value);
      await recordLedger({
        actionKind: "qa",
        providerId: "ffmpeg",
        estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 1000 },
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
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
        variant,
        providerId: chosen.id,
        canvas: { width: spec.value.canvas.width, height: spec.value.canvas.height },
        layout: { ...layout },
      } as unknown as JsonValue);
    },
  };

  const report = await runPlan(plan.value, handlers, store, {
    concurrency: 2,
    maxActions: 100,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onProgress
      ? {
          onProgress: (p) =>
            options.onProgress?.({ done: p.done, total: p.total, current: p.current }),
        }
      : {}),
  });
  if (!report.ok) return report;
  for (const actionId of report.value.cached) {
    const action = plan.value.actions.find((a) => a.id === actionId);
    await recordLedger({
      actionKind: action?.kind ?? "unknown",
      providerId: chosen.id,
      estimate: zeroCost,
      actual: zeroCost,
      outcome: "cached",
      detail: `cache hit ${actionId}`,
    });
  }
  const concat = report.value.results.get("concat" as Action["id"]) as { blob: string };
  const concatHash = parseAssetHash(concat.blob);
  if (!concatHash.ok) return concatHash;
  const finalBytes = await store.readBlob(concatHash.value);
  if (!finalBytes.ok) return finalBytes;
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, finalBytes.value);
  const qaResult = report.value.results.get("qa" as Action["id"]) as unknown as {
    pass: boolean;
    verdicts: QaVerdict[];
  };
  const qaPath = `${outputPath}.qa.json`;
  await writeFile(qaPath, JSON.stringify(qaResult, null, 2));
  const contactSheetPath = `${outputPath}.contact.jpg`;
  const sceneCount = timeline.value.clips.length;
  const totalSeconds = timeline.value.totalDuration / 120000;
  const cols = Math.min(3, sceneCount);
  const rows = Math.ceil(sceneCount / cols);
  const thumbWidth = 426;
  const thumbHeight = Math.max(
    120,
    Math.round((thumbWidth * spec.value.canvas.height) / spec.value.canvas.width),
  );
  await runFfmpeg([
    "-i", outputPath,
    "-vf",
    `fps=${(sceneCount / totalSeconds).toFixed(4)},scale=${thumbWidth}:${thumbHeight},tile=${cols}x${rows}`,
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
    providerId: chosen.id,
    variant,
  });
}
