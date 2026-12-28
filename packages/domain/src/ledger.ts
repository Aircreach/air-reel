// ledger：成本账本模型（ADR-013）。记录每次动作/Provider 调用的
// 预估与实际三维向量（货币/配额/墙钟），偏差与区间估计是纯函数；
// 落盘在 platform/store，时钟由调用方注入（领域零 IO、零墙钟）。
// 禁止预设汇率：三维分开记、分开比，折算是策略对象的事（docs/08）。
import { err, ok, type Result } from "@aircreach/air-reel-core";
import { addCost, zeroCost, type CostVector } from "./asset.js";
import type { Budget } from "./variant.js";

export type LedgerOutcome = "succeeded" | "failed" | "cached";
/** 预估来源：区间呈现必须带来源，不许把猜测冒充实测（docs/07）。 */
export type EstimateSource = "provider-estimate" | "measured-baseline" | "unknown";

export interface LedgerEntry {
  readonly id: string;
  /** 动作或调用种类：render-scene / concat / qa / narration / recipe-stage 等。 */
  readonly actionKind: string;
  readonly providerId: string;
  readonly sceneId?: string;
  readonly variant?: string;
  readonly estimate: CostVector;
  readonly actual: CostVector;
  readonly estimateSource: EstimateSource;
  readonly outcome: LedgerOutcome;
  /** 调用方注入的记录时刻（毫秒，边界浮点在此已量化为整数）。 */
  readonly recordedAtMs: number;
  readonly detail?: string;
}

const isCost = (v: unknown): v is CostVector => {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (["currencyMinor", "quotaUnits", "wallClockMs"] as const).every(
    (k) => typeof r[k] === "number" && Number.isInteger(r[k]) && (r[k] as number) >= 0,
  );
};

/** 跨边界解析（落盘 ledger.jsonl 读回时校验，类型不冒充防线）。 */
export function parseLedgerEntry(raw: unknown): Result<LedgerEntry> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "ledger 记录必须是对象" });
  }
  const r = raw as Record<string, unknown>;
  const bad = (field: string): Result<LedgerEntry> =>
    err({ kind: "validation", message: `ledger 记录字段不合法: ${field}` });
  if (typeof r["id"] !== "string" || r["id"] === "") return bad("id");
  if (typeof r["actionKind"] !== "string" || r["actionKind"] === "") return bad("actionKind");
  if (typeof r["providerId"] !== "string" || r["providerId"] === "") return bad("providerId");
  if (!isCost(r["estimate"])) return bad("estimate");
  if (!isCost(r["actual"])) return bad("actual");
  if (!["provider-estimate", "measured-baseline", "unknown"].includes(r["estimateSource"] as string)) {
    return bad("estimateSource");
  }
  if (!["succeeded", "failed", "cached"].includes(r["outcome"] as string)) return bad("outcome");
  if (typeof r["recordedAtMs"] !== "number" || !Number.isInteger(r["recordedAtMs"])) {
    return bad("recordedAtMs");
  }
  for (const key of ["sceneId", "variant", "detail"] as const) {
    if (r[key] !== undefined && typeof r[key] !== "string") return bad(key);
  }
  return ok({
    id: r["id"],
    actionKind: r["actionKind"],
    providerId: r["providerId"],
    ...(typeof r["sceneId"] === "string" ? { sceneId: r["sceneId"] } : {}),
    ...(typeof r["variant"] === "string" ? { variant: r["variant"] } : {}),
    estimate: r["estimate"],
    actual: r["actual"],
    estimateSource: r["estimateSource"] as EstimateSource,
    outcome: r["outcome"] as LedgerOutcome,
    recordedAtMs: r["recordedAtMs"],
    ...(typeof r["detail"] === "string" ? { detail: r["detail"] } : {}),
  });
}

export interface LedgerSummary {
  readonly entryCount: number;
  readonly totalEstimate: CostVector;
  readonly totalActual: CostVector;
  /** 实际-预估（可为负），三维分开。 */
  readonly deviation: CostVector;
  /**
   * 预估偏差率千分比（|实际-预估|/预估），预估为 0 的维度为 null——
   * 无预估依据时不许编造百分比。
   */
  readonly deviationPermille: {
    readonly currencyMinor: number | null;
    readonly quotaUnits: number | null;
    readonly wallClockMs: number | null;
  };
  readonly byProvider: Readonly<
    Record<string, { readonly estimate: CostVector; readonly actual: CostVector; readonly count: number }>
  >;
  readonly byActionKind: Readonly<
    Record<string, { readonly estimate: CostVector; readonly actual: CostVector; readonly count: number }>
  >;
}

const permilleOf = (estimate: number, actual: number): number | null =>
  estimate === 0 ? null : Math.round((Math.abs(actual - estimate) * 1000) / estimate);

