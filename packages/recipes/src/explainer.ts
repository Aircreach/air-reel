// explainer 配方：脚本→分镜→配音（主时钟）→渲染→QA 一条命令。
// 配方是组合不是新原语（docs/02）：只用 bus 命令、engine 协商、
// platform store/账本；TTS 与渲染执行以端口注入，组合根组装具体
// Provider，配方不认识任何 Provider 包。被 cli 与 studio 共同消费。
import { readFile, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import {
  err,
  frameRate,
  isIdString,
  hashJson,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  quantizeUpToFrame,
  ticksPerFrame,
  type JsonValue,
  type ProjectId,
  type Result,
  type Tick,
} from "@aircreach/air-reel-core";
import {
  isAssetRights,
  stateHash,
  type AssetRights,
  type Command,
  type CostVector,
  type Layer,
  type NarrationWord,
  type ProjectMeta,
  type Provenance,
} from "@aircreach/air-reel-domain";
import {
  MAX_SCENES_PER_RENDER,
  ProviderRegistry,
  cheapestPolicy,
  estimateCostSafe,
  executeWithFallback,
  type LicenseRequirement,
  type ProviderContract,
  type RightsRequirement,
} from "@aircreach/air-reel-engine";
import {
  PluginHost,
  validateOutputName,
  type CommandBus,
  type FileStore,
  type RenderOutcome,
} from "@aircreach/air-reel-platform";

export interface ExplainerVisual {
  readonly file: string;
  readonly kind: "image" | "video";
  readonly source: string;
  readonly license: string;
  /** 脚本声明的权利状态；缺省 unknown（本地导入不猜测权利）。 */
  readonly rights?: AssetRights;
  readonly generator?: string;
  readonly prompt?: string;
}
export interface ExplainerScene {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly narration: string;
  readonly visual?: ExplainerVisual;
}
export interface ExplainerVariant {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly subtitle: {
    readonly bottomPermille: number;
    readonly sidePermille: number;
    readonly fontPermille: number;
  };
}
export interface ExplainerScript {
  readonly projectId: string;
  readonly title: string;
  readonly seed: string;
  readonly canvas?: {
    readonly width: number;
    readonly height: number;
    readonly fpsNum: number;
    readonly fpsDen: number;
  };
  readonly voice?: string;
  readonly rate?: string;
  /** 用途权利要求：commercial-confirmed 时未明示通道被协商过滤。 */
  readonly rightsRequirement?: RightsRequirement;
  /** 许可要求：permissive-only 时受限许可渲染通道被协商过滤。 */
  readonly licenseRequirement?: LicenseRequirement;
  /** 指定渲染 Provider；同时写入 runtime 锁定意见（ADR-012）。 */
  readonly providerId?: string;
  readonly variants?: readonly ExplainerVariant[];
  readonly budget?: {
    readonly currencyMinor?: number;
    readonly quotaUnits?: number;
    readonly wallClockMs?: number;
  };
  readonly scenes: readonly ExplainerScene[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const reqString = (r: Record<string, unknown>, key: string): Result<string> =>
  typeof r[key] === "string" && r[key] !== ""
    ? ok(r[key] as string)
    : err({ kind: "validation", message: `script.${key} 必须是非空字符串` });
const optInt = (r: Record<string, unknown>, key: string): Result<number | undefined> =>
  r[key] === undefined
    ? ok(undefined)
    : typeof r[key] === "number" && Number.isInteger(r[key]) && (r[key] as number) >= 0
      ? ok(r[key] as number)
      : err({ kind: "validation", message: `script.${key} 必须是非负整数` });

/** 脚本跨边界运行时校验（类型不冒充防线）。 */
export function parseExplainerScript(raw: unknown): Result<ExplainerScript> {
  if (!isRecord(raw)) return err({ kind: "validation", message: "script 必须是对象" });
  const projectId = reqString(raw, "projectId");
  if (!projectId.ok) return projectId;
  const title = reqString(raw, "title");
  if (!title.ok) return title;
  const seed = reqString(raw, "seed");
  if (!seed.ok) return seed;
  if (!Array.isArray(raw["scenes"]) || raw["scenes"].length === 0) {
    return err({ kind: "validation", message: "script.scenes 必须是非空数组" });
  }
  // 规模预检（解析期、配音花费前）：渲染动作上限 = 场景 + concat + qa，
  // 超限在烧配音配额前拒绝并给出路，不等渲染期才爆。
  if (raw["scenes"].length > MAX_SCENES_PER_RENDER) {
    return err({
      kind: "validation",
      message:
        `script.scenes ${raw["scenes"].length} 个超单次渲染上限 ${MAX_SCENES_PER_RENDER} 个场景` +
        `（动作上限 ${MAX_SCENES_PER_RENDER + 2} = 场景 + concat + qa）；` +
        `出路：拆成多个脚本/项目分段渲染，或合并短场景后再跑（尚未产生配音花费）`,
    });
  }
  const scenes: ExplainerScene[] = [];
  for (const [i, item] of raw["scenes"].entries()) {
    if (!isRecord(item)) {
      return err({ kind: "validation", message: `script.scenes[${i}] 必须是对象` });
    }
    const fields: Record<string, string> = {};
    for (const key of ["id", "title", "subtitle", "narration"] as const) {
      const value = reqString(item, key);
      if (!value.ok) return err({ kind: "validation", message: `scenes[${i}].${key} 不合法` });
      fields[key] = value.value;
    }
    // scene id 与投影层同一 ID 规则，脚本解析期就拒绝并指出改法。
    if (!isIdString(fields["id"])) {
      return err({
        kind: "validation",
        message: `scenes[${i}].id 不合法: ${fields["id"]}（须为字母数字开头、仅含字母数字 . _ -，最长 128）`,
      });
    }
    let visual: ExplainerVisual | undefined;
    if (item["visual"] !== undefined) {
      const v = item["visual"];
      if (!isRecord(v)) {
        return err({ kind: "validation", message: `script.scenes[${i}].visual 必须是对象` });
      }
      const file = reqString(v, "file");
      const source = reqString(v, "source");
      const license = reqString(v, "license");
      if (!file.ok || !source.ok || !license.ok) {
        return err({
          kind: "validation",
          message: `scenes[${i}].visual 必须含 file/source/license（出处即数据，铁律 9）`,
        });
      }
      if (v["kind"] !== "image" && v["kind"] !== "video") {
        return err({ kind: "validation", message: `scenes[${i}].visual.kind 必须是 image|video` });
      }
      if (v["rights"] !== undefined && !isAssetRights(v["rights"])) {
        return err({
          kind: "validation",
          message: `scenes[${i}].visual.rights 不合法（须为 commercial-confirmed|unconfirmed|unknown）`,
        });
      }
      visual = {
        file: file.value,
        kind: v["kind"],
        source: source.value,
        license: license.value,
        ...(v["rights"] !== undefined ? { rights: v["rights"] as AssetRights } : {}),
        ...(typeof v["generator"] === "string" ? { generator: v["generator"] } : {}),
        ...(typeof v["prompt"] === "string" ? { prompt: v["prompt"] } : {}),
      };
    }
    scenes.push({
      id: fields["id"] as string,
      title: fields["title"] as string,
      subtitle: fields["subtitle"] as string,
      narration: fields["narration"] as string,
      ...(visual ? { visual } : {}),
    });
  }
  let canvas: ExplainerScript["canvas"];
  if (raw["canvas"] !== undefined) {
    const c = raw["canvas"];
    if (
      !isRecord(c) ||
      typeof c["width"] !== "number" ||
      typeof c["height"] !== "number" ||
      typeof c["fpsNum"] !== "number" ||
      typeof c["fpsDen"] !== "number"
    ) {
      return err({ kind: "validation", message: "script.canvas 形状不合法" });
    }
    canvas = { width: c["width"], height: c["height"], fpsNum: c["fpsNum"], fpsDen: c["fpsDen"] };
  }
  const rights = raw["rightsRequirement"];
  if (rights !== undefined && rights !== "any" && rights !== "commercial-confirmed") {
    return err({ kind: "validation", message: "script.rightsRequirement 不合法" });
  }
  const licenseReq = raw["licenseRequirement"];
  if (licenseReq !== undefined && licenseReq !== "any" && licenseReq !== "permissive-only") {
    return err({ kind: "validation", message: "script.licenseRequirement 不合法" });
  }
  const variants: ExplainerVariant[] = [];
  if (raw["variants"] !== undefined) {
    if (!Array.isArray(raw["variants"])) {
      return err({ kind: "validation", message: "script.variants 必须是数组" });
    }
    for (const [i, item] of raw["variants"].entries()) {
      if (!isRecord(item) || !isRecord(item["subtitle"])) {
        return err({ kind: "validation", message: `script.variants[${i}] 形状不合法` });
      }
      const name = reqString(item, "name");
      if (!name.ok || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name.value)) {
        return err({ kind: "validation", message: `script.variants[${i}].name 不合法` });
      }
      const dims = ["width", "height"] as const;
      const sub = item["subtitle"] as Record<string, unknown>;
      const permilles = ["bottomPermille", "sidePermille", "fontPermille"] as const;
      const numbers: Record<string, number> = {};
      for (const key of dims) {
        const v = item[key];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 16) {
          return err({ kind: "validation", message: `script.variants[${i}].${key} 不合法` });
        }
        numbers[key] = v;
      }
      for (const key of permilles) {
        const v = sub[key];
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 500) {
          return err({ kind: "validation", message: `script.variants[${i}].subtitle.${key} 不合法` });
        }
        numbers[key] = v;
      }
      variants.push({
        name: name.value,
        width: numbers["width"] as number,
        height: numbers["height"] as number,
        subtitle: {
          bottomPermille: numbers["bottomPermille"] as number,
          sidePermille: numbers["sidePermille"] as number,
          fontPermille: numbers["fontPermille"] as number,
        },
      });
    }
  }
  let budget: ExplainerScript["budget"];
  if (raw["budget"] !== undefined) {
    if (!isRecord(raw["budget"])) {
      return err({ kind: "validation", message: "script.budget 必须是对象" });
    }
    const b = raw["budget"];
    const currency = optInt(b, "currencyMinor");
    const quota = optInt(b, "quotaUnits");
    const wall = optInt(b, "wallClockMs");
    if (!currency.ok) return currency;
    if (!quota.ok) return quota;
    if (!wall.ok) return wall;
    budget = {
      ...(currency.value !== undefined ? { currencyMinor: currency.value } : {}),
      ...(quota.value !== undefined ? { quotaUnits: quota.value } : {}),
      ...(wall.value !== undefined ? { wallClockMs: wall.value } : {}),
    };
  }
  return ok({
    projectId: projectId.value,
    title: title.value,
    seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(typeof raw["voice"] === "string" ? { voice: raw["voice"] } : {}),
    ...(typeof raw["rate"] === "string" ? { rate: raw["rate"] } : {}),
    ...(rights !== undefined ? { rightsRequirement: rights } : {}),
    ...(licenseReq !== undefined ? { licenseRequirement: licenseReq } : {}),
    ...(typeof raw["providerId"] === "string" && raw["providerId"] !== ""
      ? { providerId: raw["providerId"] }
      : {}),
    ...(variants.length > 0 ? { variants } : {}),
    ...(budget ? { budget } : {}),
    scenes,
  });
}

