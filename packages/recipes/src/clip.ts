// clip 切片配方：导入已有长视频 → tick 精确选段 → 每条切片一个
// variant（裁切/竖屏重构图焦点/字幕安全区）→ 字幕外挂 cues 对齐分段
// 或无字幕模式 → 标题代码镜头可选 → QA（ADR-017）。
// 配方是组合不是新原语：源素材内容寻址单 blob 共享（多切片不重复
// 存储）、variant.scenes 意见覆盖结构、sourceClip 场景选段、渲染走
// 注入端口同一动作图；改一段只失效该 variant 子图。
// 诚实边界：不做 ASR——字幕只认脚本给的外挂 cues（源时间轴 tick
// 对齐）或明确无字幕，报告 subtitleSource 如实标注。
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  err,
  frameRate,
  hashJson,
  isIdString,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  ticksPerFrame,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  isAssetRights,
  stateHash,
  type AssetRights,
  type Command,
  type Layer,
  type ProjectMeta,
} from "@aircreach/air-reel-domain";
import {
  MAX_SCENES_PER_RENDER,
  type LicenseRequirement,
  type RightsRequirement,
} from "@aircreach/air-reel-engine";
import {
  validateOutputName,
  type CommandBus,
  type FileStore,
  type RenderOutcome,
} from "@aircreach/air-reel-platform";
import {
  parseExplainerScript,
  readContainedRecipeFile,
  type ExplainerVariant,
  type RecipeRenderOptions,
} from "./explainer.js";
import { clipToScriptIr } from "./ir-entry.js";

export interface ClipSource {
  readonly file: string;
  readonly source: string;
  readonly license: string;
  /** 权利声明必填（不缺省猜测）：缺失解析期拒绝。 */
  readonly rights: AssetRights;
  readonly generator?: string;
  readonly prompt?: string;
}
export interface ClipCue {
  /** 源时间轴 tick（与选段同一坐标系），须落在选段内。 */
  readonly startTicks: number;
  readonly endTicks: number;
  readonly text: string;
}
export type ClipSubtitles =
  | { readonly kind: "none" }
  | { readonly kind: "cues"; readonly cues: readonly ClipCue[] };
export interface ClipSegment {
  readonly id: string;
  readonly startTicks: number;
  readonly endTicks: number;
  readonly audio: "source" | "silent";
  readonly focusXPermille: number;
  readonly focusYPermille: number;
  /** 本条规格（画布+字幕安全区）；省略用脚本 canvas + 默认安全区。 */
  readonly variant?: ExplainerVariant;
  readonly titleScene?: {
    readonly title: string;
    readonly subtitle: string;
    readonly durationTicks: number;
  };
  readonly subtitles: ClipSubtitles;
}
export interface ClipScript {
  readonly projectId: string;
  readonly title: string;
  readonly seed: string;
  readonly canvas?: {
    readonly width: number;
    readonly height: number;
    readonly fpsNum: number;
    readonly fpsDen: number;
  };
  readonly rightsRequirement?: RightsRequirement;
  readonly licenseRequirement?: LicenseRequirement;
  readonly providerId?: string;
  readonly budget?: {
    readonly currencyMinor?: number;
    readonly quotaUnits?: number;
    readonly wallClockMs?: number;
  };
  readonly source: ClipSource;
  readonly clips: readonly ClipSegment[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });
const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
const isPermille = (v: unknown): v is number => isNonNegInt(v) && v <= 1000;

/**
 * 切片脚本跨边界运行时解析：权利声明缺失、选段非法（end<=start、
 * 非帧网格对齐）、cues 越段/重叠/乱序、重复切片 id、单条场景数
 * 超渲染上限，全部解析期拒绝（源时长越界在导入探针后拒绝）。
 */
