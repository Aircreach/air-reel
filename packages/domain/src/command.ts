// command：命令（只加/撤意见）、提案、作用域、锁定、日志折叠。禁止落盘。
// 【炫技标注】提案幻影状态参数消灭进程内流程绕过；总线边界另做运行时校验。
import {
  err,
  hashJson,
  ok,
  parseAssetHash,
  parseCommandId,
  parseLayerId,
  parseProposalId,
  type AssetHash,
  type CommandId,
  type JsonValue,
  type ProposalId,
  type Result,
  type Schema,
} from "@aircreach/air-reel-core";
import { layerSchema, resolveOpinions, type Layer, type ProjectMeta, type ResolvedOpinions } from "./project.js";
import { sEnum, sInt, sLiteral, sMap, sObject, sString, sUnion } from "./schema-impl.js";

export type CommandBody =
  | { readonly kind: "add-layer"; readonly layer: Layer }
  | { readonly kind: "remove-layer"; readonly layerId: Layer["id"] };

export interface Command {
  readonly id: CommandId;
  readonly expectedRevision: number;
  readonly author: string;
  readonly reason: string;
  readonly scope: string;
  /** 可逆或可补偿，二选一并在类型上标明（docs/00.7）。 */
  readonly reversibility: "reversible" | "compensating";
  readonly body: CommandBody;
}

export interface ProjectState {
  readonly meta: ProjectMeta;
  readonly layers: readonly Layer[];
  readonly revision: number;
  readonly resolved: ResolvedOpinions;
}

/** 日志折叠：当前状态 = 日志折叠出的层栈再解析。快照只是缓存。 */
export function foldLog(meta: ProjectMeta, log: readonly Command[]): Result<ProjectState> {
  const layers = new Map<string, Layer>();
  let revision = 0;
  for (const cmd of log) {
    if (cmd.expectedRevision !== revision) {
      return err({
        kind: "conflict",
        message: `命令 ${cmd.id} 前置 revision ${cmd.expectedRevision} != 当前 ${revision}`,
      });
    }
    // 锁定检查：scope 被他人锁定则拒绝加/撤
    for (const layer of layers.values()) {
      if (layer.locksScope && layer.scope === cmd.scope && layer.author !== cmd.author) {
        return err({
          kind: "conflict",
          message: `scope ${cmd.scope} 已被 ${layer.author} 锁定`,
        });
      }
    }
    if (cmd.body.kind === "add-layer") {
      if (layers.has(cmd.body.layer.id)) {
        return err({ kind: "conflict", message: `层已存在: ${cmd.body.layer.id}` });
      }
      layers.set(cmd.body.layer.id, cmd.body.layer);
    } else {
      if (!layers.delete(cmd.body.layerId)) {
        return err({ kind: "not-found", message: `层不存在: ${cmd.body.layerId}` });
      }
    }
    revision++;
  }
  const layerList = [...layers.values()];
  return ok({ meta, layers: layerList, revision, resolved: resolveOpinions(layerList) });
}

/** 项目状态哈希：回放相等性的判据（规范编码）。 */
export function stateHash(state: ProjectState): AssetHash {
  return hashJson({
    meta: {
      id: state.meta.id,
      title: state.meta.title,
      seed: state.meta.seed,
      canvas: {
        width: state.meta.canvas.width,
        height: state.meta.canvas.height,
        frameRate: { ...state.meta.canvas.frameRate },
      },
    },
    revision: state.revision,
    resolved: state.resolved as JsonValue,
  });
}

// ---- 提案：未合并命令集（派生概念，不长子系统）----
// commands 恒为"尚未应用"的命令；已应用的记在 acceptedCommandIds。
// 部分接受后剩余命令重基+重验：有效标 partially-applied 待重新审批（哈希已变），
// 冲突标记 invalidated 并保留命令与原因供审计，不静默合并（docs/07）。
export type ProposalStatus =
  | "draft"
  | "proposed"
  | "approved"
  | "partially-applied"
  | "applied"
  | "rejected"
  | "invalidated";
