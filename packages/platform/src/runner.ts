// runner：动作调度、并发、取消、资源配额。禁止绕过动作图直跑。
// 缓存键命中则不重跑——增量生产的地基（docs/00.5）。
import {
  err,
  ok,
  parseAssetHash,
  type ActionId,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import type { Action, ActionPlan } from "@aircreach/air-reel-engine";
import type { FileStore } from "./store.js";

export interface ActionContext {
  readonly signal: AbortSignal;
  readonly store: FileStore;
  readonly results: ReadonlyMap<ActionId, JsonValue>;
}
export type ActionHandler = (action: Action, ctx: ActionContext) => Promise<Result<JsonValue>>;

export interface RunReport {
  readonly executed: readonly ActionId[];
  readonly cached: readonly ActionId[];
  readonly results: ReadonlyMap<ActionId, JsonValue>;
}
export interface RunOptions {
  readonly concurrency: number;
  readonly maxActions: number;
  readonly signal?: AbortSignal;
  /** 进度回调：每批完成后报告（Studio 渲染进度与取消的依据）。 */
  readonly onProgress?: (progress: {
    readonly done: number;
    readonly total: number;
    readonly current: string;
    readonly executed: readonly ActionId[];
    readonly cached: readonly ActionId[];
  }) => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";
const isFiniteNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/**
 * 动作结果形状校验（缓存消费处执法）：缓存条目跨进程/跨版本落盘，
 * 形状漂移或损坏按 miss 重跑，绝不把假形状当成功喂给下游。
 * handler 新结果同样校验后才入缓存（防毒缓存）。
 */
export function validateActionResult(kind: string, value: JsonValue): boolean {
  if (!isRecord(value)) return false;
  switch (kind) {
    case "render-scene":
      return (
        parseAssetHash(value["blob"]).ok &&
        isNonEmptyString(value["sceneId"]) &&
        isNonEmptyString(value["providerId"])
      );
    case "concat": {
      if (!parseAssetHash(value["blob"]).ok) return false;
      const before = value["loudnessBefore"];
      return (
        isRecord(before) &&
        isFiniteNumber(before["integratedLufsX100"]) &&
        isFiniteNumber(before["truePeakDbX100"]) &&
        typeof before["silent"] === "boolean"
      );
    }
    case "qa": {
      if (typeof value["pass"] !== "boolean" || !Array.isArray(value["verdicts"])) return false;
      const verdictsOk = value["verdicts"].every(
        (v) =>
          isRecord(v) &&
          isNonEmptyString(v["checkId"]) &&
          typeof v["pass"] === "boolean" &&
          typeof v["detail"] === "string" &&
          typeof v["measured"] === "string" &&
          typeof v["threshold"] === "string",
      );
      const loudness = value["loudness"];
      return (
        verdictsOk &&
        isRecord(loudness) &&
        isFiniteNumber(loudness["integratedLufsX100"]) &&
        isFiniteNumber(loudness["truePeakDbX100"]) &&
        typeof loudness["silent"] === "boolean"
      );
    }
    default:
      // 未知动作种类不设形状（扩展点），但必须是对象（上已校验）。
      return true;
  }
}

export async function runPlan(
  plan: ActionPlan,
  handlers: Readonly<Record<string, ActionHandler>>,
  store: FileStore,
  options: RunOptions,
): Promise<Result<RunReport>> {
  if (plan.actions.length > options.maxActions) {
    return err({
      kind: "capability",
      message:
        `动作数 ${plan.actions.length} 超上限 ${options.maxActions}` +
        `（场景数 + concat + qa）；出路：拆分项目/减少场景到 ${Math.max(0, options.maxActions - 2)} 个以内，` +
        `或由组合根调高 maxActions 后重渲（配音等已花成本不因预检重复）`,
    });
  }
  const byId = new Map(plan.actions.map((a) => [a.id, a]));
  const results = new Map<ActionId, JsonValue>();
  const executed: ActionId[] = [];
  const cached: ActionId[] = [];
  const done = new Set<ActionId>();
  const signal = options.signal ?? new AbortController().signal;

  while (done.size < plan.actions.length) {
    if (signal.aborted) return err({ kind: "capability", message: "运行已取消" });
    const ready = plan.order
      .map((id) => byId.get(id) as Action)
      .filter((a) => !done.has(a.id) && a.dependsOn.every((d) => done.has(d)))
      .slice(0, Math.max(1, options.concurrency));
    if (ready.length === 0) return err({ kind: "validation", message: "动作图无可运行节点" });
    const batch = await Promise.all(
      ready.map(async (action): Promise<Result<{ id: ActionId; value: JsonValue; fromCache: boolean }>> => {
        // handler/cache 抛错捕获为动作失败，不击穿调度器（错误分类学）。
        try {
          const hit = await store.cacheGet(action.cacheKey);
          // 形状校验失败按 miss 重跑并覆盖毒缓存，不假成功。
          if (hit !== null && validateActionResult(action.kind, hit)) {
            return ok({ id: action.id, value: hit, fromCache: true });
          }
          const handler = handlers[action.kind];
          if (!handler) return err({ kind: "provider", message: `无 handler: ${action.kind}` });
          const result = await handler(action, { signal, store, results });
          if (!result.ok) return result;
          if (!validateActionResult(action.kind, result.value)) {
            return err({
              kind: "provider",
              message: `动作 ${action.id}（${action.kind}）结果形状不合法，拒绝入缓存: ${JSON.stringify(result.value).slice(0, 200)}`,
            });
          }
          await store.cachePut(action.cacheKey, result.value);
          return ok({ id: action.id, value: result.value, fromCache: false });
        } catch (e) {
          return err({
            kind: "provider",
            message: `动作 ${action.id}（${action.kind}）抛错: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }),
    );
    for (const item of batch) {
      if (!item.ok) return item;
      results.set(item.value.id, item.value.value);
      done.add(item.value.id);
      (item.value.fromCache ? cached : executed).push(item.value.id);
    }
    options.onProgress?.({
      done: done.size,
      total: plan.actions.length,
      current: ready.map((a) => a.id).join(","),
      executed: [...executed],
      cached: [...cached],
    });
  }
  return ok({ executed, cached, results });
}
