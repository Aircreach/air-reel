// generated 配方：脚本→配音主时钟→分镜+角色意见→整批双锚关键帧
// →成对审批→验证镜多候选→QA/挑片放行→整批多候选→逐镜挑片→
// 选中回填混排→多规格→QA（ADR-015/024/025）。
// 配方是组合不是新原语：生成经 platform service 工具面（与 HTTP/MCP
// 同一语义），Provider 以端口注入，配方不认识具体生成服务。
// 聊天中介通道：有 fulfillmentDriver（适配层注入）则同步履约；无驱动
// 返回 awaiting-fulfillment，外部经工具面交付+审批后 resume 继续，
// 不假装自动、不阻塞进程等聊天。
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  err,
  frameRate,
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
  DEFAULT_TAKES_PER_SHOT,
  checkKeyframeGate,
  composeGenerationPrompt,
  generationGroups,
  isAssetRights,
  parseActionCue,
  parseBeatMap,
  parseMasterClock,
  type ActionCue,
  type AssetRights,
  listVariants,
  projectCharacters,
  projectGenerationPlan,
  selectedTake,
  verificationPassed,
  proposalHash,
  type MusicClock,
  projectScenes,
  sceneToOpinionJson,
  stateHash,
  type Command,
  type CostVector,
  type FulfillmentRecord,
  type GenerationRequest,
  type Layer,
  type ProjectMeta,
  type Proposal,
} from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  cheapestPolicy,
  estimateCostSafe,
  executeWithFallback,
  mapErrorSafe,
  type ProviderContract,
} from "@aircreach/air-reel-engine";
import {
  AirReelService,
  PluginHost,
  validateOutputName,
  type CommandBus,
  type FileStore,
} from "@aircreach/air-reel-platform";
import type {
  ExplainerPorts,
  ExplainerScene,
  ExplainerScript,
  ExplainerVariant,
} from "./explainer.js";
import { generatedToScriptIr } from "./ir-entry.js";
import { parseExplainerScript, readContainedRecipeFile } from "./explainer.js";