declare const proposalState: unique symbol;
/** 幻影状态参数：未审批的提案在类型上无法 apply。 */
/** 审批记录：绑定提案哈希 + 审批人 + 时间，哈希对不上审批无效（docs/08）。 */
export interface ApprovalRecord {
  readonly hash: AssetHash;
  readonly approver: string;
  readonly approvedAtMs: number;
}
export interface Proposal<S extends ProposalStatus = ProposalStatus> {
  readonly id: ProposalId;
  readonly baseRevision: number;
  readonly author: string;
  readonly commands: readonly Command[];
  readonly acceptedCommandIds: readonly CommandId[];
  readonly invalidReason?: string;
  readonly approval?: ApprovalRecord;
  readonly status: S;
  readonly [proposalState]?: S;
}
export const proposalHash = (p: Proposal): AssetHash =>
  hashJson({
    id: p.id,
    baseRevision: p.baseRevision,
    commands: p.commands.map((c) => c.id),
  });

// ---- 边界解析 ----
const commandBodySchema: Schema<CommandBody> = sUnion({
  "add-layer": sObject({ kind: sLiteral("add-layer"), layer: layerSchema }),
  "remove-layer": sMap(
    sObject({ kind: sLiteral("remove-layer"), layerId: sString }),
    (raw) => {
      const id = parseLayerId(raw.layerId);
      return id.ok ? ok({ kind: "remove-layer" as const, layerId: id.value }) : id;
    },
  ),
});

export const commandSchema: Schema<Command> = sMap(
  sObject({
    id: sString,
    expectedRevision: sInt,
    author: sString,
    reason: sString,
    scope: sString,
    reversibility: sEnum(["reversible", "compensating"] as const),
    body: commandBodySchema,
  }),
  (raw) => {
    const id = parseCommandId(raw.id);
    if (!id.ok) return id;
    return ok({ ...raw, id: id.value });
  },
);

export function parseProposal(raw: unknown): Result<Proposal> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "提案必须是对象" });
  }
  const r = raw as Record<string, unknown>;
  const id = parseProposalId(r["id"]);
  if (!id.ok) return id;
  if (typeof r["baseRevision"] !== "number" || !Number.isInteger(r["baseRevision"])) {
    return err({ kind: "validation", message: "baseRevision 必须是整数" });
  }
  if (typeof r["author"] !== "string") return err({ kind: "validation", message: "author 必须是字符串" });
  if (!Array.isArray(r["commands"])) return err({ kind: "validation", message: "commands 必须是数组" });
  const commands: Command[] = [];
  for (const c of r["commands"]) {
    const parsed = commandSchema.parse(c);
    if (!parsed.ok) return parsed;
    commands.push(parsed.value);
  }
  const rawAccepted = r["acceptedCommandIds"];
  if (!Array.isArray(rawAccepted)) {
    return err({ kind: "validation", message: "acceptedCommandIds 必须是数组" });
  }
  const acceptedCommandIds: CommandId[] = [];
  for (const item of rawAccepted) {
    const parsed = parseCommandId(item);
    if (!parsed.ok) return parsed;
    acceptedCommandIds.push(parsed.value);
  }
  const invalidReason = r["invalidReason"];
  if (invalidReason !== undefined && typeof invalidReason !== "string") {
    return err({ kind: "validation", message: "invalidReason 必须是字符串" });
  }
  let approval: ApprovalRecord | undefined;
  if (r["approval"] !== undefined) {
    const a = r["approval"] as Record<string, unknown> | null;
    if (
      !a || typeof a !== "object" || typeof a["approver"] !== "string" ||
      a["approver"] === "" || typeof a["approvedAtMs"] !== "number" ||
      !Number.isInteger(a["approvedAtMs"])
    ) {
      return err({ kind: "validation", message: "approval 形状不合法" });
    }
    const hash = parseAssetHash(a["hash"]);
    if (!hash.ok) return hash;
    approval = {
      hash: hash.value,
      approver: a["approver"] as string,
      approvedAtMs: a["approvedAtMs"] as number,
    };
  }
  const status = r["status"];
  const statuses: readonly string[] = [
    "draft", "proposed", "approved", "partially-applied", "applied", "rejected", "invalidated",
  ];
  if (typeof status !== "string" || !statuses.includes(status)) {
    return err({ kind: "validation", message: `提案 status 不合法: ${String(status)}` });
  }
  return ok({
    id: id.value,
    baseRevision: r["baseRevision"],
    author: r["author"],
    commands,
    acceptedCommandIds,
    ...(invalidReason !== undefined ? { invalidReason } : {}),
    ...(approval !== undefined ? { approval } : {}),
    status: status as ProposalStatus,
  });
}