export function summarizeLedger(entries: readonly LedgerEntry[]): LedgerSummary {
  let totalEstimate = zeroCost;
  let totalActual = zeroCost;
  const byProvider = new Map<string, { estimate: CostVector; actual: CostVector; count: number }>();
  const byActionKind = new Map<string, { estimate: CostVector; actual: CostVector; count: number }>();
  const bump = (
    map: Map<string, { estimate: CostVector; actual: CostVector; count: number }>,
    key: string,
    entry: LedgerEntry,
  ): void => {
    const cur = map.get(key) ?? { estimate: zeroCost, actual: zeroCost, count: 0 };
    map.set(key, {
      estimate: addCost(cur.estimate, entry.estimate),
      actual: addCost(cur.actual, entry.actual),
      count: cur.count + 1,
    });
  };
  for (const entry of entries) {
    totalEstimate = addCost(totalEstimate, entry.estimate);
    totalActual = addCost(totalActual, entry.actual);
    bump(byProvider, entry.providerId, entry);
    bump(byActionKind, entry.actionKind, entry);
  }
  return {
    entryCount: entries.length,
    totalEstimate,
    totalActual,
    deviation: {
      currencyMinor: totalActual.currencyMinor - totalEstimate.currencyMinor,
      quotaUnits: totalActual.quotaUnits - totalEstimate.quotaUnits,
      wallClockMs: totalActual.wallClockMs - totalEstimate.wallClockMs,
    },
    deviationPermille: {
      currencyMinor: permilleOf(totalEstimate.currencyMinor, totalActual.currencyMinor),
      quotaUnits: permilleOf(totalEstimate.quotaUnits, totalActual.quotaUnits),
      wallClockMs: permilleOf(totalEstimate.wallClockMs, totalActual.wallClockMs),
    },
    byProvider: Object.fromEntries(byProvider),
    byActionKind: Object.fromEntries(byActionKind),
  };
}

export interface CostRange {
  readonly low: CostVector;
  readonly high: CostVector;
  readonly source: EstimateSource | "ledger-deviation";
  readonly detail: string;
}

/**
 * 成本区间：有账本历史（同 Provider 实测偏差）时按偏差率展宽，
 * 无历史时按 ±50% 展宽并如实标注来源——区间是诚实工具，不是装饰。
 */
export function estimateRange(
  estimate: CostVector,
  history: readonly LedgerEntry[],
  providerId?: string,
): CostRange {
  const relevant = providerId
    ? history.filter((e) => e.providerId === providerId && e.outcome === "succeeded")
    : history.filter((e) => e.outcome === "succeeded");
  const summary = summarizeLedger(relevant);
  const spread = (value: number, permille: number | null): { low: number; high: number } => {
    const p = permille === null ? 500 : Math.min(900, Math.max(100, permille));
    return {
      low: Math.max(0, Math.round((value * (1000 - p)) / 1000)),
      high: Math.round((value * (1000 + p)) / 1000),
    };
  };
  const currency = spread(estimate.currencyMinor, summary.deviationPermille.currencyMinor);
  const quota = spread(estimate.quotaUnits, summary.deviationPermille.quotaUnits);
  const wall = spread(estimate.wallClockMs, summary.deviationPermille.wallClockMs);
  const hasHistory = relevant.length > 0;
  return {
    low: { currencyMinor: currency.low, quotaUnits: quota.low, wallClockMs: wall.low },
    high: { currencyMinor: currency.high, quotaUnits: quota.high, wallClockMs: wall.high },
    source: hasHistory ? "ledger-deviation" : "provider-estimate",
    detail: hasHistory
      ? `按账本 ${relevant.length} 条实测偏差展宽（墙钟偏差 ${
          summary.deviationPermille.wallClockMs === null
            ? "无预估依据"
            : `${(summary.deviationPermille.wallClockMs / 10).toFixed(1)}%`
        }）`
      : "无账本历史，按 Provider 预估 ±50% 展宽",
  };
}

/**
 * 最近一次渲染的 render-scene 预估合计（下次渲染区间基数）。
 * 批次边界以 qa 条目划定（每次完整渲染以 qa 收尾，缓存 qa 同理）：
 * 取最后一段（上一 qa 之后、最后 qa 之前）的 render-scene 预估；
 * 最后 qa 之后还有非缓存 render-scene（渲染中途失败未到 qa）则取那批。
 * 只取最近一次，不把全部历史累加成虚高基数。
 */
export function lastRenderSceneEstimate(entries: readonly LedgerEntry[]): CostVector {
  const sumRenderScenes = (segment: readonly LedgerEntry[]): CostVector =>
    segment
      .filter((e) => e.actionKind === "render-scene")
      .reduce((acc, e) => addCost(acc, e.estimate), zeroCost);
  let lastQa = -1;
  let prevQa = -1;
  for (const [i, entry] of entries.entries()) {
    // 缓存 qa 不作批次边界：全缓存渲染的预估基数仍是上次真渲染那批。
    if (entry.actionKind === "qa" && entry.outcome !== "cached") {
      prevQa = lastQa;
      lastQa = i;
    }
  }
  if (lastQa === -1) return sumRenderScenes(entries);
  const tail = entries.slice(lastQa + 1);
  if (tail.some((e) => e.actionKind === "render-scene" && e.outcome !== "cached")) {
    return sumRenderScenes(tail);
  }
  return sumRenderScenes(entries.slice(prevQa + 1, lastQa));
}

export interface BudgetVerdict {
  readonly overBudget: boolean;
  readonly exceededDimensions: readonly ("currencyMinor" | "quotaUnits" | "wallClockMs")[];
  readonly budget: Budget;
  readonly actual: CostVector;
}

/** 超预算判定：预算维为 0 = 不限；只比实际消耗，不比预估。 */
export function judgeBudget(budget: Budget, actual: CostVector): BudgetVerdict {
  const dims = ["currencyMinor", "quotaUnits", "wallClockMs"] as const;
  const exceeded = dims.filter((d) => budget[d] > 0 && actual[d] > budget[d]);
  return { overBudget: exceeded.length > 0, exceededDimensions: exceeded, budget, actual };
}
