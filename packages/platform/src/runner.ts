// runner：动作调度、并发、取消、资源配额。禁止绕过动作图直跑。
// 缓存键命中则不重跑——增量生产的地基（docs/00.5）。
import {
  err,
  ok,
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

export async function runPlan(
  plan: ActionPlan,
  handlers: Readonly<Record<string, ActionHandler>>,
  store: FileStore,
  options: RunOptions,
): Promise<Result<RunReport>> {
  if (plan.actions.length > options.maxActions) {
    return err({
      kind: "capability",
      message: `动作数 ${plan.actions.length} 超配额 ${options.maxActions}`,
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
        const hit = await store.cacheGet(action.cacheKey);
        if (hit !== null) return ok({ id: action.id, value: hit, fromCache: true });
        const handler = handlers[action.kind];
        if (!handler) return err({ kind: "provider", message: `无 handler: ${action.kind}` });
        const result = await handler(action, { signal, store, results });
        if (!result.ok) return result;
        await store.cachePut(action.cacheKey, result.value);
        return ok({ id: action.id, value: result.value, fromCache: false });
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