/** 重基：把命令序列的 expectedRevision 平移到新起点（顺序不变）。 */
export function rebaseCommands(
  commands: readonly Command[],
  baseRevision: number,
): readonly Command[] {
  return commands.map((c, i) => ({ ...c, expectedRevision: baseRevision + i }));
}

export interface PartialAcceptPlan {
  /** 本次接受、已重基到当前 revision 的命令（按提案原顺序）。 */
  readonly accepted: readonly Command[];
  /** 剩余提案：applied（无剩余）/ partially-applied（重验通过待重批）/ invalidated（冲突）。 */
  readonly remaining: Proposal;
}

/**
 * 部分接受的纯计划（docs/07）：命令粒度接受子集 → 模拟折叠验证接受集 →
 * 剩余重基后模拟重验。折叠是确定性的，计划与真实落日志结果一致；
 * 冲突不抛错而是标记 invalidated，调用方照计划落盘即可。
 */
export function planPartialAccept(
  meta: ProjectMeta,
  log: readonly Command[],
  proposal: Proposal,
  acceptedIds: readonly CommandId[],
): Result<PartialAcceptPlan> {
  if (acceptedIds.length === 0) {
    return err({ kind: "validation", message: "部分接受至少选择一条命令" });
  }
  const wanted = new Set<string>(acceptedIds);
  if (wanted.size !== acceptedIds.length) {
    return err({ kind: "validation", message: "acceptedCommandIds 有重复" });
  }
  const known = new Set(proposal.commands.map((c) => c.id as string));
  for (const id of acceptedIds) {
    if (!known.has(id)) {
      return err({ kind: "validation", message: `命令 ${id} 不在提案 ${proposal.id} 的待应用集中` });
    }
  }
  const acceptedRaw = proposal.commands.filter((c) => wanted.has(c.id));
  const remainingRaw = proposal.commands.filter((c) => !wanted.has(c.id));
  const accepted = rebaseCommands(acceptedRaw, log.length);
  const afterAccepted = foldLog(meta, [...log, ...accepted]);
  if (!afterAccepted.ok) return afterAccepted;
  const newBase = log.length + accepted.length;
  const remainingCommands = rebaseCommands(remainingRaw, newBase);
  const acceptedCommandIds = [...proposal.acceptedCommandIds, ...accepted.map((c) => c.id)];
  const base: Omit<Proposal, "status"> = {
    id: proposal.id,
    baseRevision: newBase,
    author: proposal.author,
    commands: remainingCommands,
    acceptedCommandIds,
  };
  if (remainingCommands.length === 0) {
    return ok({ accepted, remaining: { ...base, status: "applied" } });
  }
  const revalidated = foldLog(meta, [...log, ...accepted, ...remainingCommands]);
  if (!revalidated.ok) {
    return ok({
      accepted,
      remaining: { ...base, status: "invalidated", invalidReason: revalidated.error.message },
    });
  }
  return ok({ accepted, remaining: { ...base, status: "partially-applied" } });
}
