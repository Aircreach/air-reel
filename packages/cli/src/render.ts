// render：组合根的渲染管线（CLI render / service RenderPort / 配方共用一份）。
// 动作图执行：render-scene（代码镜头双解释器协商 / 视觉镜头 FFmpeg 混排）
// → concat（拼接 + loudnorm 两遍归一化）→ qa（LUFS 等逐项判定）。
// 二期：多规格 variant、runtime 锁定、提案预览模拟、成本账本记录、进度回调。
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  err,
  hashBytes,
  hashJson,
  ok,
  parseAssetHash,
  ticksPerFrame,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  collectReferencedAssets,
  foldLog,
  isAssetRights,
  flattenScript,
  projectMusicClock,
  projectMusicTrack,
  projectScriptIrOpinion,
  selectedTake,
  projectRuntimeLock,
  projectScenes,
  projectSubtitles,
  projectTimeline,
  projectVariant,
  parseTimeRemap,
  type TimeRemap,
  rebaseCommands,
  zeroCost,
  type AssetReference,
  type CostVector,
  type ProjectState,
} from "@aircreach/air-reel-domain";
import {
  MAX_PLAN_ACTIONS,
  MAX_SCENES_PER_RENDER,
  ProviderRegistry,
  cheapestPolicy,
  estimateCostSafe,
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
import { hyperframesProvider } from "@aircreach/air-reel-providers-hyperframes";
import { remotionProvider } from "@aircreach/air-reel-providers-remotion";
import {
  ffmpegProvider,
  ffmpegVersion,
  loudnormNormalize,
  measureLoudness,
  probe,
  probeDurationSeconds,
  runFfmpeg,
} from "@aircreach/air-reel-providers-ffmpeg";
import type { RenderChannel } from "@aircreach/air-reel-studio";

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
    readonly timeRemap?: TimeRemap;
    readonly sourceClip?: {
      readonly startTicks: number;
      readonly audio: "source" | "silent";
      readonly focusXPermille: number;
      readonly focusYPermille: number;
    };
  };
  readonly canvas: {
    readonly width: number;
    readonly height: number;
    readonly frameRate: { readonly num: number; readonly den: number };
  };
  readonly variant: string | null;
  readonly layout: SceneLayout;
}


const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const numField = (r: Record<string, unknown>, key: string): number | null =>
  typeof r[key] === "number" && Number.isFinite(r[key]) ? r[key] : null;
const strField = (r: Record<string, unknown>, key: string): string | null =>
  typeof r[key] === "string" ? r[key] : null;

/** 动作载荷运行时校验（计划载荷跨缓存/版本边界，不强转冒充形状）。 */
function parseScenePayload(payload: JsonValue): ScenePayload | null {
  if (!isRecord(payload) || !isRecord(payload["scene"]) || !isRecord(payload["canvas"]) ||
      !isRecord(payload["layout"]) || !isRecord(payload["canvas"]["frameRate"])) return null;
  const scene = payload["scene"];
  const canvas = payload["canvas"];
  const frameRate = canvas["frameRate"] as Record<string, unknown>;
  const layoutRaw = payload["layout"];
  const layoutKeys = [
    "titleFontPx", "titlePaddingPx", "barWidthPx", "gapPx",
    "subtitleFontPx", "subtitleBottomPx", "subtitleSidePx",
  ] as const;
  const layout = {} as Record<(typeof layoutKeys)[number], number>;
  for (const key of layoutKeys) {
    const value = numField(layoutRaw, key);
    if (value === null) return null;
    layout[key] = value;
  }
  const id = strField(scene, "id");
  const title = strField(scene, "title");
  const subtitle = strField(scene, "subtitle");
  const durationTicks = numField(scene, "durationTicks");
  const width = numField(canvas, "width");
  const height = numField(canvas, "height");
  const num = numField(frameRate, "num");
  const den = numField(frameRate, "den");
  if (!id || title === null || subtitle === null || durationTicks === null ||
      width === null || height === null || num === null || den === null) return null;
  const narrationAsset = strField(scene, "narrationAsset") ?? undefined;
  const visualAsset = strField(scene, "visualAsset") ?? undefined;
  const visualKindRaw = scene["visualKind"];
  if (visualKindRaw !== undefined && visualKindRaw !== "image" && visualKindRaw !== "video") {
    return null;
  }
  let sourceClip: ScenePayload["scene"]["sourceClip"];
  if (scene["sourceClip"] !== undefined) {
    const c = scene["sourceClip"];
    if (
      !isRecord(c) ||
      typeof c["startTicks"] !== "number" || !Number.isInteger(c["startTicks"]) ||
      (c["startTicks"] as number) < 0 ||
      (c["audio"] !== "source" && c["audio"] !== "silent") ||
      typeof c["focusXPermille"] !== "number" ||
      typeof c["focusYPermille"] !== "number"
    ) return null;
    sourceClip = {
      startTicks: c["startTicks"] as number,
      audio: c["audio"] as "source" | "silent",
      focusXPermille: c["focusXPermille"] as number,
      focusYPermille: c["focusYPermille"] as number,
    };
  }
  let timeRemap: TimeRemap | undefined;
  if (scene["timeRemap"] !== undefined) {
    const parsed = parseTimeRemap(scene["timeRemap"], "scene.timeRemap");
    if (!parsed.ok) return null;
    timeRemap = parsed.value;
  }
  return {
    scene: {
      id, title, subtitle, durationTicks,
      ...(timeRemap ? { timeRemap } : {}),
      ...(narrationAsset ? { narrationAsset } : {}),
      ...(visualAsset ? { visualAsset } : {}),
      ...(visualKindRaw ? { visualKind: visualKindRaw } : {}),
      ...(sourceClip ? { sourceClip } : {}),
    },
    canvas: { width, height, frameRate: { num, den } },
    variant: typeof payload["variant"] === "string" ? payload["variant"] : null,
    layout,
  };
}