export interface GeneratedCharacter {
  readonly id: string;
  readonly name: string;
  readonly referenceFiles?: readonly {
    readonly file: string;
    readonly source: string;
    readonly license: string;
    /** 脚本声明的权利状态；缺省 unknown（本地导入不猜测权利）。 */
    readonly rights?: AssetRights;
  }[];
  readonly promptTemplate: string;
  readonly negativePrompt: string;
  /** 对白音色/语速（多音色配音）；省略用配音 Provider 缺省。 */
  readonly voice?: string;
  readonly rate?: string;
}
export interface GeneratedScene extends ExplainerScene {
  /** 音乐节拍主时钟定长（ADR-019）：给定时跳过配音，narration 可空。 */
  readonly durationTicks?: number;
  /** 动作节拍表（ADR-023）：music 时钟生成场景必填（舞蹈镜强校验
   * 经 IR 入口）；narration 时可选，与旁白节拍共存。 */
  readonly actionCues?: readonly ActionCue[];
  /** 剪辑救场时间重映射（ADR-030）。 */
  readonly timeRemap?: import("@aircreach/air-reel-domain").TimeRemap;
  readonly durationBeats?: number;
  readonly segment?: import("@aircreach/air-reel-domain").GenerationSegment;
  readonly generation?: {
    readonly prompt: string;
    readonly kind: "image" | "video";
    readonly characterIds: readonly string[];
    readonly keyframe: boolean;
    /** 生成组：同组共享一次履约（一镜头多句对白，漫剧配方用）。 */
    readonly groupId?: string;
  };
  /** 说话人（对白场景）：voice/rate 决定本句配音音色。 */
  readonly speaker?: {
    readonly id: string;
    readonly name: string;
    readonly voice?: string;
    readonly rate?: string;
  };
}
export interface GeneratedScript extends Omit<ExplainerScript, "scenes"> {
  readonly characters?: readonly GeneratedCharacter[];
  readonly scenes: readonly GeneratedScene[];
  /** 验证镜 sceneId（ADR-024）：music 脚本必填、其余可选。 */
  readonly verificationShotId?: string;
  /** 每镜 visual 候选数（默认 3，1–10）。 */
  readonly takesPerShot?: number;
  /** 指定生成 Provider；省略=协商选择。 */
  readonly generationProviderId?: string;
  /** 音乐主时钟（ADR-019）：clock 意见 + 可选轨文件导入登记。 */
  readonly music?: {
    readonly clock: MusicClock;
    readonly trackFile?: {
      readonly file: string;
      readonly source: string;
      readonly license: string;
      readonly rights?: AssetRights;
      readonly offsetTicks?: number;
      readonly gainPermille?: number;
      readonly beatMap?: import("@aircreach/air-reel-domain").BeatMap;
    };
  };
  /** 附加意见（长视频模型 scriptIr/seriesBible 引用，docs/10）：随配方落层。 */
  readonly extraOpinions?: Readonly<Record<string, JsonValue>>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 脚本校验：基础字段复用讲解配方解析，生成/角色字段在此增量校验。 */
export function parseGeneratedScript(raw: unknown): Result<GeneratedScript> {
  const base = parseExplainerScript(raw);
  if (!base.ok) return base;
  if (!isRecord(raw)) return err({ kind: "validation", message: "script 必须是对象" });
  const rawScenes = raw["scenes"] as Record<string, unknown>[];
  const scenes: GeneratedScene[] = [];
  for (const [i, scene] of base.value.scenes.entries()) {
    const g = rawScenes[i]?.["generation"];
    if (g === undefined) {
      scenes.push(scene);
      continue;
    }
    if (
      !isRecord(g) || typeof g["prompt"] !== "string" || g["prompt"] === "" ||
      (g["kind"] !== "image" && g["kind"] !== "video") ||
      !Array.isArray(g["characterIds"]) ||
      !g["characterIds"].every((c) => typeof c === "string" && c !== "") ||
      typeof g["keyframe"] !== "boolean" ||
      (g["groupId"] !== undefined && (typeof g["groupId"] !== "string" || g["groupId"] === ""))
    ) {
      return err({ kind: "validation", message: `scenes[${i}].generation 形状不合法` });
    }
    if (scene.visual) {
      return err({
        kind: "validation",
        message: `scenes[${i}] visual 与 generation 二选一（成品素材或生成规格）`,
      });
    }
    scenes.push({
      ...scene,
      generation: {
        prompt: g["prompt"] as string,
        kind: g["kind"] as "image" | "video",
        characterIds: [...(g["characterIds"] as string[])],
        keyframe: g["keyframe"] as boolean,
        ...(g["groupId"] !== undefined ? { groupId: g["groupId"] as string } : {}),
      },
    });
  }
  for (const [i, scene] of scenes.entries()) {
    const s = rawScenes[i]?.["speaker"];
    if (s === undefined) continue;
    if (
      !isRecord(s) || typeof s["id"] !== "string" || s["id"] === "" ||
      typeof s["name"] !== "string" || s["name"] === "" ||
      (s["voice"] !== undefined && (typeof s["voice"] !== "string" || s["voice"] === "")) ||
      (s["rate"] !== undefined && (typeof s["rate"] !== "string" || s["rate"] === ""))
    ) {
      return err({ kind: "validation", message: `scenes[${i}].speaker 形状不合法` });
    }
    scenes[i] = {
      ...scene,
      speaker: {
        id: s["id"] as string,
        name: s["name"] as string,
        ...(s["voice"] !== undefined ? { voice: s["voice"] as string } : {}),
        ...(s["rate"] !== undefined ? { rate: s["rate"] as string } : {}),
      },
    };
  }
  for (const [i, scene] of scenes.entries()) {
    const rawCues = rawScenes[i]?.["actionCues"];
    if (rawCues === undefined) continue;
    if (!Array.isArray(rawCues)) {
      return err({ kind: "validation", message: `scenes[${i}].actionCues 必须是数组（动作节拍表）` });
    }
    const cues: ActionCue[] = [];
    for (const [ci, rawCue] of rawCues.entries()) {
      const cue = parseActionCue(rawCue, `scenes[${i}].actionCues[${ci}]`);
      if (!cue.ok) return cue;
      cues.push(cue.value);
    }
    scenes[i] = { ...scene, actionCues: cues };
  }
  const characters: GeneratedCharacter[] = [];
  if (raw["characters"] !== undefined) {
    if (!Array.isArray(raw["characters"])) {
      return err({ kind: "validation", message: "script.characters 必须是数组" });
    }
    for (const [i, item] of raw["characters"].entries()) {
      if (
        !isRecord(item) || typeof item["id"] !== "string" || item["id"] === "" ||
        typeof item["name"] !== "string" ||
        typeof item["promptTemplate"] !== "string" ||
        typeof item["negativePrompt"] !== "string" ||
        (item["voice"] !== undefined && (typeof item["voice"] !== "string" || item["voice"] === "")) ||
        (item["rate"] !== undefined && (typeof item["rate"] !== "string" || item["rate"] === ""))
      ) {
        return err({ kind: "validation", message: `characters[${i}] 形状不合法` });
      }
      const referenceFiles: NonNullable<GeneratedCharacter["referenceFiles"]>[number][] = [];
      if (item["referenceFiles"] !== undefined) {
        if (!Array.isArray(item["referenceFiles"])) {
          return err({ kind: "validation", message: `characters[${i}].referenceFiles 必须是数组` });
        }
        for (const ref of item["referenceFiles"]) {
          if (
            !isRecord(ref) || typeof ref["file"] !== "string" ||
            typeof ref["source"] !== "string" || typeof ref["license"] !== "string" ||
            (ref["rights"] !== undefined && !isAssetRights(ref["rights"]))
          ) {
            return err({
              kind: "validation",
              message: `characters[${i}].referenceFiles 须含 file/source/license（出处即数据），rights 须为 commercial-confirmed|unconfirmed|unknown`,
            });
          }
          referenceFiles.push({
            file: ref["file"] as string,
            source: ref["source"] as string,
            license: ref["license"] as string,
            ...(ref["rights"] !== undefined ? { rights: ref["rights"] as AssetRights } : {}),
          });
        }
      }
      characters.push({
        id: item["id"] as string,
        name: item["name"] as string,
        ...(referenceFiles.length > 0 ? { referenceFiles } : {}),
        promptTemplate: item["promptTemplate"] as string,
        negativePrompt: item["negativePrompt"] as string,
        ...(item["voice"] !== undefined ? { voice: item["voice"] as string } : {}),
        ...(item["rate"] !== undefined ? { rate: item["rate"] as string } : {}),
      });
    }
  }
  const characterIds = new Set(characters.map((c) => c.id));
  for (const scene of scenes) {
    for (const id of scene.generation?.characterIds ?? []) {
      if (!characterIds.has(id)) {
        return err({ kind: "validation", message: `场景 ${scene.id} 引用未声明角色: ${id}` });
      }
    }
  }
  let verificationShotId: string | undefined;
  if (raw["verificationShotId"] !== undefined) {
    if (typeof raw["verificationShotId"] !== "string" || raw["verificationShotId"] === "") {
      return err({ kind: "validation", message: "script.verificationShotId 必须是非空字符串" });
    }
    verificationShotId = raw["verificationShotId"];
    const known = scenes.some(
      (scene) => scene.generation &&
        (scene.id === verificationShotId || scene.generation.groupId === verificationShotId),
    );
    if (!known) {
      return err({
        kind: "validation",
        message: `script.verificationShotId ${verificationShotId} 不是生成场景/生成组 id`,
      });
    }
  }
  let takesPerShot: number | undefined;
  if (raw["takesPerShot"] !== undefined) {
    const v = raw["takesPerShot"];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 10) {
      return err({ kind: "validation", message: "script.takesPerShot 必须是 1..10 整数（默认 3）" });
    }
    takesPerShot = v;
  }
  let music: GeneratedScript["music"];
  if (raw["music"] !== undefined) {
    if (!isRecord(raw["music"])) {
      return err({ kind: "validation", message: "script.music 必须是对象 {clock, trackFile?}" });
    }
    const clock = parseMasterClock(raw["music"]["clock"]);
    if (!clock.ok) return clock;
    if (clock.value.kind !== "music") {
      return err({ kind: "validation", message: "script.music.clock.kind 必须是 music" });
    }
    let trackFile: NonNullable<GeneratedScript["music"]>["trackFile"];
    const rawTrack = raw["music"]["trackFile"];
    if (rawTrack !== undefined) {
      if (!isRecord(rawTrack) || typeof rawTrack["file"] !== "string" ||
          typeof rawTrack["source"] !== "string" || typeof rawTrack["license"] !== "string" ||
          (rawTrack["rights"] !== undefined && !isAssetRights(rawTrack["rights"]))) {
        return err({ kind: "validation", message: "script.music.trackFile 须含 file/source/license（出处即数据）" });
      }
      let beatMap: NonNullable<typeof trackFile>["beatMap"];
      if (rawTrack["beatMap"] !== undefined) {
        const parsed = parseBeatMap(rawTrack["beatMap"], "script.music.trackFile.beatMap");
        if (!parsed.ok) return parsed;
        beatMap = parsed.value;
      }
      trackFile = {
        file: rawTrack["file"] as string,
        source: rawTrack["source"] as string,
        license: rawTrack["license"] as string,
        ...(rawTrack["rights"] !== undefined ? { rights: rawTrack["rights"] as AssetRights } : {}),
        ...(typeof rawTrack["offsetTicks"] === "number" ? { offsetTicks: rawTrack["offsetTicks"] } : {}),
        ...(typeof rawTrack["gainPermille"] === "number" ? { gainPermille: rawTrack["gainPermille"] } : {}),
        ...(beatMap ? { beatMap } : {}),
      };
    }
    music = { clock: clock.value, ...(trackFile ? { trackFile } : {}) };
  }
  return ok({
    ...base.value,
    scenes,
    ...(characters.length > 0 ? { characters } : {}),
    ...(verificationShotId !== undefined ? { verificationShotId } : {}),
    ...(takesPerShot !== undefined ? { takesPerShot } : {}),
    ...(music ? { music } : {}),
    ...(typeof raw["generationProviderId"] === "string" && raw["generationProviderId"] !== ""
      ? { generationProviderId: raw["generationProviderId"] }
      : {}),
  });
}