// ---- 端口（组合根注入具体 Provider/渲染管线）----
export interface NarrationSynthesis {
  readonly audio: Uint8Array;
  readonly mediaType: string;
  /** 词级边界实数据（tick 偏移），随场景意见保存供 Transcript 对齐。 */
  readonly wordBoundaries: readonly NarrationWord[];
  readonly attempts: number;
  readonly cost: CostVector;
  readonly provenance: Provenance;
}
export interface NarrationPort {
  readonly contract: ProviderContract;
  readonly synthesize: (text: string) => Promise<Result<NarrationSynthesis>>;
}
export interface RecipeRenderOptions {
  readonly variant: string | null;
  readonly providerId?: string;
  readonly licenseRequirement: LicenseRequirement;
  readonly rightsRequirement: RightsRequirement;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: {
    readonly done: number;
    readonly total: number;
    readonly current: string;
  }) => void;
}
export interface ExplainerPorts {
  readonly narration: NarrationPort;
  readonly render: (
    projectId: ProjectId,
    outputName: string,
    options: RecipeRenderOptions,
  ) => Promise<Result<RenderOutcome>>;
  /** 音频时长探测（秒，边界浮点，配方立即量化到 tick）。 */
  readonly probeDurationSeconds: (path: string) => Promise<Result<number>>;
  /** 时钟注入（账本记录时刻）；缺省 Date.now。 */
  readonly now?: () => number;
}

