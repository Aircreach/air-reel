// project：项目、意见层栈、解析（强意见胜出）、变体。禁止渲染知识。
import {
  err,
  frameRate,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  type FrameRate,
  type JsonValue,
  type LayerId,
  type ProjectId,
  type Result,
  type Schema,
  type Seed,
} from "@aircreach/air-reel-core";
import { sBool, sInt, sMap, sObject, sOptional, sRecord, sString } from "./schema-impl.js";

export interface Canvas {
  readonly width: number;
  readonly height: number;
  readonly frameRate: FrameRate;
}

/** 画布上限 8K UHD：防误填天文尺寸把渲染资源打爆（边界执法）。 */
export const MAX_CANVAS_WIDTH = 7680;
export const MAX_CANVAS_HEIGHT = 4320;

/**
 * 画布尺寸唯一校验：正偶数整数（yuv420p 色度子采样要求偶数边长，
 * 奇数边长在编码期才爆，入口拒绝并给出路）且不超 8K 上限。
 * create_project / CLI init / meta 落盘读回 / 变体意见共用一份。
 */
export function validateCanvasDimensions(
  width: number,
  height: number,
): Result<{ readonly width: number; readonly height: number }> {
  if (
    !Number.isInteger(width) || !Number.isInteger(height) ||
    width <= 0 || height <= 0 || width % 2 !== 0 || height % 2 !== 0
  ) {
    return err({
      kind: "validation",
      message: `画布尺寸必须是正偶数整数: ${String(width)}x${String(height)}`,
    });
  }
  if (width > MAX_CANVAS_WIDTH || height > MAX_CANVAS_HEIGHT) {
    return err({
      kind: "validation",
      message: `画布尺寸超 8K 上限 ${MAX_CANVAS_WIDTH}x${MAX_CANVAS_HEIGHT}: ${width}x${height}`,
    });
  }
  return ok({ width, height });
}
export interface ProjectMeta {
  readonly id: ProjectId;
  readonly title: string;
  readonly canvas: Canvas;
  readonly seed: Seed;
}

/** 意见层：强意见覆盖弱意见，解析在读取时，永不烘焙（docs/00.3）。 */
export interface Layer {
  readonly id: LayerId;
  readonly strength: number;
  readonly scope: string;
  readonly author: string;
  readonly opinions: Readonly<Record<string, JsonValue>>;
  /** true 时锁定本 scope：他人不得在其上加/撤意见。 */
  readonly locksScope: boolean;
}

export type ResolvedOpinions = Readonly<Record<string, JsonValue>>;

/**
 * 解析层栈：按 strength 升序叠加，强意见胜出。
 * 变体意见键 `variant.<name>.<key>` 在选中变体时覆盖同名基础键。
 */
export function resolveOpinions(
  layers: readonly Layer[],
  variant?: string,
): ResolvedOpinions {
  const out: Record<string, JsonValue> = {};
  const sorted = [...layers].sort((a, b) => a.strength - b.strength);
  for (const layer of sorted) {
    for (const [key, value] of Object.entries(layer.opinions)) {
      if (!key.startsWith("variant.")) out[key] = value;
    }
  }
  if (variant !== undefined) {
    const prefix = `variant.${variant}.`;
    for (const layer of sorted) {
      for (const [key, value] of Object.entries(layer.opinions)) {
        if (key.startsWith(prefix)) out[key.slice(prefix.length)] = value;
      }
    }
  }
  return out;
}

// ---- 边界解析（跨边界输入运行时校验，类型不冒充防线）----
const jsonValueSchema: Schema<JsonValue> = {
  parse: (raw) => {
    const check = (v: unknown): boolean => {
      if (v === null || typeof v === "boolean" || typeof v === "string") return true;
      if (typeof v === "number") return Number.isInteger(v);
      if (Array.isArray(v)) return v.every(check);
      if (typeof v === "object") return Object.values(v).every(check);
      return false;
    };
    return check(raw)
      ? ok(raw as JsonValue)
      : err({ kind: "validation", message: "意见值必须是规范 JSON（整数数值）" });
  },
  toJsonSchema: () => ({}),
};

export const layerSchema: Schema<Layer> = sMap(
  sObject({
    id: sString,
    strength: sInt,
    scope: sString,
    author: sString,
    opinions: sRecord(jsonValueSchema),
    locksScope: sOptional(sBool),
  }),
  (raw) => {
    const id = parseLayerId(raw.id);
    if (!id.ok) return id;
    return ok({ ...raw, id: id.value, locksScope: raw.locksScope ?? false });
  },
);

export const projectMetaSchema: Schema<ProjectMeta> = sMap(
  sObject({
    id: sString,
    title: sString,
    seed: sString,
    canvas: sObject({
      width: sInt,
      height: sInt,
      frameRate: sObject({ num: sInt, den: sInt }),
    }),
  }),
  (raw) => {
    const id = parseProjectId(raw.id);
    if (!id.ok) return id;
    const seed = parseSeed(raw.seed);
    if (!seed.ok) return seed;
    const rate = frameRate(raw.canvas.frameRate.num, raw.canvas.frameRate.den);
    if (!rate.ok) return rate;
    const dims = validateCanvasDimensions(raw.canvas.width, raw.canvas.height);
    if (!dims.ok) return dims;
    return ok({
      id: id.value,
      title: raw.title,
      seed: seed.value,
      canvas: { width: raw.canvas.width, height: raw.canvas.height, frameRate: rate.value },
    });
  },
);