/** 聊天中介履约驱动：适配层注入（聊天里生成后回填）；测试用假驱动。 */
export type FulfillmentDriver = (request: GenerationRequest) => Promise<
  Result<{
    readonly bytes: Uint8Array;
    readonly mediaType: string;
    readonly license: string;
    /** 产出权利状态必填：交付登记如实标注。 */
    readonly rights: AssetRights;
    readonly deliveredBy: string;
    readonly cost?: CostVector;
    /** 结构化回报（ADR-026）：实际用词/参数/尾锚使用/note。 */
    readonly actualPrompt?: string;
    readonly params?: Readonly<Record<string, string>>;
    readonly firstLastFrameUsed?: boolean;
    readonly note?: string;
  }>
>;

export interface GeneratedPorts extends ExplainerPorts {
  readonly generationProviders: readonly ProviderContract[];
  readonly fulfillmentDriver?: FulfillmentDriver;
}

export type GeneratedReport =
  | {
      readonly status: "awaiting-approval";
      readonly project: string;
      readonly revision: number;
      readonly pending: readonly {
        readonly proposalId: string;
        readonly proposalHash: string;
        readonly sceneId: string;
        readonly firstFulfillmentId: string;
        readonly lastFulfillmentId: string;
        readonly author: string;
      }[];
      readonly detail: string;
    }
  | {
      readonly status: "awaiting-fulfillment";
      readonly project: string;
      readonly revision: number;
      readonly pending: readonly {
        readonly id: string;
        readonly sceneId: string;
        readonly shotId: string;
        readonly stage: string;
        readonly candidateIndex: number | null;
        readonly anchorRole: string | null;
        readonly verification: boolean;
        readonly providerId: string;
        readonly prompt: string;
      }[];
      readonly detail: string;
    }
  | {
      readonly status: "awaiting-verification" | "awaiting-selection";
      readonly project: string;
      readonly revision: number;
      readonly pending: readonly {
        readonly shotId: string;
        readonly takeIds: readonly string[];
        readonly selectedTakeId: string | null;
      }[];
      readonly detail: string;
    }
  | {
      readonly status: "completed";
      readonly project: string;
      readonly revision: number;
      readonly stateHash: string;
      readonly totalDurationTicks: number;
      readonly generated: readonly {
        readonly sceneId: string;
        readonly keyframeAsset?: string;
        readonly visualAsset: string;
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
    };

export interface RunGeneratedOptions {
  readonly baseDir?: string;
  readonly outputName?: string;
  readonly renderVariants?: boolean;
  readonly author?: string;
  /**
   * 关键帧代批审批人：显式传入且与 author 不同才代批；缺省不代批，
   * 停在 awaiting-approval 等外部审批后 resume。
   */
  readonly approver?: string;
  /** 显式自批标志：true 时以 approver（缺省 author）代批并留痕。 */
  readonly autoApprove?: boolean;
  readonly generationProviderId?: string;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: string, detail: string) => void;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
".webp": "image/webp", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg",
};

async function dispatchLayer(
  bus: CommandBus,
  projectId: ProjectId,
  layerIdRaw: string,
  strength: number,
  scope: string,
  author: string,
  opinions: Readonly<Record<string, JsonValue>>,
  reason: string,
): Promise<Result<number>> {
  const state = await bus.state(projectId);
  if (!state.ok) return state;
  const layerId = parseLayerId(layerIdRaw);
  if (!layerId.ok) return layerId;
  const layer: Layer = {
    id: layerId.value, strength, scope, author, locksScope: false, opinions,
  };
  const command: Command = {
    id: `cmd-${layerIdRaw}` as Command["id"],
    expectedRevision: state.value.revision,
    author, reason, scope, reversibility: "reversible",
    body: { kind: "add-layer", layer },
  };
  const next = await bus.dispatch(projectId, command);
  return next.ok ? ok(next.value.revision) : next;
}