export type RecipeStage = "script" | "narration" | "storyboard" | "render" | "qa" | "done";
export interface ExplainerReport {
  readonly project: string;
  readonly revision: number;
  readonly stateHash: string;
  readonly narrationProvider: string;
  readonly rightsRequirement: RightsRequirement;
  readonly licenseRequirement: LicenseRequirement;
  readonly totalDurationTicks: number;
  readonly scenes: readonly {
    readonly id: string;
    readonly durationTicks: number;
    readonly narrationAsset: string;
    readonly wordBoundaries: number;
    readonly attempts: number;
    readonly visualKind: string;
  }[];
  readonly renders: readonly {
    readonly variant: string | null;
    readonly outputPath: string;
    readonly qaPass: boolean;
    readonly providerId: string;
    readonly executed: readonly string[];
    readonly cached: readonly string[];
    readonly finalHash: string;
  }[];
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

/**
 * 配方文件引用限制：visual.file / 角色参考文件只许 baseDir 内的相对
 * 路径。先校验扩展名再读文件；realpath 包含校验拒绝对路径、../ 穿越
 * 与 symlink 逃逸（链接指向 baseDir 外即拒绝）。
 */
export async function readContainedRecipeFile(
  baseDir: string,
  file: string,
  mediaTypes: Readonly<Record<string, string>>,
): Promise<Result<{ readonly bytes: Uint8Array; readonly mediaType: string }>> {
  const mediaType = mediaTypes[extname(file).toLowerCase()];
  if (!mediaType) {
    return err({ kind: "validation", message: `素材扩展名不支持: ${file}` });
  }
  if (isAbsolute(file)) {
    return err({
      kind: "validation",
      message: `素材文件必须是 baseDir 内相对路径，拒绝绝对路径: ${file}`,
    });
  }
  let baseReal: string;
  try {
    baseReal = await realpath(baseDir);
  } catch (e) {
    return err({
      kind: "not-found",
      message: `配方 baseDir 不存在: ${baseDir}（${e instanceof Error ? e.message : String(e)}）`,
    });
  }
  let targetReal: string;
  try {
    targetReal = await realpath(join(baseReal, file));
  } catch {
    return err({ kind: "not-found", message: `素材文件不存在: ${file}（baseDir=${baseDir}）` });
  }
  if (!targetReal.startsWith(baseReal + sep)) {
    return err({
      kind: "validation",
      message: `素材文件逃逸 baseDir（../ 穿越或 symlink 指向外部），拒绝: ${file}`,
    });
  }
  try {
    return ok({ bytes: await readFile(targetReal), mediaType });
  } catch (e) {
    return err({
      kind: "io",
      message: `素材文件读取失败: ${file}（${e instanceof Error ? e.message : String(e)}）`,
    });
  }
}

export interface RunExplainerOptions {
  /** 脚本文件所在目录（视觉素材相对路径基准）；内存脚本可省略。 */
  readonly baseDir?: string;
  readonly outputName?: string;
  /** 渲染全部声明变体（默认 true）；false 只渲基础规格。 */
  readonly renderVariants?: boolean;
  readonly author?: string;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: RecipeStage, detail: string) => void;
}