function parseConcatPayload(
  payload: JsonValue,
): {
  totalDurationTicks: number;
  loudness: LoudnessTarget;
  musicTrack?: { assetHash: string; offsetTicks: number; gainPermille: number };
} | null {
  if (!isRecord(payload) || !isRecord(payload["loudness"])) return null;
  const totalDurationTicks = numField(payload, "totalDurationTicks");
  const integratedLufsX100 = numField(payload["loudness"], "integratedLufsX100");
  const truePeakMaxDbX100 = numField(payload["loudness"], "truePeakMaxDbX100");
  if (totalDurationTicks === null || integratedLufsX100 === null || truePeakMaxDbX100 === null) {
    return null;
  }
  let musicTrack: { assetHash: string; offsetTicks: number; gainPermille: number } | undefined;
  if (payload["musicTrack"] !== undefined) {
    const m = payload["musicTrack"];
    if (!isRecord(m) || typeof m["assetHash"] !== "string" ||
        typeof m["offsetTicks"] !== "number" || typeof m["gainPermille"] !== "number") {
      return null;
    }
    musicTrack = {
      assetHash: m["assetHash"], offsetTicks: m["offsetTicks"],
      gainPermille: m["gainPermille"],
    };
  }
  return {
    totalDurationTicks,
    loudness: { integratedLufsX100, truePeakMaxDbX100 },
    ...(musicTrack ? { musicTrack } : {}),
  };
}

/** 动作结果 blob 字段校验（runner 已验形状，消费处再验关键字段）。 */
const blobField = (value: JsonValue | undefined): string | null =>
  isRecord(value) && typeof value["blob"] === "string" ? value["blob"] : null;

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

/**
 * 代码镜头 Provider 注册表（组合根唯一组装点，ADR-016）：只注册
 * contract 列表，执行经契约 execute 口；新 Provider 在此加一行。
 */
const codeSceneProviders: readonly ProviderContract[] = [
  hyperframesProvider,
  remotionProvider,
];

/** 视觉镜头 Provider 注册表：同上，visual-scene 变体经同一协商管线。 */
const visualSceneProviders: readonly ProviderContract[] = [ffmpegProvider];

/**
 * Studio 通道列表（注册表驱动，ADR-016）：id 从注册 contract 派生，
 * 显示名/短许可说明是组合根的呈现命名（新通道未登记呈现名时回退
 * id + contract 许可 note，自动出现在 Studio，不改 studio 代码）。
 * studio 包只收数据，不 import providers-*。
 */
const channelPresentation: Readonly<
  Record<string, { readonly label: string; readonly licenseNote: string }>