export function parseClipScript(raw: unknown): Result<ClipScript> {
  if (!isRecord(raw)) return bad("script 必须是对象");
  for (const key of ["projectId", "title", "seed"] as const) {
    if (typeof raw[key] !== "string" || raw[key] === "") {
      return bad(`script.${key} 必须是非空字符串`);
    }
  }
  const rights = raw["rightsRequirement"];
  if (rights !== undefined && rights !== "any" && rights !== "commercial-confirmed") {
    return bad("script.rightsRequirement 不合法");
  }
  const licenseReq = raw["licenseRequirement"];
  if (licenseReq !== undefined && licenseReq !== "any" && licenseReq !== "permissive-only") {
    return bad("script.licenseRequirement 不合法");
  }
  let canvas: ClipScript["canvas"];
  if (raw["canvas"] !== undefined) {
    const c = raw["canvas"];
    if (
      !isRecord(c) ||
      typeof c["width"] !== "number" || typeof c["height"] !== "number" ||
      typeof c["fpsNum"] !== "number" || typeof c["fpsDen"] !== "number"
    ) {
      return bad("script.canvas 形状不合法");
    }
    canvas = { width: c["width"], height: c["height"], fpsNum: c["fpsNum"], fpsDen: c["fpsDen"] };
  }
  const canvasSpec = canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 };
  const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
  if (!rate.ok) return rate;
  const perFrame = ticksPerFrame(rate.value);
  // budget 数值校验借讲解配方解析器（同一口径，不复制第二份）。
  const shared = parseExplainerScript({
    projectId: raw["projectId"],
    title: raw["title"],
    seed: raw["seed"],
    ...(canvas ? { canvas } : {}),
    ...(raw["budget"] !== undefined ? { budget: raw["budget"] } : {}),
    scenes: [{ id: "s", title: "t", subtitle: "s", narration: "n" }],
  });
  if (!shared.ok) return shared;

  const sourceRaw = raw["source"];
  if (!isRecord(sourceRaw)) return bad("script.source 必须是对象（导入长视频素材）");
  for (const key of ["file", "source", "license"] as const) {
    if (typeof sourceRaw[key] !== "string" || sourceRaw[key] === "") {
      return bad(`script.source.${key} 必须是非空字符串（出处即数据，铁律 9）`);
    }
  }
  if (!isAssetRights(sourceRaw["rights"])) {
    return bad(
      "script.source.rights 必填且须为 commercial-confirmed|unconfirmed|unknown" +
        "（权利声明不缺省猜测，缺失拒绝导入）",
    );
  }
  const source: ClipSource = {
    file: sourceRaw["file"] as string,
    source: sourceRaw["source"] as string,
    license: sourceRaw["license"] as string,
    rights: sourceRaw["rights"],
    ...(typeof sourceRaw["generator"] === "string" && sourceRaw["generator"] !== ""
      ? { generator: sourceRaw["generator"] }
      : {}),
    ...(typeof sourceRaw["prompt"] === "string" && sourceRaw["prompt"] !== ""
      ? { prompt: sourceRaw["prompt"] }
      : {}),
  };

  if (!Array.isArray(raw["clips"]) || raw["clips"].length === 0) {
    return bad("script.clips 必须是非空数组（一条源视频出多条切片）");
  }
  const clips: ClipSegment[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw["clips"].entries()) {
    const where = `clips[${i}]`;
    if (!isRecord(item)) return bad(`${where} 必须是对象`);
    if (!isIdString(item["id"])) return bad(`${where}.id 不合法（ID 规则，兼作 variant 名）`);
    const id = item["id"] as string;
    if (seen.has(id)) return bad(`切片 id 重复: ${id}`);
    seen.add(id);
    const start = item["startTicks"];
    const end = item["endTicks"];
    if (!isNonNegInt(start) || !isNonNegInt(end) || end <= start) {
      return bad(`${where} 选段须 0<=startTicks<endTicks 整数 tick（得到 ${String(start)}..${String(end)}）`);
    }
    if (start % perFrame !== 0 || end % perFrame !== 0) {
      return bad(
        `${where} 选段边界须帧网格对齐（每帧 ${perFrame} tick @${canvasSpec.fpsNum}/${canvasSpec.fpsDen}fps，` +
          `tick 精确裁切不落半帧）`,
      );
    }
    const audio = item["audio"] ?? "source";
    if (audio !== "source" && audio !== "silent") {
      return bad(`${where}.audio 必须是 source|silent`);
    }
    const focusX = item["focusXPermille"] ?? 500;
    const focusY = item["focusYPermille"] ?? 500;
    if (!isPermille(focusX) || !isPermille(focusY)) {
      return bad(`${where}.focusX/YPermille 须为 0..1000 整数千分比`);
    }
    let variant: ExplainerVariant | undefined;
    if (item["variant"] !== undefined) {
      const v = parseExplainerScript({
        projectId: "p", title: "t", seed: "s",
        variants: [{ ...(item["variant"] as Record<string, unknown>), name: id }],
        scenes: [{ id: "s", title: "t", subtitle: "s", narration: "n" }],
      });
      if (!v.ok) return bad(`${where}.variant 不合法: ${v.error.message}`);
      variant = v.value.variants?.[0];
    }
    let titleScene: ClipSegment["titleScene"];
    if (item["titleScene"] !== undefined && item["titleScene"] !== null) {
      const ts = item["titleScene"];
      if (
        !isRecord(ts) || typeof ts["title"] !== "string" || ts["title"] === "" ||
        typeof ts["subtitle"] !== "string" ||
        !isNonNegInt(ts["durationTicks"]) || (ts["durationTicks"] as number) === 0 ||
        (ts["durationTicks"] as number) % perFrame !== 0
      ) {
        return bad(`${where}.titleScene 须含非空 title、subtitle 与帧对齐正整数 durationTicks`);
      }
      titleScene = {
        title: ts["title"],
        subtitle: ts["subtitle"],
        durationTicks: ts["durationTicks"] as number,
      };
    }
    const subtitles = parseSubtitles(item["subtitles"], where, start, end, perFrame);
    if (!subtitles.ok) return subtitles;
    const sceneCount =
      (titleScene ? 1 : 0) +
      (subtitles.value.kind === "cues" ? subtitles.value.cues.length * 2 + 1 : 1);
    if (sceneCount > MAX_SCENES_PER_RENDER) {
      return bad(
        `${where} 分段场景约 ${sceneCount} 超单次渲染上限 ${MAX_SCENES_PER_RENDER}` +
          `（cues 过密）；出路：合并短 cue 或拆切片`,
      );
    }
    clips.push({
      id,
      startTicks: start,
      endTicks: end,
      audio,
      focusXPermille: focusX,
      focusYPermille: focusY,
      ...(variant ? { variant } : {}),
      ...(titleScene ? { titleScene } : {}),
      subtitles: subtitles.value,
    });
  }
  if (
    raw["providerId"] !== undefined &&
    (typeof raw["providerId"] !== "string" || raw["providerId"] === "")
  ) {
    return bad("script.providerId 必须是非空字符串");
  }
  return ok({
    projectId: raw["projectId"] as string,
    title: raw["title"] as string,
    seed: raw["seed"] as string,
    ...(canvas ? { canvas } : {}),
    ...(rights !== undefined ? { rightsRequirement: rights } : {}),
    ...(licenseReq !== undefined ? { licenseRequirement: licenseReq } : {}),
    ...(typeof raw["providerId"] === "string" ? { providerId: raw["providerId"] } : {}),
    ...(shared.value.budget ? { budget: shared.value.budget } : {}),
    source,
    clips,
  });
}