export async function runGeneratedRecipe(
  store: FileStore,
  bus: CommandBus,
  script: GeneratedScript,
  ports: GeneratedPorts,
  options: RunGeneratedOptions = {},
): Promise<Result<GeneratedReport>> {
  const author = options.author ?? "recipe";
  const stage = (s: string, d: string): void => options.onStage?.(s, d);
  const ir = generatedToScriptIr(script);
  if (!ir.ok) return ir;
  const projectId = parseProjectId(script.projectId);
  if (!projectId.ok) return projectId;
  const seed = parseSeed(script.seed);
  if (!seed.ok) return seed;
  const canvasSpec = script.canvas ?? { width: 1280, height: 720, fpsNum: 30, fpsDen: 1 };
  const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
  if (!rate.ok) return rate;
  const meta: ProjectMeta = {
    id: projectId.value, title: script.title, seed: seed.value,
    canvas: { width: canvasSpec.width, height: canvasSpec.height, frameRate: rate.value },
  };
  const created = await bus.createProject(meta);
  if (!created.ok) return created;
  const baseDir = options.baseDir ?? process.cwd();
  const now = ports.now ?? (() => Date.now());

  // 角色参考素材登记（出处即数据）→ characters 意见层。
  if (script.characters && script.characters.length > 0) {
    const characterEntries: JsonValue[] = [];
    for (const character of script.characters) {
      const refs: string[] = [];
      for (const ref of character.referenceFiles ?? []) {
        const loaded = await readContainedRecipeFile(baseDir, ref.file, MEDIA_TYPES);
        if (!loaded.ok) return loaded;
        const { bytes, mediaType } = loaded.value;
        const hash = await store.putBlob(bytes);
        if (!hash.ok) return hash;
        const registered = await bus.registerAsset(meta.id, {
          hash: hash.value, mediaType, byteLength: bytes.length,
          provenance: {
            source: ref.source, license: ref.license,
            rights: ref.rights ?? "unknown",
            cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
          },
        });
        if (!registered.ok) return registered;
        refs.push(hash.value);
      }
      characterEntries.push({
        id: character.id, name: character.name,
        referenceSet: refs.map((hash, i) => ({ hash, role: "character", primary: i === 0 })),
        promptTemplate: character.promptTemplate,
        negativePrompt: character.negativePrompt,
        ...(character.voice ? { voice: character.voice } : {}),
        ...(character.rate ? { rate: character.rate } : {}),
      });
    }
    const r = await dispatchLayer(bus, meta.id, "characters", 12, "characters", author,
      { characters: characterEntries }, "生成配方角色一致性意见");
    if (!r.ok) return r;
  }

  // 配音主时钟（顺序合成；讲解配方的并发在此不复制，生成配方以闭环为主）。
  // 与讲解配方同一管线（ADR-016）：注册表 + 协商/降级/权利门，不直调。
  stage("narration", script.music ? `${script.scenes.length} 镜音乐节拍主时钟（${script.music.clock.bpm} BPM）` : `${script.scenes.length} 句配音（主时钟）`);
  const narrationRegistry = new ProviderRegistry();
  const narrationRegistered = narrationRegistry.register(ports.narration);
  if (!narrationRegistered.ok) return narrationRegistered;
  const narrationHost = new PluginHost();
  narrationHost.grant(ports.narration.id, [...ports.narration.capabilities]);
  const narrationContext = narrationHost.contextFor(ports.narration);
  if (!narrationContext.ok) return narrationContext;
  const perFrame = ticksPerFrame(rate.value);
  const sceneEntries: JsonValue[] = [];
  for (const scene of script.scenes) {
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "配方运行已取消" });
    }
    const entry: Record<string, JsonValue> = {};
    if (scene.durationTicks !== undefined) {
      // 音乐节拍主时钟定长（ADR-019）：无配音，时长由 BPM 网格给。
      if (!Number.isInteger(scene.durationTicks) || scene.durationTicks <= 0) {
        return err({ kind: "validation", message: `场景 ${scene.id} durationTicks 必须是正整数 tick` });
      }
      Object.assign(entry, {
        id: scene.id, title: scene.title, subtitle: scene.subtitle,
        narration: scene.narration, durationTicks: scene.durationTicks,
        ...(scene.timeRemap
          ? { timeRemap: JSON.parse(JSON.stringify(scene.timeRemap)) as JsonValue } : {}),
      });
    } else {
    const estimateResult = estimateCostSafe(ports.narration, {
      mediaKind: "narration", text: scene.narration, sceneId: scene.id,
    });
    const estimate = estimateResult.cost;
    const started = now();
    const outcome = await executeWithFallback(
      {
        mediaKind: "narration", width: 0, height: 0, text: scene.narration,
        rightsRequirement: script.rightsRequirement ?? "any",
        licenseRequirement: script.licenseRequirement ?? "any",
      },
      {
        kind: "narration", text: scene.narration,
        ...(scene.speaker?.voice ? { voice: scene.speaker.voice } : {}),
        ...(scene.speaker?.rate ? { rate: scene.speaker.rate } : {}),
      },
      narrationRegistry.list(),
      cheapestPolicy,
    );
    if (!outcome.ok) {
      return err({
        kind: "provider",
        message:
          `场景 ${scene.id} 配音无可行通道（rights=${script.rightsRequirement ?? "any"}, ` +
          `license=${script.licenseRequirement ?? "any"}）: ${JSON.stringify(outcome.attempts)}`,
      });
    }
    const synthesis = outcome.result.value;
    const appended = await store.appendLedger(meta.id, {
      id: `ledger-${hashJson({ project: meta.id, scene: scene.id, kind: "narration", at: started }).slice(0, 16)}`,
      actionKind: "narration",
      providerId: outcome.result.providerId,
      sceneId: scene.id,
      estimate,
      actual: synthesis.cost,
      estimateSource: "provider-estimate",
      outcome: "succeeded",
      recordedAtMs: now(),
      ...(estimateResult.failure ? { detail: estimateResult.failure } : {}),
    });
    if (!appended.ok) return appended;
    const narrationHash = await store.putBlob(synthesis.bytes);
    if (!narrationHash.ok) return narrationHash;
    const registered = await bus.registerAsset(meta.id, {
      hash: narrationHash.value,
      mediaType: synthesis.mediaType,
      byteLength: synthesis.bytes.length,
      provenance: synthesis.provenance,
    });
    if (!registered.ok) return registered;
    const durationSeconds = await ports.probeDurationSeconds(store.blobPath(narrationHash.value));
    if (!durationSeconds.ok) return durationSeconds;
    const durationTicks =
      quantizeUpToFrame(Math.ceil(durationSeconds.value * 120000) as Tick, rate.value) + perFrame;
    Object.assign(entry, {
      id: scene.id, title: scene.title, subtitle: scene.subtitle,
      narration: scene.narration, durationTicks, narrationAsset: narrationHash.value,
    });
    if (
      synthesis.wordBoundaries.length > 0 &&
      synthesis.wordBoundaries.every(
        (w) => w.offsetTicks >= 0 && w.durationTicks > 0 &&
          w.offsetTicks + w.durationTicks <= durationTicks,
      )
    ) {
      entry["narrationWords"] = synthesis.wordBoundaries.map((w) => ({ ...w }));
    }
    }
    if (scene.visual) {
      const loaded = await readContainedRecipeFile(baseDir, scene.visual.file, MEDIA_TYPES);
      if (!loaded.ok) return loaded;
      const { bytes, mediaType } = loaded.value;
      const visualHash = await store.putBlob(bytes);
      if (!visualHash.ok) return visualHash;
      const visualRegistered = await bus.registerAsset(meta.id, {
        hash: visualHash.value, mediaType, byteLength: bytes.length,
        provenance: {
          source: scene.visual.source, license: scene.visual.license,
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
    if (scene.speaker) {
      entry["speaker"] = { id: scene.speaker.id, name: scene.speaker.name };
    }
    if (scene.generation) {
      entry["generation"] = {
        prompt: scene.generation.prompt,
        kind: scene.generation.kind,
        characterIds: [...scene.generation.characterIds],
        keyframe: scene.generation.keyframe,
        ...(scene.generation.groupId ? { groupId: scene.generation.groupId } : {}),
      };
    }
    sceneEntries.push(entry);
  }
  const structure = await dispatchLayer(bus, meta.id, "structure", 10, "structure", author,
    { scenes: sceneEntries }, "生成配方分镜结构（配音主时钟定长）");
  if (!structure.ok) return structure;

  if (script.variants && script.variants.length > 0) {
    const opinions: Record<string, JsonValue> = {};
    for (const variant of script.variants as readonly ExplainerVariant[]) {
      opinions[`variant.${variant.name}.canvas`] = { width: variant.width, height: variant.height };
      opinions[`variant.${variant.name}.subtitle`] = { ...variant.subtitle };
    }
    const r = await dispatchLayer(bus, meta.id, "variants", 15, "variants", author,
      opinions, "生成配方多规格派生意见");
    if (!r.ok) return r;
  }
  const configOpinions: Record<string, JsonValue> = {};
  if (script.providerId) configOpinions["runtime"] = { providerId: script.providerId };
  if (script.generationProviderId) {
    configOpinions["generation"] = { providerId: script.generationProviderId };
  }
  if (script.budget) configOpinions["budget"] = { ...script.budget };
  if (Object.keys(configOpinions).length > 0) {
    const r = await dispatchLayer(bus, meta.id, "config", 20, "config", author,
      configOpinions, "生成配方 runtime 锁定/预算意见");
    if (!r.ok) return r;
  }
  {
    // scriptIr + generationPlan 意见恒落盘（ADR-024）：resume/发单门/
    // 渲染门凭此判定验证镜与候选数，订单 cues/quality 由此派生。
    // 漫剧 extraOpinions.scriptIr 为真 IR 优先；生成脚本用入口 IR。
    const opinions: Record<string, JsonValue> = {
      ...(script.extraOpinions ?? {}),
      scriptIr: (script.extraOpinions?.["scriptIr"] ??
        JSON.parse(JSON.stringify(ir.value)) as JsonValue),
      generationPlan: {
        ...(script.verificationShotId !== undefined
          ? { verificationShotId: script.verificationShotId }
          : {}),
        takesPerShot: script.takesPerShot ?? DEFAULT_TAKES_PER_SHOT,
      },
    };
    const r = await dispatchLayer(bus, meta.id, "longform", 25, "longform", author,
      opinions, "长视频业务模型意见（剧本 IR/生成计划/圣经引用）");
    if (!r.ok) return r;
  }
  if (script.music) {
    const opinions: Record<string, JsonValue> = {
      musicClock: JSON.parse(JSON.stringify(script.music.clock)) as JsonValue,
    };
    if (script.music.trackFile) {
      const track = script.music.trackFile;
      const loaded = await readContainedRecipeFile(baseDir, track.file, MEDIA_TYPES);
      if (!loaded.ok) return loaded;
      const hash = await store.putBlob(loaded.value.bytes);
      if (!hash.ok) return hash;
      const registered = await bus.registerAsset(meta.id, {
        hash: hash.value, mediaType: loaded.value.mediaType,
        byteLength: loaded.value.bytes.length,
        provenance: {
          source: track.source, license: track.license,
          rights: track.rights ?? "unknown",
          cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
        },
      });
      if (!registered.ok) return registered;
      opinions["musicTrack"] = {
        assetHash: hash.value, bpm: script.music.clock.bpm,
        offsetTicks: track.offsetTicks ?? 0,
        gainPermille: track.gainPermille ?? 1000,
        ...(track.beatMap
          ? { beatMap: JSON.parse(JSON.stringify(track.beatMap)) as JsonValue }
          : {}),
      };
    }
    const r = await dispatchLayer(bus, meta.id, "music", 26, "music", author,
      opinions, "音乐节拍主时钟意见（ADR-019）");
    if (!r.ok) return r;
  }
  return continueGeneratedRecipe(store, bus, ports, {
    projectId: meta.id,
    outputName: options.outputName ?? "generated.mp4",
    renderVariants: options.renderVariants ?? true,
    author,
    ...(options.approver !== undefined ? { approver: options.approver } : {}),
    ...(options.autoApprove !== undefined ? { autoApprove: options.autoApprove } : {}),
    ...((options.generationProviderId ?? script.generationProviderId)
      ? { generationProviderId: (options.generationProviderId ?? script.generationProviderId) as string }
      : {}),
    rightsRequirement: script.rightsRequirement ?? "any",
    licenseRequirement: script.licenseRequirement ?? "any",
    ...(script.providerId ? { renderProviderId: script.providerId } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onStage ? { onStage: options.onStage } : {}),
  });
}

export interface ContinueGeneratedOptions {
  readonly projectId: ProjectId;
  readonly outputName?: string;
  readonly renderVariants?: boolean;
  readonly author?: string;
  /** 代批审批人（须与 author 不同）；缺省停在 awaiting-approval。 */
  readonly approver?: string;
  /** 显式自批标志：true 时以 approver（缺省 author）代批并留痕。 */
  readonly autoApprove?: boolean;
  readonly generationProviderId?: string;
  readonly rightsRequirement?: "any" | "commercial-confirmed";
  readonly licenseRequirement?: "any" | "permissive-only";
  readonly renderProviderId?: string;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: string, detail: string) => void;
}

/**
 * 继续生成闭环（外部交付/审批/QA/挑片后 resume 入口）：整批双锚
 * 关键帧→成对审批→验证镜→多候选→挑片→回填→多规格渲染→QA。
 * 已完成的阶段凭状态跳过（幂等续跑）；停点 awaiting-fulfillment/
 * awaiting-approval/awaiting-verification/awaiting-selection。
 */
export async function continueGeneratedRecipe(
  store: FileStore,
  bus: CommandBus,
  ports: GeneratedPorts,
  options: ContinueGeneratedOptions,
): Promise<Result<GeneratedReport>> {
  const author = options.author ?? "recipe";
  // 代批语义：显式 approver 且与 author 不同，或显式 autoApprove，
  // 才代批；否则关键帧提案停在 awaiting-approval 等外部审批。
  const canAutoApprove =
    options.autoApprove === true ||
    (options.approver !== undefined && options.approver !== author);
  const approver = options.approver ?? author;
  const projectId = options.projectId;
  const service = new AirReelService(store, bus, {
    generationProviders: ports.generationProviders,
    ...(ports.now ? { now: ports.now } : {}),
  });
  const revision = async (): Promise<Result<number>> => {
    const state = await bus.state(projectId);
    return state.ok ? ok(state.value.revision) : state;
  };

  const fulfillOne = async (
    record: FulfillmentRecord,
  ): Promise<Result<FulfillmentRecord | "awaiting">> => {
    if (record.status === "fulfilled") return ok(record);
    if (record.status !== "requested") {
      return err({
        kind: "conflict",
        message: `履约单 ${record.request.id} 状态 ${record.status}，请改提示词后重发或处理后 resume`,
      });
    }
    const provider = ports.generationProviders.find((p) => p.id === record.request.providerId);
    let delivery: {
      bytes: Uint8Array; mediaType: string; license: string;
      rights: AssetRights; deliveredBy: string; cost?: CostVector;
      params?: Readonly<Record<string, string>>;
      actualPrompt?: string; firstLastFrameUsed?: boolean; note?: string;
    } | null = null;
    if (provider?.fulfillment === "automatic-api") {
      // 自动生成口即契约 execute 的 generation 变体（ADR-016）。
      let outcome: Awaited<ReturnType<typeof provider.execute>>;
      try {
        outcome = await provider.execute({ kind: "generation", request: record.request });
      } catch (e) {
        return err({
          kind: "provider",
          message: `生成 Provider ${provider.id} 抛错: ${mapErrorSafe(provider, e).message}`,
        });
      }
      if (!outcome.ok) {
        return err({
          kind: "provider",
          message: `生成 Provider ${provider.id} 失败: ${outcome.error.message}`,
        });
      }
      if (outcome.value.kind !== "generation") {
        return err({
          kind: "provider",
          message:
            `生成 Provider ${provider.id} execute 产出 kind ${outcome.value.kind} ` +
            `与请求 kind generation 不匹配（契约违规）`,
        });
      }
      delivery = {
        bytes: outcome.value.bytes,
        mediaType: outcome.value.mediaType,
        license: outcome.value.license,
        rights: outcome.value.rights,
        deliveredBy: provider.id,
        cost: outcome.value.cost,
        ...(outcome.value.params ? { params: outcome.value.params } : {}),
        ...(outcome.value.actualPrompt ? { actualPrompt: outcome.value.actualPrompt } : {}),
        ...(outcome.value.firstLastFrameUsed !== undefined
          ? { firstLastFrameUsed: outcome.value.firstLastFrameUsed } : {}),
        ...(outcome.value.note ? { note: outcome.value.note } : {}),
      };
    } else if (ports.fulfillmentDriver) {
      const driven = await ports.fulfillmentDriver(record.request);
      if (!driven.ok) return driven;
      delivery = driven.value;
    } else {
      return ok("awaiting");
    }
    const rev = await revision();
    if (!rev.ok) return rev;
    const delivered = await service.deliverFulfillment(
      projectId,
      record.request.id,
      {
        bytesBase64: Buffer.from(delivery.bytes).toString("base64"),
        mediaType: delivery.mediaType,
        license: delivery.license,
        rights: delivery.rights,
        deliveredBy: delivery.deliveredBy,
        ...(delivery.cost ? { cost: delivery.cost } : {}),
        ...(delivery.params ? { params: delivery.params } : {}),
        ...(delivery.actualPrompt ? { actualPrompt: delivery.actualPrompt } : {}),
        ...(delivery.firstLastFrameUsed !== undefined
          ? { firstLastFrameUsed: delivery.firstLastFrameUsed } : {}),
        ...(delivery.note ? { note: delivery.note } : {}),
      },
      `deliver-${record.request.id}`,
      rev.value,
    );
    if (!delivered.ok) return delivered;
    const records = await store.readFulfillments(projectId);
    if (!records.ok) return records;
    const updated = records.value.find((r) => r.request.id === record.request.id);
    return updated ? ok(updated) : err({ kind: "not-found", message: "交付后履约单消失" });
  };

  const generationProviderId = async (): Promise<string | undefined> => {
    if (options.generationProviderId) return options.generationProviderId;
    const state = await bus.state(projectId);
    if (!state.ok) return undefined;
    const raw = state.value.resolved["generation"];
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const pid = (raw as Record<string, JsonValue>)["providerId"];
      if (typeof pid === "string" && pid !== "") return pid;
    }
    return undefined;
  };

  const requestAndFulfill = async (
    sceneId: string,
    stage: "keyframe" | "visual",
    slot: {
      readonly candidateIndex?: number;
      readonly anchorRole?: "first-frame" | "last-frame";
    } = {},
  ): Promise<Result<FulfillmentRecord | "awaiting">> => {
    const swept = await service.sweepFulfillments(projectId);
    if (!swept.ok) return swept;
    const records = swept.value;
    const prior = records.filter(
      (r) => r.request.sceneId === sceneId && r.request.stage === stage &&
        r.request.candidateIndex === (slot.candidateIndex ?? null) &&
        r.request.anchorRole === (slot.anchorRole ?? null),
    );
    const reusable = [...prior].reverse().find(
      (r) => r.status === "requested" || r.status === "fulfilled",
    );
    // 已交付但提示词已变（promptHash 与当前合成不一致）不可复用，须新单。
    let record: FulfillmentRecord | undefined;
    if (reusable) {
      const state = await bus.state(projectId);
      if (!state.ok) return state;
      const scenes = projectScenes(state.value);
      if (!scenes.ok) return scenes;
      const scene = scenes.value.find((s) => s.id === sceneId);
      const characters = projectCharacters(state.value);
      if (!characters.ok) return characters;
      const composed = scene ? composeGenerationPrompt(scene, characters.value) : null;
      if (composed?.ok && reusable.request.promptHash ===
          hashJson({
            prompt: composed.value.prompt,
            negativePrompt: composed.value.negativePrompt,
            referenceAssets: [...composed.value.referenceAssets],
            characterFingerprint: composed.value.characterFingerprint,
          })) {
        record = reusable;
      }
    }
    if (!record) {
      const rev = await revision();
      if (!rev.ok) return rev;
      const requested = await service.requestGeneration(
        projectId,
        {
          sceneId, stage,
          ...(slot.candidateIndex !== undefined
            ? { candidateIndex: slot.candidateIndex } : {}),
          ...(slot.anchorRole ? { anchorRole: slot.anchorRole } : {}),
          ...((await generationProviderId())
            ? { providerId: (await generationProviderId()) as string } : {}),
          rightsRequirement: options.rightsRequirement ?? "any",
          licenseRequirement: options.licenseRequirement ?? "any",
        },
        `gen-req-${sceneId}-${stage}-${slot.candidateIndex ?? slot.anchorRole ?? "x"}-${prior.length}-${rev.value}`,
        rev.value,
      );
      if (!requested.ok) return requested;
      const summary = (requested.value as { fulfillment: { id: string } }).fulfillment;
      const all = await store.readFulfillments(projectId);
      if (!all.ok) return all;
      record = all.value.find((r) => r.request.id === summary.id);
      if (!record) return err({ kind: "not-found", message: "请求单落盘后消失" });
    }
    return fulfillOne(record);
  };

  const awaitingReport = async (
    pending: readonly FulfillmentRecord[],
    detail: string,
  ): Promise<Result<GeneratedReport>> => {
    const rev = await revision();
    if (!rev.ok) return rev;
    return ok({
      status: "awaiting-fulfillment",
      project: projectId,
      revision: rev.value,
      pending: pending.map((r) => ({
        id: r.request.id, sceneId: r.request.sceneId, shotId: r.request.shotId,
        stage: r.request.stage, candidateIndex: r.request.candidateIndex,
        anchorRole: r.request.anchorRole, verification: r.request.verification,
        providerId: r.request.providerId, prompt: r.request.prompt,
      })),
      detail,
    });
  };

  // 生成组清单（组代表=首成员，shotId=groupId??sceneId）：闭环
  // 以镜（组）为单位推进，不逐句重复生成/挑片。
  const generationGroupList = async (): Promise<Result<
    readonly { shotId: string; representativeId: string; memberIds: readonly string[] }[]
  >> => {
    const state = await bus.state(projectId);
    if (!state.ok) return state;
    const scenes = projectScenes(state.value);
    if (!scenes.ok) return scenes;
    const groups = generationGroups(scenes.value);
    if (!groups.ok) return groups;
    const seen = new Set<string>();
    const out: { shotId: string; representativeId: string; memberIds: readonly string[] }[] = [];
    for (const scene of scenes.value) {
      if (!scene.generation) continue;
      const shotId = scene.generation.groupId ?? scene.id;
      if (seen.has(shotId)) continue;
      seen.add(shotId);
      const members = groups.value.get(shotId) ?? [scene];
      out.push({
        shotId,
        representativeId: (members[0] as (typeof members)[number]).id,
        memberIds: members.map((m) => m.id),
      });
    }
    return ok(out);
  };
  const planOf = async () => {
    const state = await bus.state(projectId);
    if (!state.ok) return state;
    return projectGenerationPlan(state.value);
  };
  const selectedTakeOf = async (shotId: string) => {
    const sets = await store.readTakeSets(projectId);
    if (!sets.ok) return sets;
    const set = sets.value.find((s) => s.shotId === shotId) ?? null;
    return ok({ set, selected: set ? selectedTake(set) : null });
  };

  // ---- 阶段 K1：整批关键帧双单发单/履约（ADR-019/025）----
  // 聊天中介无驱动时先为全部待生成组发首尾双单再挂起，履约方
  // 一次拿到整批；有驱动/自动通道同步履约。已批组跳过。
  const groupListResult = await generationGroupList();
  if (!groupListResult.ok) return groupListResult;
  const groupList = groupListResult.value;
  const keyframePairs = new Map<string, { firstId: string; lastId: string; firstAsset: string }>();
  {
    let awaiting = false;
    for (const group of groupList) {
      if (options.signal?.aborted) {
        return err({ kind: "capability", message: "配方运行已取消" });
      }
      const state = await bus.state(projectId);
      if (!state.ok) return state;
      const scenes = projectScenes(state.value);
      if (!scenes.ok) return scenes;
      const scene = scenes.value.find((s) => s.id === group.representativeId);
      if (!scene?.generation?.keyframe) continue;
      const characters = projectCharacters(state.value);
      if (!characters.ok) return characters;
      const composed = composeGenerationPrompt(scene, characters.value);
      if (!composed.ok) return composed;
      const gate = checkKeyframeGate(state.value, scene, composed.value);
      if (gate.ok && gate.value) {
        keyframePairs.set(group.shotId, {
          firstId: gate.value.first.requestId,
          lastId: gate.value.last.requestId,
          firstAsset: gate.value.first.assetHash,
        });
        continue;
      }
      options.onStage?.("keyframe", `镜头 ${group.shotId} 首尾双锚关键帧请求`);
      const first = await requestAndFulfill(scene.id, "keyframe", { anchorRole: "first-frame" });
      if (!first.ok) return first;
      const last = await requestAndFulfill(scene.id, "keyframe", { anchorRole: "last-frame" });
      if (!last.ok) return last;
      if (first.value === "awaiting" || last.value === "awaiting") {
        awaiting = true;
        continue;
      }
      if (first.value.status !== "fulfilled" || last.value.status !== "fulfilled") {
        return err({
          kind: "conflict",
          message: `关键帧双单状态 ${first.value.status}/${last.value.status}（镜头 ${group.shotId}）`,
        });
      }
      keyframePairs.set(group.shotId, {
        firstId: first.value.request.id,
        lastId: last.value.request.id,
        firstAsset: first.value.delivery.assetHash,
      });
    }
    if (awaiting) {
      const swept = await service.sweepFulfillments(projectId);
      if (!swept.ok) return swept;
      return awaitingReport(
        swept.value.filter((r) => r.status === "requested"),
        "关键帧双锚待聊天中介履约：经 fulfillment_deliver 交付首尾双单后 resume（成对审批仍走提案）",
      );
    }
  }

  // ---- 阶段 K2：关键帧双锚成对提案 → 审批 → 应用 ----
  // 默认不自批：无显式代批资格时停在 awaiting-approval（整批
  // 提案一并列出），外部 approve 后 resume 直接应用已批提案。
  {
    const pendingApprovals: {
      proposalId: string; proposalHash: string; sceneId: string;
      firstFulfillmentId: string; lastFulfillmentId: string; author: string;
    }[] = [];
    for (const group of groupList) {
      const pair = keyframePairs.get(group.shotId);
      if (!pair) continue;
      const state = await bus.state(projectId);
      if (!state.ok) return state;
      const scenes = projectScenes(state.value);
      if (!scenes.ok) return scenes;
      const scene = scenes.value.find((s) => s.id === group.representativeId);
      if (!scene?.generation?.keyframe) continue;
      const characters = projectCharacters(state.value);
      if (!characters.ok) return characters;
      const composed = composeGenerationPrompt(scene, characters.value);
      if (!composed.ok) return composed;
      if (checkKeyframeGate(state.value, scene, composed.value).ok) continue;
      const findProposal = async (): Promise<Result<Proposal | undefined>> => {
        const proposals = await bus.proposals(projectId);
        if (!proposals.ok) return proposals;
        return ok(proposals.value.find((p) =>
          p.commands.some((c) => {
            if (c.body.kind !== "add-layer") return false;
            const keyframes = c.body.layer.opinions["keyframes"];
            if (!isRecord(keyframes)) return false;
            const entry = keyframes[scene.id];
            return isRecord(entry) && isRecord(entry["first"]) &&
              entry["first"]["requestId"] === pair.firstId &&
              isRecord(entry["last"]) && entry["last"]["requestId"] === pair.lastId;
          })));
      };
      let proposalResult = await findProposal();
      if (!proposalResult.ok) return proposalResult;
      if (!proposalResult.value) {
        const rev = await revision();
        if (!rev.ok) return rev;
        const proposed = await service.keyframePropose(
          projectId, pair.firstId, pair.lastId, author,
          `keyframe-propose-${pair.firstId}-${pair.lastId}`, rev.value,
        );
        if (!proposed.ok) return proposed;
        proposalResult = await findProposal();
        if (!proposalResult.ok) return proposalResult;
      }
      const proposal = proposalResult.value;
      if (!proposal) return err({ kind: "not-found", message: "关键帧提案落盘后消失" });
      if (proposal.status === "rejected" || proposal.status === "invalidated") {
        return err({
          kind: "conflict",
          message:
            `关键帧提案 ${proposal.id} 已${proposal.status === "rejected" ? "被拒绝" : "失效"}：` +
            `请改提示词后重新请求关键帧双单，或处理提案后 resume`,
        });
      }
      if (proposal.status === "applied") {
        return err({
          kind: "conflict",
          message:
            `关键帧提案 ${proposal.id} 已应用但双锚门未通过（提示词/角色已变化）：` +
            `请重新请求关键帧双单并审批，或改回原提示词`,
        });
      }
      if (proposal.status === "proposed") {
        if (!canAutoApprove) {
          pendingApprovals.push({
            proposalId: proposal.id,
            proposalHash: proposalHash(proposal),
            sceneId: scene.id,
            firstFulfillmentId: pair.firstId,
            lastFulfillmentId: pair.lastId,
            author: proposal.author,
          });
          continue;
        }
        options.onStage?.(
          "keyframe-approve",
          `镜头 ${group.shotId} 关键帧双锚代批（approver=${approver}` +
            `${options.autoApprove === true ? ", autoApprove" : ""}）`,
        );
        const rev = await revision();
        if (!rev.ok) return rev;
        const approved = await service.approve(
          projectId, proposal.id, proposalHash(proposal),
          `keyframe-approve-${pair.firstId}-${approver}`, rev.value, approver,
        );
        if (!approved.ok) return approved;
      }
      // approved / partially-applied（外部已批或刚代批）：应用放行。
      const rev = await revision();
      if (!rev.ok) return rev;
      const applied = await service.apply(
        projectId, proposal.id, null,
        `keyframe-apply-${pair.firstId}`, rev.value,
      );
      if (!applied.ok) return applied;
    }
    if (pendingApprovals.length > 0) {
      const rev = await revision();
      if (!rev.ok) return rev;
      return ok({
        status: "awaiting-approval",
        project: projectId,
        revision: rev.value,
        pending: pendingApprovals,
        detail:
          `关键帧双锚提案 ${pendingApprovals.map((p) => p.proposalId).join(", ")} 待成对审批：` +
          `外部 approve 后 resume 放行；或显式传入与作者不同的 approver / autoApprove 代批`,
      });
    }
  }

  // ---- 阶段 V/A：visual 多候选（验证镜先行，ADR-024）----
  const plan = await planOf();
  if (!plan.ok) return plan;
  const ensureVisualCandidates = async (
    group: (typeof groupList)[number],
  ): Promise<Result<"done" | "awaiting">> => {
    const selected = await selectedTakeOf(group.shotId);
    if (!selected.ok) return selected;
    if (selected.value.selected) return ok("done");
    let awaiting = false;
    for (let candidateIndex = 0; candidateIndex < plan.value.takesPerShot; candidateIndex++) {
      if (options.signal?.aborted) {
        return err({ kind: "capability", message: "配方运行已取消" });
      }
      options.onStage?.(
        "generation",
        `镜头 ${group.shotId} visual 候选 ${candidateIndex + 1}/${plan.value.takesPerShot}`,
      );
      const visual = await requestAndFulfill(group.representativeId, "visual", { candidateIndex });
      if (!visual.ok) return visual;
      if (visual.value === "awaiting") {
        awaiting = true;
        continue;
      }
      if (visual.value.status !== "fulfilled") {
        return err({ kind: "conflict", message: `生成履约单状态 ${visual.value.status}` });
      }
    }
    return ok(awaiting ? "awaiting" : "done");
  };
  const awaitingFulfillmentNow = async (detail: string) => {
    const swept = await service.sweepFulfillments(projectId);
    if (!swept.ok) return swept;
    return awaitingReport(swept.value.filter((r) => r.status === "requested"), detail);
  };
  if (plan.value.verificationShotId !== undefined) {
    const verificationGroup = groupList.find(
      (g) => g.shotId === plan.value.verificationShotId,
    );
    if (!verificationGroup) {
      return err({
        kind: "not-found",
        message: `验证镜 ${plan.value.verificationShotId} 不在生成组清单（generationPlan 与场景不一致）`,
      });
    }
    const ensured = await ensureVisualCandidates(verificationGroup);
    if (!ensured.ok) return ensured;
    if (ensured.value === "awaiting") {
      return awaitingFulfillmentNow(
        "验证镜 visual 候选待聊天中介履约：交付后 QA 动态项判定+挑片，再 resume 放行整批",
      );
    }
    const sets = await store.readTakeSets(projectId);
    if (!sets.ok) return sets;
    const checks = await store.readContinuityChecks(projectId);
    if (!checks.ok) return checks;
    const verificationSet = sets.value.find(
      (s) => s.shotId === plan.value.verificationShotId,
    ) ?? null;
    if (!verificationPassed(verificationSet, checks.value)) {
      const rev = await revision();
      if (!rev.ok) return rev;
      return ok({
        status: "awaiting-verification",
        project: projectId,
        revision: rev.value,
        pending: [{
          shotId: verificationGroup.shotId,
          takeIds: verificationSet?.takes.map((t) => t.id) ?? [],
          selectedTakeId: verificationSet?.selectedTakeId ?? null,
        }],
        detail:
          `验证镜 ${verificationGroup.shotId} 未通过：continuity_record 带 takeId 逐项判定` +
          `（动态五项覆盖）+ take_select 挑片，选中 take QA 总判定 pass 且动态项全 pass ` +
          `后 resume 放行其余镜；不过则改 cues/提示词重抽验证镜，不整批陪葬`,
      });
    }
  }
  {
    let awaiting = false;
    for (const group of groupList) {
      const ensured = await ensureVisualCandidates(group);
      if (!ensured.ok) return ensured;
      if (ensured.value === "awaiting") awaiting = true;
    }
    if (awaiting) {
      return awaitingFulfillmentNow(
        "生成镜头 visual 候选待聊天中介履约：经 fulfillment_deliver 交付（自动记 take）后 resume",
      );
    }
  }

  // ---- 阶段 S：逐镜挑片门（未挑片不回填、不渲染）----
  const generatedAssets = new Map<string, { asset: string; kind: string; keyframe?: string }>();
  {
    const unselected: { shotId: string; takeIds: readonly string[]; selectedTakeId: null }[] = [];
    const state = await bus.state(projectId);
    if (!state.ok) return state;
    const scenes = projectScenes(state.value);
    if (!scenes.ok) return scenes;
    for (const group of groupList) {
      const selected = await selectedTakeOf(group.shotId);
      if (!selected.ok) return selected;
      if (!selected.value.selected) {
        unselected.push({
          shotId: group.shotId,
          takeIds: selected.value.set?.takes.map((t) => t.id) ?? [],
          selectedTakeId: null,
        });
        continue;
      }
      const representative = scenes.value.find((s) => s.id === group.representativeId);
      for (const memberId of group.memberIds) {
        generatedAssets.set(memberId, {
          asset: selected.value.selected.assetHash,
          kind: representative?.generation?.kind ?? selected.value.selected.mediaKind,
          ...(keyframePairs.has(group.shotId)
            ? { keyframe: (keyframePairs.get(group.shotId) as { firstAsset: string }).firstAsset }
            : {}),
        });
      }
    }
    if (unselected.length > 0) {
      const rev = await revision();
      if (!rev.ok) return rev;
      return ok({
        status: "awaiting-selection",
        project: projectId,
        revision: rev.value,
        pending: unselected,
        detail:
          `镜头 ${unselected.map((u) => u.shotId).join(", ")} 未挑片：continuity_record 带 takeId ` +
          `判定（动态五项覆盖）+ take_select 选中后 resume；未挑片不静默用首条冒充成品`,
      });
    }
  }

  // 混排回填：选中 take 成品进场景意见（代码镜头不动），一层
  // 命令可回滚；已回填同素材跳过（幂等续跑不重复落层）。
  {
    const state = await bus.state(projectId);
    if (!state.ok) return state;
    const scenes = projectScenes(state.value);
    if (!scenes.ok) return scenes;
    const needsBackfill = scenes.value.some((s) => {
      const gen = generatedAssets.get(s.id);
      return gen !== undefined && s.visualAsset !== gen.asset;
    });
    if (needsBackfill) {
    const nextScenes = scenes.value.map((s) => {
      const gen = generatedAssets.get(s.id);
      return gen
        ? { ...s, visualAsset: gen.asset as never, visualKind: gen.kind as "image" | "video" }
        : s;
    });
    const strength = Math.max(0, ...state.value.layers.map((l) => l.strength)) + 10;
    const r = await dispatchLayer(
      bus, projectId, `generated-${state.value.revision}`, strength, "generation", author,
      { scenes: nextScenes.map(sceneToOpinionJson) },
      "生成配方混排回填（选中 take 冻结素材进分镜）",
    );
    if (!r.ok) return r;
    }
  }

  const state = await bus.state(projectId);
  if (!state.ok) return state;
  const scenes = projectScenes(state.value);
  if (!scenes.ok) return scenes;
  const totalDurationTicks = scenes.value.reduce((a, s) => a + s.durationTicks, 0);
  const variantNames: readonly (string | null)[] = options.renderVariants === false
    ? [null]
    : [null, ...listVariants(state.value)];
  const outputNameResult = validateOutputName(options.outputName ?? "generated.mp4");
  if (!outputNameResult.ok) return outputNameResult;
  const outputName = outputNameResult.value;
  const renders: Extract<GeneratedReport, { status: "completed" }>["renders"][number][] = [];
  for (const variant of variantNames) {
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "配方运行已取消" });
    }
    options.onStage?.("render", variant ?? "base");
    const outcome = await ports.render(
      projectId,
      variant === null ? outputName : `${variant}-${outputName}`,
      {
        variant,
        ...(options.renderProviderId ? { providerId: options.renderProviderId } : {}),
        licenseRequirement: options.licenseRequirement ?? "any",
        rightsRequirement: options.rightsRequirement ?? "any",
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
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
  const finalState = await bus.state(projectId);
  if (!finalState.ok) return finalState;
  return ok({
    status: "completed",
    project: projectId,
    revision: finalState.value.revision,
    stateHash: stateHash(finalState.value),
    totalDurationTicks,
    generated: [...generatedAssets.entries()].map(([sceneId, gen]) => ({
      sceneId,
      ...(gen.keyframe ? { keyframeAsset: gen.keyframe } : {}),
      visualAsset: gen.asset,
      visualKind: gen.kind,
    })),
    renders,
  });
}

export async function runGeneratedFromFile(
  store: FileStore,
  bus: CommandBus,
  scriptPath: string,
  ports: GeneratedPorts,
  options: RunGeneratedOptions = {},
): Promise<Result<GeneratedReport>> {
  const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
  const script = parseGeneratedScript(raw);
  if (!script.ok) return script;
  return runGeneratedRecipe(store, bus, script.value, ports, {
    baseDir: dirname(resolve(scriptPath)),
    ...options,
  });
}