> = {
  hyperframes: { label: "HyperFrames", licenseNote: "Apache-2.0" },
  remotion: {
    label: "Remotion",
    licenseNote: "受限许可：个人/≤3人/非营利免费",
  },
};
export const studioRenderChannels: readonly RenderChannel[] = codeSceneProviders.map(
  (provider) => ({
    id: provider.id,
    label: channelPresentation[provider.id]?.label ?? provider.id,
    licenseNote:
      channelPresentation[provider.id]?.licenseNote ?? provider.caps.license.note,
  }),
);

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
  const scenes = timeline.value.clips.map((clip) => clip.scene);
  const references = collectReferencedAssets(state.value, scenes);
  if (!references.ok) return references;
  const referencedHashes = [...new Set(references.value.map((r) => r.hash))];
  const assetByHash = new Map(assets.value.map((a) => [a.hash, a]));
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
    silent: loudness.value.silent,
    frameRate: spec.value.canvas.frameRate,
    // cues 只含非空字幕（投影层执法），数 cue 即实查覆盖。
    subtitleCueCount: cues.value.filter((c) => c.text.trim() !== "").length,
    subtitledSceneCount: scenes.filter((s) => s.subtitle.trim() !== "").length,
    emptySubtitleSceneIds: scenes.filter((s) => s.subtitle.trim() === "").map((s) => s.id),
    sceneCount: timeline.value.clips.length,
    // 出处判定集 = 场景实际引用集（登记表里未被引用的素材不误杀，
    // 被引用但未登记/出处不全如实计缺）。
    referencedWithProvenance: referencedHashes.filter((hash) => {
      const asset = assetByHash.get(hash);
      return (
        asset !== undefined &&
        asset.provenance.source.trim() !== "" &&
        asset.provenance.license.trim() !== "" &&
        isAssetRights(asset.provenance.rights)
      );
    }).length,
    referencedCount: referencedHashes.length,
  });
}

/**
 * 渲染硬门（渲染前全量校验，任一不过拒绝且给出路，不产假成片）：
 * 1. 配音失效（narrationStale）场景拒绝；
 * 2. 有 generation 意图但无 visualAsset（未履约）拒绝；
 * 3. 场景实际引用素材（visual/narration/keyframe/角色参考）逐项
 *    必须 ∈ 本项目登记表且 blob 存在（不分 rightsRequirement）；
 * 4. rightsRequirement=commercial-confirmed 时任一引用素材 rights
 *    非 commercial-confirmed 拒绝并列出；
 * 5. 配音音频时长超场景时长（一帧容差外）拒绝（ffprobe 实测）。
 */