function parseSubtitles(
  raw: unknown,
  where: string,
  segStart: number,
  segEnd: number,
  perFrame: number,
): Result<ClipSubtitles> {
  if (raw === undefined) return ok({ kind: "none" });
  if (!isRecord(raw)) return bad(`${where}.subtitles 必须是对象`);
  if (raw["kind"] === "none") return ok({ kind: "none" });
  if (raw["kind"] !== "cues") {
    return bad(`${where}.subtitles.kind 必须是 cues|none（不做 ASR，无外挂字幕请显式 none）`);
  }
  if (!Array.isArray(raw["cues"]) || raw["cues"].length === 0) {
    return bad(`${where}.subtitles.cues 必须是非空数组（无字幕用 kind=none）`);
  }
  const cues: ClipCue[] = [];
  let prevEnd = segStart;
  for (const [i, item] of raw["cues"].entries()) {
    const cueWhere = `${where}.subtitles.cues[${i}]`;
    if (!isRecord(item)) return bad(`${cueWhere} 必须是对象`);
    const start = item["startTicks"];
    const end = item["endTicks"];
    if (!isNonNegInt(start) || !isNonNegInt(end) || end <= start) {
      return bad(`${cueWhere} 须 startTicks<endTicks 整数 tick`);
    }
    if (start % perFrame !== 0 || end % perFrame !== 0) {
      return bad(`${cueWhere} 边界须帧网格对齐（每帧 ${perFrame} tick）`);
    }
    if (start < segStart || end > segEnd) {
      return bad(
        `${cueWhere} 字幕段 ${start}..${end} 越出选段 ${segStart}..${segEnd}` +
          `（外挂字幕按源时间轴对齐，越段拒绝不截断伪造）`,
      );
    }
    if (start < prevEnd) {
      return bad(`${cueWhere} 与上一条字幕重叠或乱序（须按源时间单调不重叠）`);
    }
    if (typeof item["text"] !== "string" || item["text"].trim() === "") {
      return bad(`${cueWhere}.text 必须是非空字符串`);
    }
    cues.push({ startTicks: start, endTicks: end, text: item["text"] });
    prevEnd = end;
  }
  return ok({ kind: "cues", cues });
}

