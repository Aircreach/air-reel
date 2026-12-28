// demo：从 manifest 建项目。配音经协商真调用 TTS Provider 生成（不再用
// 预生成素材），真实音频时长量化到帧网格决定镜头时长（配音主时钟，docs/00）。
// 视觉镜头素材（图片/视频）登记出处后与代码镜头混排。
import { readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import {
  err,
  frameRate,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  quantizeUpToFrame,
  ticksPerFrame,
  type JsonValue,
  type Result,
  type Tick,
} from "@aircreach/air-reel-core";
import {
  stateHash,
  type Command,
  type Layer,
  type ProjectMeta,
} from "@aircreach/air-reel-domain";
import {
  ProviderRegistry,
  cheapestPolicy,
  executeWithFallback,
  type RightsRequirement,
} from "@aircreach/air-reel-engine";
import { PluginHost, type CommandBus, type FileStore } from "@aircreach/air-reel-platform";
import {
  createEdgeTtsProvider,
  edgeTtsProvenance,
  type SynthesisResult,
} from "@aircreach/air-reel-providers-edge-tts";
import { probeDurationSeconds } from "./ffmpeg.js";

interface DemoVisual {
  readonly file: string;
  readonly kind: "image" | "video";
  readonly source: string;
  readonly license: string;
  readonly generator?: string;
  readonly prompt?: string;
}
interface DemoScene {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly narration: string;
  readonly visual?: DemoVisual;
}
interface DemoManifest {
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
  /** 用途权利要求：commercial-confirmed 时未明示通道被协商过滤（可能无可行通道）。 */
  readonly rightsRequirement?: RightsRequirement;
  readonly scenes: readonly DemoScene[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const reqString = (r: Record<string, unknown>, key: string): Result<string> =>
  typeof r[key] === "string" && r[key] !== ""
    ? ok(r[key] as string)
    : err({ kind: "validation", message: `manifest.${key} 必须是非空字符串` });

/** manifest 跨边界运行时校验（类型不冒充防线）。 */
export function parseManifest(raw: unknown): Result<DemoManifest> {
  if (!isRecord(raw)) return err({ kind: "validation", message: "manifest 必须是对象" });
  const projectId = reqString(raw, "projectId");
  if (!projectId.ok) return projectId;
  const title = reqString(raw, "title");
  if (!title.ok) return title;
  const seed = reqString(raw, "seed");
  if (!seed.ok) return seed;
  if (!Array.isArray(raw["scenes"]) || raw["scenes"].length === 0) {
    return err({ kind: "validation", message: "manifest.scenes 必须是非空数组" });
  }
  const scenes: DemoScene[] = [];
  for (const [i, item] of raw["scenes"].entries()) {
    if (!isRecord(item)) {
      return err({ kind: "validation", message: `manifest.scenes[${i}] 必须是对象` });
    }
    const fields: Record<string, string> = {};
    for (const key of ["id", "title", "subtitle", "narration"] as const) {
      const value = reqString(item, key);
      if (!value.ok) return err({ kind: "validation", message: `scenes[${i}].${key} 不合法` });
      fields[key] = value.value;
    }
    let visual: DemoVisual | undefined;
    if (item["visual"] !== undefined) {
      const v = item["visual"];
      if (!isRecord(v)) {
        return err({ kind: "validation", message: `scenes[${i}].visual 必须是对象` });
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
      visual = {
        file: file.value,
        kind: v["kind"],
        source: source.value,
        license: license.value,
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
  let canvas: DemoManifest["canvas"];
  if (raw["canvas"] !== undefined) {
    const c = raw["canvas"];
    if (
      !isRecord(c) ||
      typeof c["width"] !== "number" ||
      typeof c["height"] !== "number" ||
      typeof c["fpsNum"] !== "number" ||
      typeof c["fpsDen"] !== "number"
    ) {
      return err({ kind: "validation", message: "manifest.canvas 形状不合法" });
    }
    canvas = {
      width: c["width"],
      height: c["height"],
      fpsNum: c["fpsNum"],
      fpsDen: c["fpsDen"],
    };
  }
  const rights = raw["rightsRequirement"];
  if (rights !== undefined && rights !== "any" && rights !== "commercial-confirmed") {
    return err({ kind: "validation", message: "manifest.rightsRequirement 不合法" });
  }
  return ok({
    projectId: projectId.value,
    title: title.value,
    seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(typeof raw["voice"] === "string" ? { voice: raw["voice"] } : {}),
    ...(typeof raw["rate"] === "string" ? { rate: raw["rate"] } : {}),
    ...(rights !== undefined ? { rightsRequirement: rights } : {}),
    scenes,
  });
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

export interface DemoReport {
  readonly project: string;
  readonly revision: number;
  readonly stateHash: string;
  readonly ttsProvider: string;
  readonly rightsRequirement: RightsRequirement;
  readonly totalDurationTicks: number;
  readonly scenes: readonly {
    readonly id: string;
    readonly durationTicks: number;
    readonly narrationAsset: string;
    readonly wordBoundaries: number;
    readonly attempts: number;
    readonly visualKind: string;
  }[];
}

export async function runDemo(
  store: FileStore,
  bus: CommandBus,
  manifestPath: string,
): Promise<Result<DemoReport>> {
  const raw: unknown = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  const manifest = parseManifest(raw);
  if (!manifest.ok) return manifest;
  const m = manifest.value;
  const projectId = parseProjectId(m.projectId);
  if (!projectId.ok) return projectId;
  const seed = parseSeed(m.seed);
  if (!seed.ok) return seed;
  const canvasSpec = m.canvas ?? { width: 1280, height: 720, fpsNum: 30, fpsDen: 1 };
  const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
  if (!rate.ok) return rate;
  const meta: ProjectMeta = {
    id: projectId.value,
    title: m.title,
    seed: seed.value,
    canvas: { width: canvasSpec.width, height: canvasSpec.height, frameRate: rate.value },
  };
  const created = await bus.createProject(meta);
  if (!created.ok) return created;

  // TTS 协商：注册真 Provider，权利要求进协商硬过滤，失败降级留痕。
  const edgeTts = createEdgeTtsProvider({
    ...(m.voice ? { voice: m.voice } : {}),
    ...(m.rate ? { rate: m.rate } : {}),
  });
  const registry = new ProviderRegistry();
  const registered = registry.register(edgeTts.contract);
  if (!registered.ok) return registered;
  const host = new PluginHost();
  host.grant(edgeTts.contract.id, [...edgeTts.contract.capabilities]);
  const context = host.contextFor(edgeTts.contract);
  if (!context.ok) return context;
  const rightsRequirement: RightsRequirement = m.rightsRequirement ?? "any";

  const baseDir = dirname(resolve(manifestPath));
  const perFrame = ticksPerFrame(rate.value);

  // 并发合成（上限 3）：配音主时钟，时长逐句实测。
  const syntheses: (SynthesisResult | null)[] = m.scenes.map(() => null);
  let cursor = 0;
  let synthError: Result<never> | null = null;
  const worker = async (): Promise<void> => {
    while (cursor < m.scenes.length && !synthError) {
      const index = cursor++;
      const scene = m.scenes[index] as DemoScene;
      const outcome = await executeWithFallback(
        { mediaKind: "narration", width: 0, height: 0, rightsRequirement },
        registry.list(),
        cheapestPolicy,
        async (provider) => {
          if (provider.id !== edgeTts.contract.id) {
            return { ok: false as const, error: new Error(`未知配音 Provider: ${provider.id}`) };
          }
          const r = await edgeTts.synthesize({ text: scene.narration });
          return r.ok
            ? { ok: true as const, value: r.value }
            : { ok: false as const, error: new Error(r.error.message) };
        },
      );
      if (!outcome.ok) {
        synthError = err({
          kind: "provider",
          message:
            `场景 ${scene.id} 配音无可行通道（rightsRequirement=${rightsRequirement}）: ` +
            JSON.stringify(outcome.attempts),
        });
        return;
      }
      syntheses[index] = outcome.result.value;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (synthError) return synthError;

  const sceneEntries: JsonValue[] = [];
  const reportScenes: DemoReport["scenes"][number][] = [];
  let totalDurationTicks = 0;
  for (const [index, scene] of m.scenes.entries()) {
    const synthesis = syntheses[index] as SynthesisResult;
    const narrationHash = await store.putBlob(synthesis.audio);
    if (!narrationHash.ok) return narrationHash;
    const registeredAsset = await bus.registerAsset(meta.id, {
      hash: narrationHash.value,
      mediaType: synthesis.mediaType,
      byteLength: synthesis.audio.length,
      provenance: edgeTtsProvenance(synthesis, scene.narration),
    });
    if (!registeredAsset.ok) return registeredAsset;
    // 主时钟：解码时长向上量化到帧网格 + 1 帧呼吸停顿，镜头不截断配音尾巴。
    const durationSeconds = await probeDurationSeconds(store.blobPath(narrationHash.value));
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
    if (scene.visual) {
      const bytes = await readFile(join(baseDir, scene.visual.file));
      const visualHash = await store.putBlob(bytes);
      if (!visualHash.ok) return visualHash;
      const mediaType = MEDIA_TYPES[extname(scene.visual.file).toLowerCase()];
      if (!mediaType) {
        return err({
          kind: "validation",
          message: `视觉素材扩展名不支持: ${scene.visual.file}`,
        });
      }
      const visualRegistered = await bus.registerAsset(meta.id, {
        hash: visualHash.value,
        mediaType,
        byteLength: bytes.length,
        provenance: {
          source: scene.visual.source,
          license: scene.visual.license,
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
      wordBoundaries: synthesis.boundaries.length,
      attempts: synthesis.attempts,
      visualKind: scene.visual?.kind ?? "code-scene",
    });
  }

  const layerId = parseLayerId("structure");
  if (!layerId.ok) return layerId;
  const layer: Layer = {
    id: layerId.value,
    strength: 10,
    scope: "structure",
    author: "air",
    locksScope: false,
    opinions: { scenes: sceneEntries },
  };
  const command: Command = {
    id: "cmd-structure" as Command["id"],
    expectedRevision: 0,
    author: "air",
    reason: "demo 分镜结构（配音主时钟定长）",
    scope: "structure",
    reversibility: "reversible",
    body: { kind: "add-layer", layer },
  };
  const state = await bus.dispatch(meta.id, command);
  if (!state.ok) return state;
  return ok({
    project: meta.id,
    revision: state.value.revision,
    stateHash: stateHash(state.value),
    ttsProvider: edgeTts.contract.id,
    rightsRequirement,
    totalDurationTicks,
    scenes: reportScenes,
  });
}