export async function checkRenderGate(
  store: FileStore,
  bus: CommandBus,
  id: ProjectId,
  state: ProjectState,
  variant: string | null,
  rightsRequirement: RightsRequirement,
): Promise<Result<readonly AssetReference[]>> {
  const scenesResult = projectScenes(state, variant);
  if (!scenesResult.ok) return scenesResult;
  const scenes = scenesResult.value;
  const stale = scenes.filter((s) => s.narrationStale === true);
  if (stale.length > 0) {
    return err({
      kind: "conflict",
      message:
        `拒绝渲染：场景 ${stale.map((s) => s.id).join(", ")} 配音已失效（narrationStale）；` +
        `请重配音或改回原配音文本后再渲染`,
    });
  }
  const unfulfilled = scenes.filter((s) => s.generation && !s.visualAsset);
  if (unfulfilled.length > 0) {
    return err({
      kind: "conflict",
      message:
        `拒绝渲染：场景 ${unfulfilled.map((s) => s.id).join(", ")} 有 generation 意图但未履约` +
        `（无 visualAsset，awaiting 状态不产假成片）；请先完成生成履约并回填，或移除 generation 规格`,
    });
  }
  // 未挑片门（ADR-024）：已有候选集但未选中拒绝；scriptIr 生成镜
  // 须有选中 take 且场景 visualAsset 与选中素材一致（手工回填
  // 单抽素材冒充成品在此拒绝）。
  const takeSets = await store.readTakeSets(id);
  if (!takeSets.ok) return takeSets;
  const unselected = takeSets.value.filter(
    (set) => set.takes.length > 0 && set.selectedTakeId === null,
  );
  if (unselected.length > 0) {
    return err({
      kind: "conflict",
      message:
        `拒绝渲染：镜头 ${unselected.map((s) => s.shotId).join(", ")} 未挑片` +
        `（候选 ${unselected.map((s) => s.takes.length).join("/")} 条，selectedTakeId=null）；` +
        `请 continuity_record 判定后 take_select 选中再渲染，不静默用首条冒充成品`,
    });
  }
  const script = projectScriptIrOpinion(state);
  if (!script.ok) return script;
  if (script.value) {
    const mismatched: string[] = [];
    for (const flat of flattenScript(script.value)) {
      if (flat.shot.visual.kind !== "generation") continue;
      const set = takeSets.value.find((s) => s.shotId === flat.shot.id);
      const selected = set ? selectedTake(set) : null;
      const members = scenes.filter(
        (scene) => scene.id === flat.shot.id || scene.generation?.groupId === flat.shot.id,
      );
      if (members.length === 0) continue;
      if (!selected || members.some((m) => m.visualAsset !== selected.assetHash)) {
        mismatched.push(flat.shot.id);
      }
    }
    if (mismatched.length > 0) {
      return err({
        kind: "conflict",
        message:
          `拒绝渲染：生成镜 ${mismatched.join(", ")} 无选中 take 或场景素材与选中 take 不一致；` +
          `请经多候选生成+QA+take_select 挑片回填后渲染（ADR-024）`,
      });
    }
  }
  const references = collectReferencedAssets(state, scenes);
  if (!references.ok) return references;
  const assets = await bus.assets(id);
  if (!assets.ok) return assets;
  const assetByHash = new Map(assets.value.map((a) => [a.hash, a]));
  const describe = (r: AssetReference): string => `${r.hash}（场景 ${r.sceneId}/${r.role}）`;
  const unregistered = references.value.filter((r) => !assetByHash.has(r.hash));
  if (unregistered.length > 0) {
    return err({
      kind: "validation",
      message:
        `拒绝渲染：引用素材未登记出处: ${unregistered.map(describe).join("; ")}；` +
        `请先登记素材（出处/许可/权利状态）或移除引用`,
    });
  }
  const blobMissing: AssetReference[] = [];
  for (const hash of new Set(references.value.map((r) => r.hash))) {
    try {
      await access(store.blobPath(hash));
    } catch {
      blobMissing.push(...references.value.filter((r) => r.hash === hash));
    }
  }
  if (blobMissing.length > 0) {
    return err({
      kind: "not-found",
      message:
        `拒绝渲染：引用素材 blob 缺失: ${blobMissing.map(describe).join("; ")}；` +
        `请重新导入/交付该素材后再渲染`,
    });
  }
  if (rightsRequirement === "commercial-confirmed") {
    const bad = references.value.filter(
      (r) => assetByHash.get(r.hash)?.provenance.rights !== "commercial-confirmed",
    );
    if (bad.length > 0) {
      return err({
        kind: "capability",
        message:
          `拒绝渲染（rightsRequirement=commercial-confirmed）：引用素材权利未确认: ` +
          bad
            .map((r) => `${describe(r)} rights=${assetByHash.get(r.hash)?.provenance.rights}`)
            .join("; ") +
          `；请换用权利已确认素材、确认权利后重新登记，或以 rightsRequirement=any 渲染（非商用）`,
      });
    }
  }
  const spec = projectVariant(state, variant);
  if (!spec.ok) return spec;
  const tolerance = ticksPerFrame(spec.value.canvas.frameRate);
  for (const scene of scenes) {
    if (!scene.narrationAsset) continue;
    const seconds = await probeDurationSeconds(store.blobPath(scene.narrationAsset));
    if (!seconds.ok) return seconds;
    const audioTicks = Math.ceil(seconds.value * 120000);
    if (audioTicks > scene.durationTicks + tolerance) {
      return err({
        kind: "conflict",
        message:
          `拒绝渲染：场景 ${scene.id} 配音时长 ${audioTicks} ticks 超场景时长 ` +
          `${scene.durationTicks} ticks（一帧容差 ${tolerance}）；` +
          `请延长场景时长、裁剪配音或重配音后再渲染`,
      });
    }
  }
  // 选段越界硬门：sourceClip 起点+场景时长不得超源素材实测时长
  // （一帧容差）；循环补足不许掩盖选段越界。
  for (const scene of scenes) {
    if (!scene.sourceClip || !scene.visualAsset) continue;
    const seconds = await probeDurationSeconds(store.blobPath(scene.visualAsset));
    if (!seconds.ok) return seconds;
    const sourceTicks = Math.round(seconds.value * 120000);
    if (scene.sourceClip.startTicks + scene.durationTicks > sourceTicks + tolerance) {
      return err({
        kind: "validation",
        message:
          `拒绝渲染：场景 ${scene.id} 选段 ${scene.sourceClip.startTicks}..` +
          `${scene.sourceClip.startTicks + scene.durationTicks} 越出源素材时长 ${sourceTicks} ticks；` +
          `请收紧选段或换源素材`,
      });
    }
  }
  // 音乐主时钟硬门（ADR-019）：声明 musicClock 必须有音乐轨且轨长
  // 覆盖全片（偏移后），无轨不静默出静音片。
  const musicClock = projectMusicClock(state);
  if (!musicClock.ok) return musicClock;
  const musicTrack = projectMusicTrack(state);
  if (!musicTrack.ok) return musicTrack;
  if (musicClock.value && !musicTrack.value) {
    return err({
      kind: "conflict",
      message:
        `拒绝渲染：项目声明音乐主时钟（${musicClock.value.bpm} BPM）但无音乐轨；` +
        `请经 music_track_put 交付音乐轨（出处/权利登记）后再渲染，不出静音片冒充成品`,
    });
  }
  if (musicTrack.value) {
    if (musicClock.value && musicTrack.value.bpm !== musicClock.value.bpm) {
      return err({
        kind: "conflict",
        message:
          `拒绝渲染：音乐轨 BPM ${musicTrack.value.bpm} 与主时钟 ${musicClock.value.bpm} 不一致；` +
          `请交付同 BPM 轨或改主时钟意见`,
      });
    }
    const seconds = await probeDurationSeconds(store.blobPath(musicTrack.value.assetHash));
    if (!seconds.ok) return seconds;
    const trackTicks = Math.round(seconds.value * 120000);
    const totalTicks = scenes.reduce((a, sc) => a + sc.durationTicks, 0);
    if (musicTrack.value.offsetTicks + totalTicks > trackTicks + tolerance) {
      return err({
        kind: "validation",
        message:
          `拒绝渲染：音乐轨时长 ${trackTicks} ticks 不足覆盖偏移 ${musicTrack.value.offsetTicks}` +
          ` + 全片 ${totalTicks} ticks；请交付更长轨或调整偏移`,
      });
    }
  }
  return ok(references.value);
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
  const gate = await checkRenderGate(store, bus, id, state, variant, rightsRequirement);
  if (!gate.ok) return gate;
  const referencedCount = new Set(gate.value.map((r) => r.hash)).size;

  const lock = projectRuntimeLock(state);
  if (!lock.ok) return lock;
  if (lock.value && options.providerId && lock.value !== options.providerId) {
    return err({
      kind: "conflict",
      message: `项目 runtime 已锁定 ${lock.value}，与指定 Provider ${options.providerId} 冲突`,
    });
  }
  const lockedProviderId = lock.value ?? options.providerId ?? null;

  // 注册即运行时校验契约形状（validateProviderContract），坏契约不进管线。
  const registry = new ProviderRegistry();
  for (const provider of [...codeSceneProviders, ...visualSceneProviders]) {
    const registered = registry.register(provider);
    if (!registered.ok) return registered;
  }
  if (timeline.value.clips.length > MAX_SCENES_PER_RENDER) {
    return err({
      kind: "capability",
      message:
        `场景数 ${timeline.value.clips.length} 超单次渲染上限 ${MAX_SCENES_PER_RENDER}` +
        `（动作上限 ${MAX_PLAN_ACTIONS} = 场景 + concat + qa）；` +
        `出路：拆分项目分段渲染，或合并短场景后再渲`,
    });
  }
  const request = {
    mediaKind: "code-scene" as const,
    width: spec.value.canvas.width,
    height: spec.value.canvas.height,
    durationTicks: timeline.value.totalDuration,
    rightsRequirement,
    licenseRequirement,
  };
  const negotiation = negotiate(request, codeSceneProviders, renderPolicy);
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
  // 视觉镜头同一协商管线（ADR-016）：素材权利已由渲染硬门逐项查
  // （checkRenderGate），故协商 rightsRequirement=any 不重复误杀；
  // licenseRequirement 透传——permissive-only 时 copyleft 的 ffmpeg
  // 通道被硬过滤，含视觉镜头的项目明确拒绝，不静默改走别的实现。
  const visualRequest = {
    mediaKind: "visual-scene" as const,
    width: spec.value.canvas.width,
    height: spec.value.canvas.height,
    durationTicks: timeline.value.totalDuration,
    rightsRequirement: "any" as const,
    licenseRequirement,
  };
  const visualNegotiation = negotiate(visualRequest, visualSceneProviders, renderPolicy);
  const feasibleVisual = visualNegotiation.feasible;
  const hasVisualScene = timeline.value.clips.some((clip) => clip.scene.visualAsset);
  if (hasVisualScene && feasibleVisual.length === 0) {
    return err({
      kind: "provider",
      message:
        `拒绝渲染：项目含视觉镜头但无可行 visual-scene Provider` +
        `（licenseRequirement=${licenseRequirement}）: ` +
        visualNegotiation.rejected
          .map((r) => `${r.provider.id}(${r.reason})`)
          .join("; ") +
        `；出路：以 licenseRequirement=any 渲染，或移除视觉素材改用代码镜头`,
    });
  }
  const host = new PluginHost();
  // 能力最小发放：只发 Provider 声明的 capabilities 本身，不全量发放。
  for (const provider of [...feasible, ...feasibleVisual]) {
    host.grant(provider.id, [...provider.capabilities]);
    const context = host.contextFor(provider);
    if (!context.ok) return context;
  }

  const ffmpeg = await ffmpegVersion();
  if (!ffmpeg.ok) return ffmpeg;
  const plan = planProject(state, {
    providerId: chosen.id,
    // 可行集版本指纹汇总：任一通道升级都失效镜头缓存（降级执行者也在内）。
    providerFingerprint: feasible.map((p) => `${p.id}@${p.version}`).join(","),
    ffmpegVersion: ffmpeg.value,
    loudnessTarget,
    variant,
  });
  if (!plan.ok) return plan;
  // workDir 按 job 隔离（cli 层随机段）：同项目并行渲染互不串扰文件。
  const workDir = join(store.root, "work", id, variant ?? "base", randomUUID());
  await mkdir(workDir, { recursive: true });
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
  }): Promise<Result<void>> =>
    store.appendLedger(id, {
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

  const handlers: Record<string, ActionHandler> = {
    "render-scene": async (action, ctx) => {
      const payload = parseScenePayload(action.payload);
      if (!payload) {
        return err({ kind: "validation", message: `render-scene 载荷形状不合法: ${action.id}` });
      }
      const scene = payload.scene;
      const started = Date.now();
      let silentBytes: Uint8Array;
      let actualProviderId = chosen.id;
      if (scene.visualAsset && scene.visualKind) {
        const hash = parseAssetHash(scene.visualAsset);
        if (!hash.ok) return hash;
        // 视觉镜头经同一协商/降级管线调契约 execute（ADR-016），
        // 不直调 Provider 内部函数；账本 id 用契约 id。
        const outcome = await executeWithFallback(
          { ...visualRequest, durationTicks: scene.durationTicks },
          {
            kind: "visual-scene",
            input: {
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
              ...(scene.timeRemap ? { timeRemap: scene.timeRemap } : {}),
              ...(scene.sourceClip
                ? {
                    trimStartTicks: scene.sourceClip.startTicks,
                    focusXPermille: scene.sourceClip.focusXPermille,
                    focusYPermille: scene.sourceClip.focusYPermille,
                  }
                : {}),
              signal: ctx.signal,
            },
          },
          feasibleVisual,
          renderPolicy,
        );
        if (!outcome.ok) {
          const recorded = await recordLedger({
            actionKind: "render-scene",
            providerId:
              [...new Set(outcome.attempts.map((a) => a.providerId))].join(",") ||
              ffmpegProvider.id,
            sceneId: scene.id,
            estimate: estimateCostSafe(ffmpegProvider, {
              mediaKind: "visual-scene", sceneId: scene.id,
              durationTicks: scene.durationTicks,
              width: payload.canvas.width,
              height: payload.canvas.height,
            }).cost,
            actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
            outcome: "failed",
            detail: JSON.stringify(outcome.attempts),
          });
          if (!recorded.ok) {
            return err({
              kind: "io",
              message: `账本记录失败: ${recorded.error.message}（原始渲染失败: ${JSON.stringify(outcome.attempts)}）`,
            });
          }
          return err({
            kind: "provider",
            message: `全部 Provider 失败: ${JSON.stringify(outcome.attempts)}`,
          });
        }
        actualProviderId = outcome.result.providerId;
        silentBytes = outcome.result.value.bytes;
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
          { kind: "code-scene", input, workDir, signal: ctx.signal },
          feasible,
          renderPolicy,
        );
        if (!outcome.ok) {
          const recorded = await recordLedger({
            actionKind: "render-scene",
            // 实际尝试过的通道汇总，不报协商首选冒充执行者。
            providerId: [...new Set(outcome.attempts.map((a) => a.providerId))].join(",") || chosen.id,
            sceneId: scene.id,
            estimate: estimateCostSafe(chosen, {
              mediaKind: "code-scene", sceneId: scene.id,
              durationTicks: scene.durationTicks,
              width: payload.canvas.width,
              height: payload.canvas.height,
            }).cost,
            actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
            outcome: "failed",
            detail: JSON.stringify(outcome.attempts),
          });
          if (!recorded.ok) return recorded;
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
        silentBytes = outcome.result.value.bytes;
      }
      const silentPath = join(workDir, `${scene.id}-silent.mp4`);
      const muxedPath = join(workDir, `${scene.id}-muxed.mp4`);
      await writeFile(silentPath, silentBytes);
      const seconds = (scene.durationTicks / 120000).toFixed(6);
      const sourceAudioPath =
        scene.sourceClip?.audio === "source" && scene.visualAsset
          ? store.blobPath(
              (() => {
                const h = parseAssetHash(scene.visualAsset as string);
                if (!h.ok) throw new Error(h.error.message);
                return h.value;
              })(),
            )
          : null;
      const muxArgs = sourceAudioPath
        ? [
            "-i", silentPath,
            "-ss", ((scene.sourceClip?.startTicks ?? 0) / 120000).toFixed(6),
            "-i", sourceAudioPath,
            "-filter_complex", `[1:a]apad,atrim=0:${seconds},aresample=48000[a]`,
            "-map", "0:v", "-map", "[a]",
          ]
        : scene.narrationAsset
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
      const estimateProvider =
        [...feasible, ...feasibleVisual].find((p) => p.id === actualProviderId) ?? chosen;
      const recorded = await recordLedger({
        actionKind: "render-scene",
        providerId: actualProviderId,
        sceneId: scene.id,
        estimate: estimateCostSafe(estimateProvider, {
          mediaKind: scene.visualAsset ? "visual-scene" : "code-scene",
          sceneId: scene.id,
          durationTicks: scene.durationTicks,
          width: payload.canvas.width,
          height: payload.canvas.height,
        }).cost,
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
      if (!recorded.ok) return recorded;
      // 缓存值记录实际 providerId：缓存命中时如实上报执行者。
      return ok({ blob: hash.value, sceneId: scene.id, providerId: actualProviderId });
    },
    concat: async (action, ctx) => {
      const started = Date.now();
      const inputs: string[] = [];
      for (const dep of action.dependsOn) {
        const hash = parseAssetHash(blobField(ctx.results.get(dep)));
        if (!hash.ok) return hash;
        inputs.push(store.blobPath(hash.value));
      }
      const rawPath = join(workDir, "concat-raw.mp4");
      const outPath = join(workDir, "concat.mp4");
      const payload = parseConcatPayload(action.payload);
      if (!payload) {
        return err({ kind: "validation", message: "concat 载荷形状不合法" });
      }
      const seconds = (payload.totalDurationTicks / 120000).toFixed(6);
      const musicInput = payload.musicTrack
        ? (() => {
            const h = parseAssetHash(payload.musicTrack.assetHash);
            if (!h.ok) throw new Error(h.error.message);
            return store.blobPath(h.value);
          })()
        : null;
      const musicIndex = inputs.length;
      const filter = musicInput && payload.musicTrack
        ? inputs.map((_, i) => `[${i}:v][${i}:a]`).join("") +
          `concat=n=${inputs.length}:v=1:a=1[v][a0];` +
          `[${musicIndex}:a]atrim=start=${(payload.musicTrack.offsetTicks / 120000).toFixed(6)},` +
          `asetpts=PTS-STARTPTS,apad,atrim=0:${seconds},aresample=48000,` +
          `volume=${(payload.musicTrack.gainPermille / 1000).toFixed(3)}[mus];` +
          `[a0]apad,atrim=0:${seconds}[a1];` +
          `[a1][mus]amix=inputs=2:duration=first:normalize=0[a]`
        : inputs.map((_, i) => `[${i}:v][${i}:a]`).join("") +
          `concat=n=${inputs.length}:v=1:a=1[v][a0];[a0]apad,atrim=0:${seconds}[a]`;
      const totalFrames = Math.round(
        (payload.totalDurationTicks * spec.value.canvas.frameRate.num) /
          (120000 * spec.value.canvas.frameRate.den),
      );
      const concatenated = await runFfmpeg(
        [
          ...inputs.flatMap((p) => ["-i", p]),
          ...(musicInput ? ["-i", musicInput] : []),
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
      const recorded = await recordLedger({
        actionKind: "concat",
        providerId: ffmpegProvider.id,
        estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 7000 },
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
      if (!recorded.ok) return recorded;
      return ok({
        blob: hash.value,
        loudnessBefore: {
          integratedLufsX100: measured.value.integratedLufsX100,
          truePeakDbX100: measured.value.truePeakDbX100,
          silent: measured.value.silent,
        },
      });
    },
    qa: async (_action, ctx) => {
      const started = Date.now();
      const hash = parseAssetHash(blobField(ctx.results.get("concat" as Action["id"])));
      if (!hash.ok) return hash;
      const file = store.blobPath(hash.value);
      const measurements = await measureProject(bus, id, file, loudnessTarget, variant, state);
      if (!measurements.ok) return measurements;
      const verdicts = judgeAll(measurements.value);
      const recorded = await recordLedger({
        actionKind: "qa",
        providerId: ffmpegProvider.id,
        estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 1000 },
        actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Date.now() - started },
        outcome: "succeeded",
      });
      if (!recorded.ok) return recorded;
      return ok({
        pass: verdicts.every((v) => v.pass),
        verdicts: verdicts.map((v) => ({ ...v })),
        loudness: {
          integratedLufsX100: measurements.value.integratedLufsX100,
          truePeakDbX100: measurements.value.truePeakDbX100,
          silent: measurements.value.silent,
          targetLufsX100: loudnessTarget.integratedLufsX100,
          targetTruePeakMaxDbX100: loudnessTarget.truePeakMaxDbX100,
        },
        assets: referencedCount,
        referencedAssets: referencedCount,
        scenes: timeline.value.clips.length,
        variant,
        canvas: { width: spec.value.canvas.width, height: spec.value.canvas.height },
        layout: { ...layout },
      });
    },
  };

  const report = await runPlan(plan.value, handlers, store, {
    concurrency: 2,
    maxActions: MAX_PLAN_ACTIONS,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onProgress
      ? {
          onProgress: (p) =>
            options.onProgress?.({ done: p.done, total: p.total, current: p.current }),
        }
      : {}),
  });
  if (!report.ok) return report;
  // 逐场景实际执行 Provider（执行/缓存命中同一来源：动作结果值）。
  const sceneProviders: { sceneId: string; providerId: string }[] = [];
  for (const clip of timeline.value.clips) {
    const result = report.value.results.get(`render:${clip.scene.id}` as Action["id"]);
    const resultProviderId = isRecord(result) ? result["providerId"] : undefined;
    if (typeof resultProviderId !== "string" || resultProviderId === "") {
      return err({
        kind: "validation",
        message: `场景 ${clip.scene.id} 渲染结果缺实际 providerId（旧缓存？请清缓存后重渲）`,
      });
    }
    sceneProviders.push({ sceneId: clip.scene.id, providerId: resultProviderId });
  }
  const providerSummary = [...new Set(sceneProviders.map((s) => s.providerId))].join(",");
  for (const actionId of report.value.cached) {
    const action = plan.value.actions.find((a) => a.id === actionId);
    const cachedRaw = report.value.results.get(actionId);
    const cachedResult = isRecord(cachedRaw) ? cachedRaw : undefined;
    const recorded = await recordLedger({
      actionKind: action?.kind ?? "unknown",
      // 缓存账本记实际执行者：render-scene 取缓存值，concat/qa 为 ffmpeg 契约 id。
      providerId:
        action?.kind === "render-scene" && typeof cachedResult?.["providerId"] === "string"
          ? cachedResult["providerId"]
          : ffmpegProvider.id,
      ...(typeof cachedResult?.["sceneId"] === "string"
        ? { sceneId: cachedResult["sceneId"] }
        : {}),
      estimate: zeroCost,
      actual: zeroCost,
      outcome: "cached",
      detail: `cache hit ${actionId}`,
    });
    if (!recorded.ok) return recorded;
  }
  const concatHash = parseAssetHash(
    blobField(report.value.results.get("concat" as Action["id"])),
  );
  if (!concatHash.ok) return concatHash;
  const finalBytes = await store.readBlob(concatHash.value);
  if (!finalBytes.ok) return finalBytes;
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, finalBytes.value);
  const qaRaw = report.value.results.get("qa" as Action["id"]);
  if (!isRecord(qaRaw) || typeof qaRaw["pass"] !== "boolean" || !Array.isArray(qaRaw["verdicts"])) {
    return err({ kind: "validation", message: "qa 动作结果形状不合法（缓存损坏？重渲）" });
  }
  const verdicts: QaVerdict[] = [];
  for (const v of qaRaw["verdicts"]) {
    if (
      !isRecord(v) ||
      typeof v["checkId"] !== "string" || typeof v["pass"] !== "boolean" ||
      typeof v["detail"] !== "string" || typeof v["measured"] !== "string" ||
      typeof v["threshold"] !== "string"
    ) {
      return err({ kind: "validation", message: "qa verdict 形状不合法（缓存损坏？重渲）" });
    }
    verdicts.push({
      checkId: v["checkId"], pass: v["pass"], detail: v["detail"],
      measured: v["measured"], threshold: v["threshold"],
    });
  }
  const qaActionResult = { ...qaRaw, pass: qaRaw["pass"], verdicts };
  // QA 报告 provider 用实际执行汇总（缓存 qa 结果不携带协商首选）。
  const qaResult = {
    ...qaActionResult,
    providerId: providerSummary,
    sceneProviders,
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
    qaVerdicts: JSON.parse(JSON.stringify(qaResult)) as JsonValue,
    verdicts: qaResult.verdicts,
    executed: report.value.executed,
    cached: report.value.cached,
    finalHash: hashBytes(finalBytes.value),
    durationTicks: timeline.value.totalDuration,
    providerId: providerSummary,
    sceneProviders,
    variant,
  });
}