export interface ClipPorts {
  readonly render: (
    projectId: ProjectId,
    outputName: string,
    options: RecipeRenderOptions,
  ) => Promise<Result<RenderOutcome>>;
  /** 源视频时长探测（秒，边界浮点，配方立即量化到 tick 做越界判定）。 */
  readonly probeDurationSeconds: (path: string) => Promise<Result<number>>;
  readonly now?: () => number;
}

export interface ClipReport {
  readonly project: string;
  readonly revision: number;
  readonly stateHash: string;
  readonly sourceAsset: string;
  readonly sourceDurationTicks: number;
  readonly sourceRights: AssetRights;
  readonly clips: readonly {
    readonly id: string;
    readonly variant: string;
    readonly startTicks: number;
    readonly endTicks: number;
    readonly durationTicks: number;
    readonly subtitleSource: "external-cues" | "none";
    readonly cueCount: number;
    readonly outputPath: string;
    readonly qaPass: boolean;
    readonly providerId: string;
    readonly executed: readonly string[];
    readonly cached: readonly string[];
    readonly finalHash: string;
  }[];
}

export interface RunClipOptions {
  readonly baseDir?: string;
  readonly author?: string;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: string, detail: string) => void;
}

const VIDEO_MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};
const DEFAULT_SUBTITLE_SAFE_AREA = {
  bottomPermille: 140,
  sidePermille: 80,
  fontPermille: 28,
} as const;

/** 一条切片 → variant 场景意见（标题代码镜头 + 按 cue 分段的源片段）。 */
export function clipScenes(
  clip: ClipSegment,
  sourceAsset: string,
): readonly JsonValue[] {
  const scenes: JsonValue[] = [];
  if (clip.titleScene) {
    scenes.push({
      id: `${clip.id}-title`,
      title: clip.titleScene.title,
      subtitle: clip.titleScene.subtitle,
      narration: "",
      durationTicks: clip.titleScene.durationTicks,
    });
  }
  const segments: { start: number; end: number; text: string }[] = [];
  if (clip.subtitles.kind === "none") {
    segments.push({ start: clip.startTicks, end: clip.endTicks, text: "" });
  } else {
    let cursor = clip.startTicks;
    for (const cue of clip.subtitles.cues) {
      if (cue.startTicks > cursor) {
        segments.push({ start: cursor, end: cue.startTicks, text: "" });
      }
      segments.push({ start: cue.startTicks, end: cue.endTicks, text: cue.text });
      cursor = cue.endTicks;
    }
    if (cursor < clip.endTicks) {
      segments.push({ start: cursor, end: clip.endTicks, text: "" });
    }
  }
  for (const [index, segment] of segments.entries()) {
    scenes.push({
      id: `${clip.id}-seg-${index + 1}`,
      title: clip.id,
      subtitle: segment.text,
      narration: segment.text,
      durationTicks: segment.end - segment.start,
      visualAsset: sourceAsset,
      visualKind: "video",
      sourceClip: {
        startTicks: segment.start,
        audio: clip.audio,
        focusXPermille: clip.focusXPermille,
        focusYPermille: clip.focusYPermille,
      },
    });
  }
  return scenes;
}

