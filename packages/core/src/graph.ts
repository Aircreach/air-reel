// graph：通用 DAG、拓扑排序、增量失效传播。只算计划，不执行副作用。
// 【炫技标注】失效传播收敛一处，消灭 plan/runner 各写一份增量逻辑。
import { err, ok, type Result } from "./kernel.js";

export interface DagNode<Id extends string> {
  readonly id: Id;
  readonly dependsOn: readonly Id[];
}

export function topologicalOrder<Id extends string>(
  nodes: readonly DagNode<Id>[],
): Result<readonly Id[]> {
  const byId = new Map<Id, DagNode<Id>>();
  for (const n of nodes) {
    if (byId.has(n.id)) return err({ kind: "validation", message: `重复节点: ${n.id}` });
    byId.set(n.id, n);
  }
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      if (!byId.has(dep)) return err({ kind: "validation", message: `未知依赖 ${dep}（节点 ${n.id}）` });
    }
  }
  const state = new Map<Id, "visiting" | "done">();
  const order: Id[] = [];
  const visit = (id: Id): boolean => {
    const s = state.get(id);
    if (s === "done") return true;
    if (s === "visiting") return false;
    state.set(id, "visiting");
    for (const dep of (byId.get(id) as DagNode<Id>).dependsOn) {
      if (!visit(dep)) return false;
    }
    state.set(id, "done");
    order.push(id);
    return true;
  };
  for (const n of nodes) {
    if (!visit(n.id)) return err({ kind: "validation", message: `依赖环涉及节点: ${n.id}` });
  }
  return ok(order);
}

/** 反向可达：changed 节点失效时，所有传递依赖它的节点一并失效。 */
export function invalidatedBy<Id extends string>(
  nodes: readonly DagNode<Id>[],
  changed: ReadonlySet<Id>,
): ReadonlySet<Id> {
  const dependents = new Map<Id, Id[]>();
  for (const n of nodes) {
    for (const dep of n.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(n.id);
      dependents.set(dep, list);
    }
  }
  const out = new Set<Id>(changed);
  const queue = [...changed];
  while (queue.length > 0) {
    const current = queue.pop() as Id;
    for (const next of dependents.get(current) ?? []) {
      if (!out.has(next)) {
        out.add(next);
        queue.push(next);
      }
    }
  }
  return out;
}
