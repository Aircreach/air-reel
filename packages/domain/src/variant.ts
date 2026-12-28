// variant：多规格派生投影。变体是意见层里的 variant 意见（docs/00.1，
// 与 USD variant 对齐），不是 format 参数、不是第二份项目真相：
//   variant.<name>.canvas   = { width, height }
//   variant.<name>.subtitle = { bottomPermille, sidePermille, fontPermille }
//   variant.<name>.scenes   = 可选，覆盖场景结构（默认与基础规格同源）
// 基础规格的 subtitle 意见同理；无意见时用下方默认安全区。
// 安全区用千分比整数：意见值是规范 JSON（整数），浮点进不了意见层。
import { err, ok, type JsonValue, type Result } from "@aircreach/air-reel-core";
import type { ProjectState } from "./command.js";
import { resolveOpinions, validateCanvasDimensions, type Canvas } from "./project.js";

/** 字幕安全区意见：距底/距侧/字号，均为画布高的千分比（side 为画布宽）。 */
export interface SubtitleSafeArea {
  readonly bottomPermille: number;
  readonly sidePermille: number;
  readonly fontPermille: number;
}

/** 基础规格默认安全区：与一期 1280x720 实测排版一致（底 52px、字号 34px）。 */
export const defaultSubtitleSafeArea: SubtitleSafeArea = {
  bottomPermille: 72,
  sidePermille: 62,
  fontPermille: 47,
};

export interface VariantSpec {
  /** null = 基础规格（meta.canvas）。 */
  readonly name: string | null;
  readonly canvas: Canvas;
  readonly subtitle: SubtitleSafeArea;
}

const asRecord = (v: JsonValue | undefined): Record<string, JsonValue> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, JsonValue>)
    : null;

const permille = (v: JsonValue | undefined): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 500 ? v : null;

function parseSubtitle(raw: JsonValue | undefined, where: string): Result<SubtitleSafeArea> {
  if (raw === undefined) return ok(defaultSubtitleSafeArea);
  const r = asRecord(raw);
  if (!r) return err({ kind: "validation", message: `${where} 必须是对象` });
  const bottom = permille(r["bottomPermille"]);
  const side = permille(r["sidePermille"]);
  const font = permille(r["fontPermille"]);
  if (bottom === null || side === null || font === null || font === 0) {
    return err({
      kind: "validation",
      message: `${where} 须含 bottomPermille/sidePermille/fontPermille（0..500 整数千分比，字号非零）`,
    });
  }
  return ok({ bottomPermille: bottom, sidePermille: side, fontPermille: font });
}

function parseCanvas(
  raw: JsonValue | undefined,
  fallback: Canvas,
  where: string,
): Result<Canvas> {
  if (raw === undefined) return ok(fallback);
  const r = asRecord(raw);
  const width = r?.["width"];
  const height = r?.["height"];
  if (typeof width !== "number" || typeof height !== "number" || width < 16 || height < 16) {
    return err({ kind: "validation", message: `${where} 须含合法 width/height 整数（>=16）` });
  }
  const dims = validateCanvasDimensions(width, height);
  if (!dims.ok) return err({ kind: "validation", message: `${where} ${dims.error.message}` });
  // 帧率是时间模型的一部分，变体只改画布尺寸不改帧率（同源派生）。
  return ok({ width, height, frameRate: fallback.frameRate });
}

/** 项目声明的全部变体名（意见层 variant.<name>.canvas 键扫描，排序稳定）。 */
export function listVariants(state: ProjectState): readonly string[] {
  const names = new Set<string>();
  for (const layer of state.layers) {
    for (const key of Object.keys(layer.opinions)) {
      const match = /^variant\.([A-Za-z0-9][A-Za-z0-9_-]*)\.canvas$/.exec(key);
      if (match) names.add(match[1] as string);
    }
  }
  return [...names].sort();
}

/**
 * 解析某变体的画布与字幕安全区。name 省略/null = 基础规格。
 * 未声明的变体名直接报错——不许静默回落基础规格冒充派生成功。
 */
export function projectVariant(
  state: ProjectState,
  name?: string | null,
): Result<VariantSpec> {
  if (name === undefined || name === null) {
    const resolved = resolveOpinions(state.layers);
    const canvas = parseCanvas(resolved["canvas"], state.meta.canvas, "canvas 意见");
    if (!canvas.ok) return canvas;
    const subtitle = parseSubtitle(resolved["subtitle"], "subtitle 意见");
    if (!subtitle.ok) return subtitle;
    return ok({ name: null, canvas: canvas.value, subtitle: subtitle.value });
  }
  if (!listVariants(state).includes(name)) {
    return err({
      kind: "not-found",
      message: `变体未声明: ${name}（已声明: ${listVariants(state).join(", ") || "无"}）`,
    });
  }
  const resolved = resolveOpinions(state.layers, name);
  const canvas = parseCanvas(resolved["canvas"], state.meta.canvas, `variant.${name}.canvas`);
  if (!canvas.ok) return canvas;
  const subtitle = parseSubtitle(resolved["subtitle"], `variant.${name}.subtitle`);
  if (!subtitle.ok) return subtitle;
  return ok({ name, canvas: canvas.value, subtitle: subtitle.value });
}

/** runtime 锁定意见（ADR-012）：提案可携带，渲染不静默切换通道。 */
export function projectRuntimeLock(state: ProjectState): Result<string | null> {
  const raw = state.resolved["runtime"];
  if (raw === undefined) return ok(null);
  const r = asRecord(raw);
  const providerId = r?.["providerId"];
  if (typeof providerId !== "string" || providerId === "") {
    return err({ kind: "validation", message: "runtime 意见须含非空 providerId" });
  }
  return ok(providerId);
}

/** 预算意见：三维向量上限，任一维为 0 表示该维不限。 */
export interface Budget {
  readonly currencyMinor: number;
  readonly quotaUnits: number;
  readonly wallClockMs: number;
}
export function projectBudget(state: ProjectState): Result<Budget | null> {
  const raw = state.resolved["budget"];
  if (raw === undefined) return ok(null);
  const r = asRecord(raw);
  if (!r) return err({ kind: "validation", message: "budget 意见必须是对象" });
  const dims = ["currencyMinor", "quotaUnits", "wallClockMs"] as const;
  for (const key of Object.keys(r)) {
    if (!(dims as readonly string[]).includes(key)) {
      return err({ kind: "validation", message: `budget 未知字段: ${key}` });
    }
  }
  const out = { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 };
  for (const dim of dims) {
    const v = r[dim];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      return err({ kind: "validation", message: `budget.${dim} 必须是非负整数` });
    }
    out[dim] = v;
  }
  return ok(out);
}