export async function runClipRecipe(
  store: FileStore,
  bus: CommandBus,
  script: ClipScript,
  ports: ClipPorts,
  options: RunClipOptions = {},
): Promise<Result<ClipReport>> {
  const now = ports.now ?? (() => Date.now());
  const author = options.author ?? "recipe";
  const stage = (s: string, detail: string): void => options.onStage?.(s, detail);
  const ir = clipToScriptIr(script);
  if (!ir.ok) return ir;
  const projectId = parseProjectId(script.projectId);
  if (!projectId.ok) return projectId;
  const seed = parseSeed(script.seed);
  if (!seed.ok) return seed;
  const canvasSpec = script.canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 };
  const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
  if (!rate.ok) return rate;
  const rightsRequirement: RightsRequirement = script.rightsRequirement ?? "any";
  const licenseRequirement: LicenseRequirement = script.licenseRequirement ?? "any";
  // 权利门前置：商用要求下源素材权利未确认在导入/渲染花费前拒绝
  // （渲染硬门还会逐引用复查，双防线）。
  if (rightsRequirement === "commercial-confirmed" && script.source.rights !== "commercial-confirmed") {
    return err({
      kind: "capability",
      message:
        `拒绝切片（rightsRequirement=commercial-confirmed）：源素材 rights=${script.source.rights}` +
        ` 未确认可商用；请确认权利后改声明，或以 rightsRequirement=any 运行（非商用）`,
    });
  }
  const meta: ProjectMeta = {
    id: projectId.value,
    title: script.title,
    seed: seed.value,
    canvas: { width: canvasSpec.width, height: canvasSpec.height, frameRate: rate.value },
  };
  const created = await bus.createProject(meta);
  if (!created.ok) return created;

  stage("import", script.source.file);
  const loaded = await readContainedRecipeFile(
    options.baseDir ?? process.cwd(),
    script.source.file,
    VIDEO_MEDIA_TYPES,
  );
  if (!loaded.ok) return loaded;
  const sourceHash = await store.putBlob(loaded.value.bytes);
  if (!sourceHash.ok) return sourceHash;
  const registered = await bus.registerAsset(meta.id, {
    hash: sourceHash.value,
    mediaType: loaded.value.mediaType,
    byteLength: loaded.value.bytes.length,
    provenance: {
      source: script.source.source,
      license: script.source.license,
      rights: script.source.rights,
      ...(script.source.generator ? { generator: script.source.generator } : {}),
      ...(script.source.prompt ? { prompt: script.source.prompt } : {}),
      cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    },
  });
  if (!registered.ok) return registered;
  const durationSeconds = await ports.probeDurationSeconds(store.blobPath(sourceHash.value));
  if (!durationSeconds.ok) return durationSeconds;
  const sourceDurationTicks = Math.round(durationSeconds.value * 120000);
  const perFrame = ticksPerFrame(rate.value);
  for (const clip of script.clips) {
    if (clip.endTicks > sourceDurationTicks + perFrame) {
      return err({
        kind: "validation",
        message:
          `切片 ${clip.id} 选段 ${clip.startTicks}..${clip.endTicks} 越出源视频时长 ` +
          `${sourceDurationTicks} ticks（探针实测）；请收紧选段或换源素材`,
      });
    }
  }
  const importLedger = await store.appendLedger(meta.id, {
    id: `ledger-${hashJson({ project: meta.id, kind: "clip-import", asset: sourceHash.value }).slice(0, 16)}`,
    actionKind: "clip-import",
    providerId: "clip-recipe",
    estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    estimateSource: "provider-estimate",
    outcome: "succeeded",
    recordedAtMs: now(),
    detail: JSON.stringify({
      sourceAsset: sourceHash.value,
      sourceDurationTicks,
      clips: script.clips.map((c) => c.id),
    }),
  });
  if (!importLedger.ok) return importLedger;

  const dispatchLayer = async (
    layerIdRaw: string,
    strength: number,
    scope: string,
    opinions: Readonly<Record<string, JsonValue>>,
    reason: string,
  ): Promise<Result<number>> => {
    const state = await bus.state(meta.id);
    if (!state.ok) return state;
    const layerId = parseLayerId(layerIdRaw);
    if (!layerId.ok) return layerId;
    const layer: Layer = { id: layerId.value, strength, scope, author, locksScope: false, opinions };
    const command: Command = {
      id: `cmd-${layerIdRaw}` as Command["id"],
      expectedRevision: state.value.revision,
      author,
      reason,
      scope,
      reversibility: "reversible",
      body: { kind: "add-layer", layer },
    };
    const next = await bus.dispatch(meta.id, command);
    return next.ok ? ok(next.value.revision) : next;
  };

  // 基础规格场景 = 第一条切片同源；每条切片以 variant 派生渲染
  // （variant.scenes 覆盖结构、variant.canvas/subtitle 定规格与安全区）。
  stage("storyboard", `${script.clips.length} 条切片 variant`);
  const first = script.clips[0] as ClipSegment;
  const structure = await dispatchLayer(
    "structure", 10, "structure",
    { scenes: [...clipScenes(first, sourceHash.value)] },
    "切片配方基础结构（第一条切片同源）",
  );
  if (!structure.ok) return structure;
  const variantOpinions: Record<string, JsonValue> = {};
  for (const clip of script.clips) {
    variantOpinions[`variant.${clip.id}.canvas`] = clip.variant
      ? { width: clip.variant.width, height: clip.variant.height }
      : { width: canvasSpec.width, height: canvasSpec.height };
    variantOpinions[`variant.${clip.id}.subtitle`] = clip.variant
      ? { ...clip.variant.subtitle }
      : { ...DEFAULT_SUBTITLE_SAFE_AREA };
    variantOpinions[`variant.${clip.id}.scenes`] = [...clipScenes(clip, sourceHash.value)];
  }
  const variants = await dispatchLayer(
    "clip-variants", 15, "variants", variantOpinions,
    "切片配方多条派生意见（每条一个 variant，共享源素材）",
  );
  if (!variants.ok) return variants;
  const configOpinions: Record<string, JsonValue> = {};
  if (script.providerId) configOpinions["runtime"] = { providerId: script.providerId };
  if (script.budget) configOpinions["budget"] = { ...script.budget };
  if (Object.keys(configOpinions).length > 0) {
    const config = await dispatchLayer(
      "config", 20, "config", configOpinions, "切片配方 runtime 锁定/预算意见",
    );
    if (!config.ok) return config;
  }

  const renders: ClipReport["clips"][number][] = [];
  for (const clip of script.clips) {
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "配方运行已取消" });
    }
    stage("render", clip.id);
    const outputName = validateOutputName(`${clip.id}.mp4`);
    if (!outputName.ok) return outputName;
    const outcome = await ports.render(meta.id, outputName.value, {
      variant: clip.id,
      ...(script.providerId ? { providerId: script.providerId } : {}),
      licenseRequirement,
      rightsRequirement,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!outcome.ok) return outcome;
    renders.push({
      id: clip.id,
      variant: clip.id,
      startTicks: clip.startTicks,
      endTicks: clip.endTicks,
      durationTicks:
        clip.endTicks - clip.startTicks + (clip.titleScene?.durationTicks ?? 0),
      subtitleSource: clip.subtitles.kind === "cues" ? "external-cues" : "none",
      cueCount: clip.subtitles.kind === "cues" ? clip.subtitles.cues.length : 0,
      outputPath: outcome.value.outputPath,
      qaPass: outcome.value.qaPass,
      providerId: outcome.value.providerId,
      executed: outcome.value.executed,
      cached: outcome.value.cached,
      finalHash: outcome.value.finalHash,
    });
  }
  const state = await bus.state(meta.id);
  if (!state.ok) return state;
  stage("qa", renders.every((r) => r.qaPass) ? "QA 全过" : "QA 有不通过项");
  stage("done", meta.id);
  return ok({
    project: meta.id,
    revision: state.value.revision,
    stateHash: stateHash(state.value),
    sourceAsset: sourceHash.value,
    sourceDurationTicks,
    sourceRights: script.source.rights,
    clips: renders,
  });
}

export async function runClipFromFile(
  store: FileStore,
  bus: CommandBus,
  scriptPath: string,
  ports: ClipPorts,
  options: RunClipOptions = {},
): Promise<Result<ClipReport>> {
  const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
  const script = parseClipScript(raw);
  if (!script.ok) return script;
  return runClipRecipe(store, bus, script.value, ports, {
    baseDir: dirname(resolve(scriptPath)),
    ...options,
  });
}