export async function runExplainerRecipe(
  store: FileStore,
  bus: CommandBus,
  script: ExplainerScript,
  ports: ExplainerPorts,
  options: RunExplainerOptions = {},
): Promise<Result<ExplainerReport>> {
  const now = ports.now ?? (() => Date.now());
  const author = options.author ?? "recipe";
  const stage = (s: RecipeStage, detail: string): void => options.onStage?.(s, detail);
  stage("script", script.title);
  const projectId = parseProjectId(script.projectId);
  if (!projectId.ok) return projectId;
  const seed = parseSeed(script.seed);
  if (!seed.ok) return seed;
  const canvasSpec = script.canvas ?? { width: 1280, height: 720, fpsNum: 30, fpsDen: 1 };
  const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
  if (!rate.ok) return rate;
  const meta: ProjectMeta = {
    id: projectId.value,
    title: script.title,
    seed: seed.value,
    canvas: { width: canvasSpec.width, height: canvasSpec.height, frameRate: rate.value },
  };
  const created = await bus.createProject(meta);
  if (!created.ok) return created;

  // 配音协商：权利/许可要求进硬过滤，失败降级留痕（机制与渲染同一套）。
  const registry = new ProviderRegistry();
  const registered = registry.register(ports.narration.contract);
  if (!registered.ok) return registered;
  const host = new PluginHost();
  host.grant(ports.narration.contract.id, [...ports.narration.contract.capabilities]);
  const context = host.contextFor(ports.narration.contract);
  if (!context.ok) return context;
  const rightsRequirement: RightsRequirement = script.rightsRequirement ?? "any";
  const licenseRequirement: LicenseRequirement = script.licenseRequirement ?? "any";
  const perFrame = ticksPerFrame(rate.value);
  const baseDir = options.baseDir ?? process.cwd();

  stage("narration", `${script.scenes.length} 句配音（主时钟）`);
  const syntheses: (NarrationSynthesis | null)[] = script.scenes.map(() => null);
  let cursor = 0;
  let synthError: Result<never> | null = null;
  const worker = async (): Promise<void> => {
    while (cursor < script.scenes.length && !synthError) {
      if (options.signal?.aborted) {
        synthError = err({ kind: "capability", message: "配方运行已取消" });
        return;
      }
      const index = cursor++;
      const scene = script.scenes[index] as ExplainerScene;
      const estimateResult = estimateCostSafe(ports.narration.contract, {
        mediaKind: "narration", text: scene.narration, sceneId: scene.id,
      });
      const estimate = estimateResult.cost;
      const started = now();
      const outcome = await executeWithFallback(
        {
          mediaKind: "narration", width: 0, height: 0, text: scene.narration,
          rightsRequirement, licenseRequirement,
        },
        registry.list(),
        cheapestPolicy,
        async (provider) => {
          if (provider.id !== ports.narration.contract.id) {
            return { ok: false as const, error: new Error(`未知配音 Provider: ${provider.id}`) };
          }
          const r = await ports.narration.synthesize(scene.narration);
          return r.ok
            ? { ok: true as const, value: r.value }
            : { ok: false as const, error: new Error(r.error.message) };
        },
      );
      if (!outcome.ok) {
        const appended = await store.appendLedger(meta.id, {
          id: `ledger-${hashJson({ project: meta.id, scene: scene.id, kind: "narration", at: started }).slice(0, 16)}`,
          actionKind: "narration",
          providerId: ports.narration.contract.id,
          sceneId: scene.id,
          estimate,
          actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Math.max(0, now() - started) },
          estimateSource: "provider-estimate",
          outcome: "failed",
          recordedAtMs: now(),
          detail: JSON.stringify(outcome.attempts),
        });
        if (!appended.ok) {
          synthError = appended;
          return;
        }
        synthError = err({
          kind: "provider",
          message:
            `场景 ${scene.id} 配音无可行通道（rights=${rightsRequirement}, license=${licenseRequirement}）: ` +
            JSON.stringify(outcome.attempts),
        });
        return;
      }
      syntheses[index] = outcome.result.value;
      const appended = await store.appendLedger(meta.id, {
        id: `ledger-${hashJson({ project: meta.id, scene: scene.id, kind: "narration", at: started }).slice(0, 16)}`,
        actionKind: "narration",
        providerId: outcome.result.providerId,
        sceneId: scene.id,
        estimate,
        actual: outcome.result.value.cost,
        estimateSource: "provider-estimate",
        outcome: "succeeded",
        recordedAtMs: now(),
        ...(estimateResult.failure ? { detail: estimateResult.failure } : {}),
      });
      if (!appended.ok) synthError = appended;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (synthError) return synthError;

  stage("storyboard", "分镜结构意见层");
  const sceneEntries: JsonValue[] = [];
  const reportScenes: ExplainerReport["scenes"][number][] = [];
  let totalDurationTicks = 0;
  for (const [index, scene] of script.scenes.entries()) {
    const synthesis = syntheses[index] as NarrationSynthesis;
    const narrationHash = await store.putBlob(synthesis.audio);
    if (!narrationHash.ok) return narrationHash;
    const registeredAsset = await bus.registerAsset(meta.id, {
      hash: narrationHash.value,
      mediaType: synthesis.mediaType,
      byteLength: synthesis.audio.length,
      provenance: synthesis.provenance,
    });
    if (!registeredAsset.ok) return registeredAsset;
    const durationSeconds = await ports.probeDurationSeconds(store.blobPath(narrationHash.value));
    if (!durationSeconds.ok) return durationSeconds;
    const rawTicks = Math.ceil(durationSeconds.value * 120000);
    const durationTicks = quantizeUpToFrame(rawTicks as Tick, rate.value) + perFrame;
    totalDurationTicks += durationTicks;
    const entry: Record<string, JsonValue> = {
      id: scene.id,
      title: scene.title,
      subtitle: scene.subtitle,
      narration: scene.narration,
      durationTicks,
      narrationAsset: narrationHash.value,
    };
    // 词界全部落在场景时长内才保存；越界则整组省略，Transcript 降级句级并标注，
    // 不截断伪造对齐。
    if (
      synthesis.wordBoundaries.length > 0 &&
      synthesis.wordBoundaries.every(
        (w) => w.offsetTicks >= 0 && w.durationTicks > 0 &&
          w.offsetTicks + w.durationTicks <= durationTicks,
      )
    ) {
      entry["narrationWords"] = synthesis.wordBoundaries.map((w) => ({ ...w }));
    }
    if (scene.visual) {
      const loaded = await readContainedRecipeFile(baseDir, scene.visual.file, MEDIA_TYPES);
      if (!loaded.ok) return loaded;
      const { bytes, mediaType } = loaded.value;
      const visualHash = await store.putBlob(bytes);
      if (!visualHash.ok) return visualHash;
      const visualRegistered = await bus.registerAsset(meta.id, {
        hash: visualHash.value,
        mediaType,
        byteLength: bytes.length,
        provenance: {
          source: scene.visual.source,
          license: scene.visual.license,
          rights: scene.visual.rights ?? "unknown",
          ...(scene.visual.generator ? { generator: scene.visual.generator } : {}),
          ...(scene.visual.prompt ? { prompt: scene.visual.prompt } : {}),
          cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
        },
      });
      if (!visualRegistered.ok) return visualRegistered;
      entry["visualAsset"] = visualHash.value;
      entry["visualKind"] = scene.visual.kind;
    }
    sceneEntries.push(entry);
    reportScenes.push({
      id: scene.id,
      durationTicks,
      narrationAsset: narrationHash.value,
      wordBoundaries: synthesis.wordBoundaries.length,
      attempts: synthesis.attempts,
      visualKind: scene.visual?.kind ?? "code-scene",
    });
  }

  const dispatchLayer = async (
    layerIdRaw: string,
    strength: number,
    scope: string,
    opinions: Readonly<Record<string, JsonValue>>,
    reason: string,
    expectedRevision: number,
  ): Promise<Result<number>> => {
    const layerId = parseLayerId(layerIdRaw);
    if (!layerId.ok) return layerId;
    const layer: Layer = {
      id: layerId.value,
      strength,
      scope,
      author,
      locksScope: false,
      opinions,
    };
    const command: Command = {
      id: `cmd-${layerIdRaw}` as Command["id"],
      expectedRevision,
      author,
      reason,
      scope,
      reversibility: "reversible",
      body: { kind: "add-layer", layer },
    };
    const state = await bus.dispatch(meta.id, command);
    return state.ok ? ok(state.value.revision) : state;
  };

  let revision = 0;
  const structure = await dispatchLayer(
    "structure", 10, "structure", { scenes: sceneEntries },
    "讲解配方分镜结构（配音主时钟定长）", revision,
  );
  if (!structure.ok) return structure;
  revision = structure.value;

  if (script.variants && script.variants.length > 0) {
    const opinions: Record<string, JsonValue> = {};
    for (const variant of script.variants) {
      opinions[`variant.${variant.name}.canvas`] = { width: variant.width, height: variant.height };
      opinions[`variant.${variant.name}.subtitle`] = { ...variant.subtitle };
    }
    const variants = await dispatchLayer(
      "variants", 15, "variants", opinions, "讲解配方多规格派生意见", revision,
    );
    if (!variants.ok) return variants;
    revision = variants.value;
  }

  const configOpinions: Record<string, JsonValue> = {};
  if (script.providerId) configOpinions["runtime"] = { providerId: script.providerId };
  if (script.budget) configOpinions["budget"] = { ...script.budget };
  if (Object.keys(configOpinions).length > 0) {
    const config = await dispatchLayer(
      "config", 20, "config", configOpinions, "讲解配方 runtime 锁定/预算意见", revision,
    );
    if (!config.ok) return config;
    revision = config.value;
  }

  const state = await bus.state(meta.id);
  if (!state.ok) return state;

  stage("render", "动作图渲染 + QA");
  const outputNameResult = validateOutputName(options.outputName ?? "explainer.mp4");
  if (!outputNameResult.ok) return outputNameResult;
  const outputName = outputNameResult.value;
  const variantNames: readonly (string | null)[] =
    options.renderVariants === false
      ? [null]
      : [null, ...(script.variants ?? []).map((v) => v.name)];
  const renders: ExplainerReport["renders"][number][] = [];
  for (const variant of variantNames) {
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "配方运行已取消" });
    }
    const name = variant === null ? outputName : `${variant}-${outputName}`;
    const outcome = await ports.render(meta.id, name, {
      variant,
      ...(script.providerId ? { providerId: script.providerId } : {}),
      licenseRequirement,
      rightsRequirement,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!outcome.ok) return outcome;
    renders.push({
      variant,
      outputPath: outcome.value.outputPath,
      qaPass: outcome.value.qaPass,
      providerId: outcome.value.providerId,
      executed: outcome.value.executed,
      cached: outcome.value.cached,
      finalHash: outcome.value.finalHash,
    });
  }
  stage("qa", renders.every((r) => r.qaPass) ? "QA 全过" : "QA 有不通过项");
  stage("done", meta.id);
  return ok({
    project: meta.id,
    revision,
    stateHash: stateHash(state.value),
    narrationProvider: ports.narration.contract.id,
    rightsRequirement,
    licenseRequirement,
    totalDurationTicks,
    scenes: reportScenes,
    renders,
  });
}

/** 从文件读脚本并运行（cli 一条命令的入口）。 */
export async function runExplainerFromFile(
  store: FileStore,
  bus: CommandBus,
  scriptPath: string,
  ports: ExplainerPorts,
  options: RunExplainerOptions = {},
): Promise<Result<ExplainerReport>> {
  const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
  const script = parseExplainerScript(raw);
  if (!script.ok) return script;
  return runExplainerRecipe(store, bus, script.value, ports, {
    baseDir: dirname(resolve(scriptPath)),
    ...options,
  });
}
