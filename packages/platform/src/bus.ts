// bus：命令总线。CLI/MCP/studio/适配层都是客户端，无独占功能（docs/01）。
// Agent 改动永远是提案：propose → approve(绑定哈希) → apply（铁律 8）。
// 写方法一律在项目写锁内完成读-改-写（store.withProjectLock，
// 同上下文重入不重复加锁：apply/partial 内部 dispatch 直接复用）。
import {
  err,
  ok,
  type CommandId,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  commandHash,
  foldLog,
  planPartialAccept,
  proposalHash,
  stateHash,
  validateAsset,
  validateCanvasDimensions,
  type ApprovalRecord,
  type Asset,
  type Command,
  type ProjectMeta,
  type ProjectState,
  type Proposal,
} from "@aircreach/air-reel-domain";
import type { FileStore } from "./store.js";

export class CommandBus {
  constructor(private readonly store: FileStore) {}

  async createProject(meta: ProjectMeta): Promise<Result<ProjectState>> {
    const dims = validateCanvasDimensions(meta.canvas.width, meta.canvas.height);
    if (!dims.ok) return dims;
    await this.store.init();
    return this.store.withProjectLock(meta.id, async () => {
      if (await this.store.projectExists(meta.id)) {
        return err({ kind: "conflict", message: `项目已存在: ${meta.id}` });
      }
      const created = await this.store.createProject(meta);
      if (!created.ok) return created;
      return foldLog(meta, []);
    });
  }

  async state(id: ProjectId): Promise<Result<ProjectState>> {
    const meta = await this.store.readMeta(id);
    if (!meta.ok) return meta;
    const log = await this.store.readLog(id);
    if (!log.ok) return log;
    return foldLog(meta.value, log.value);
  }

  /**
   * 分发命令：同 id 同内容幂等返回（不重复落日志），同 id 异内容
   * conflict（id 不是内容身份，异内容复用是完整性事故）；revision 前置校验。
   */
  async dispatch(id: ProjectId, command: Command): Promise<Result<ProjectState>> {
    return this.store.withProjectLock(id, async () => {
      const log = await this.store.readLog(id);
      if (!log.ok) return log;
      const existing = log.value.find((c) => c.id === command.id);
      if (existing) {
        return commandHash(existing) === commandHash(command)
          ? this.state(id)
          : err({
              kind: "conflict",
              message: `命令 id ${command.id} 已存在且内容不同，拒绝覆盖`,
            });
      }
      const meta = await this.store.readMeta(id);
      if (!meta.ok) return meta;
      const next = foldLog(meta.value, [...log.value, command]);
      if (!next.ok) return next;
      const appended = await this.store.appendCommand(id, command);
      if (!appended.ok) return appended;
      await this.snapshot(next.value);
      return next;
    });
  }

  async propose(id: ProjectId, proposal: Proposal<"proposed">): Promise<Result<Proposal<"proposed">>> {
    return this.store.withProjectLock(id, async () => {
      const proposals = await this.store.readProposals(id);
      if (!proposals.ok) return proposals;
      if (proposals.value.some((p) => p.id === proposal.id)) {
        return err({ kind: "conflict", message: `提案已存在: ${proposal.id}` });
      }
      const written = await this.store.writeProposals(id, [...proposals.value, proposal]);
      return written.ok ? ok(proposal) : written;
    });
  }

  /**
   * 审批绑定提案哈希：哈希对不上审批无效（docs/08）。
   * approval 必带——approved 提案无审批记录是非法状态（parseProposal 执法），
   * 总线不生产这种状态。
   */
  async approve(
    id: ProjectId,
    proposalId: ProposalId,
    expectedHash: string,
    approval: Omit<ApprovalRecord, "hash">,
  ): Promise<Result<Proposal<"approved">>> {
    return this.store.withProjectLock(id, async () => {
      const proposals = await this.store.readProposals(id);
      if (!proposals.ok) return proposals;
      const target = proposals.value.find((p) => p.id === proposalId);
      if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
      if (target.status !== "proposed" && target.status !== "partially-applied") {
        return err({ kind: "conflict", message: `提案状态 ${target.status} 不可审批` });
      }
      if (proposalHash(target) !== expectedHash) {
        return err({ kind: "conflict", message: "提案哈希不匹配，审批无效" });
      }
      const approved: Proposal<"approved"> = {
        id: target.id,
        baseRevision: target.baseRevision,
        author: target.author,
        commands: target.commands,
        acceptedCommandIds: target.acceptedCommandIds,
        status: "approved",
        approval: { hash: proposalHash(target), ...approval },
      };
      const written = await this.store.writeProposals(
        id,
        proposals.value.map((p) => (p.id === proposalId ? approved : p)),
      );
      return written.ok ? ok(approved) : written;
    });
  }

  /** 应用已审批提案：运行时状态校验不因类型存在而省略（docs/03）。 */
  async applyProposal(id: ProjectId, proposalId: ProposalId): Promise<Result<ProjectState>> {
    return this.store.withProjectLock(id, async () => {
      const proposals = await this.store.readProposals(id);
      if (!proposals.ok) return proposals;
      const target = proposals.value.find((p) => p.id === proposalId);
      if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
      if (target.status !== "approved") {
        return err({ kind: "conflict", message: `提案状态 ${target.status} 不可应用，必须先审批` });
      }
      let state = await this.state(id);
      if (!state.ok) return state;
      if (state.value.revision !== target.baseRevision) {
        return err({
          kind: "conflict",
          message: `提案 baseRevision ${target.baseRevision} != 当前 ${state.value.revision}，需重新提案`,
        });
      }
      for (const command of target.commands) {
        state = await this.dispatch(id, command);
        if (!state.ok) return state;
      }
      const written = await this.store.writeProposals(
        id,
        proposals.value.map((p) =>
          p.id === proposalId
            ? {
                ...p,
                commands: [],
                acceptedCommandIds: [...p.acceptedCommandIds, ...p.commands.map((c) => c.id)],
                baseRevision: state.ok ? state.value.revision : p.baseRevision,
                status: "applied" as const,
              }
            : p,
        ),
      );
      if (!written.ok) return written;
      return state;
    });
  }

  async proposals(id: ProjectId): Promise<Result<readonly Proposal[]>> {
    return this.store.readProposals(id);
  }

  /** 拒绝提案：proposed/partially-applied → rejected，命令保留供审计。 */
  async reject(id: ProjectId, proposalId: ProposalId): Promise<Result<Proposal<"rejected">>> {
    return this.store.withProjectLock(id, async () => {
      const proposals = await this.store.readProposals(id);
      if (!proposals.ok) return proposals;
      const target = proposals.value.find((p) => p.id === proposalId);
      if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
      if (target.status !== "proposed" && target.status !== "partially-applied") {
        return err({ kind: "conflict", message: `提案状态 ${target.status} 不可拒绝` });
      }
      const rejected: Proposal<"rejected"> = {
        id: target.id,
        baseRevision: target.baseRevision,
        author: target.author,
        commands: target.commands,
        acceptedCommandIds: target.acceptedCommandIds,
        status: "rejected",
      };
      const written = await this.store.writeProposals(
        id,
        proposals.value.map((p) => (p.id === proposalId ? rejected : p)),
      );
      return written.ok ? ok(rejected) : written;
    });
  }

  /** 读模型直达：meta + 日志原文（diff 模拟、回放校验用，只读）。 */
  async meta(id: ProjectId): Promise<Result<ProjectMeta>> {
    return this.store.readMeta(id);
  }
  async log(id: ProjectId): Promise<Result<readonly Command[]>> {
    return this.store.readLog(id);
  }

  /**
   * 部分接受（命令粒度）：接受子集落日志，剩余重基重验——
   * 有效标 partially-applied 待重新审批，冲突标 invalidated（docs/07）。
   */
  async applyProposalPartial(
    id: ProjectId,
    proposalId: ProposalId,
    acceptedIds: readonly CommandId[],
  ): Promise<Result<{ readonly state: ProjectState; readonly proposal: Proposal }>> {
    return this.store.withProjectLock(id, async () => {
      const proposals = await this.store.readProposals(id);
      if (!proposals.ok) return proposals;
      const target = proposals.value.find((p) => p.id === proposalId);
      if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
      if (target.status !== "approved") {
        return err({ kind: "conflict", message: `提案状态 ${target.status} 不可部分接受，必须先审批` });
      }
      const meta = await this.store.readMeta(id);
      if (!meta.ok) return meta;
      const log = await this.store.readLog(id);
      if (!log.ok) return log;
      if (log.value.length !== target.baseRevision) {
        return err({
          kind: "conflict",
          message: `提案 baseRevision ${target.baseRevision} != 当前 ${log.value.length}，需重新提案`,
        });
      }
      const plan = planPartialAccept(meta.value, log.value, target, acceptedIds);
      if (!plan.ok) return plan;
      let state: Result<ProjectState> = foldLog(meta.value, log.value);
      for (const command of plan.value.accepted) {
        state = await this.dispatch(id, command);
        if (!state.ok) return state;
      }
      const written = await this.store.writeProposals(
        id,
        proposals.value.map((p) => (p.id === proposalId ? plan.value.remaining : p)),
      );
      if (!written.ok) return written;
      return state.ok ? ok({ state: state.value, proposal: plan.value.remaining }) : state;
    });
  }

  async registerAsset(id: ProjectId, asset: Asset): Promise<Result<Asset>> {
    return this.store.withProjectLock(id, async () => {
      const valid = validateAsset(asset);
      if (!valid.ok) return valid;
      const assets = await this.store.readAssets(id);
      if (!assets.ok) return assets;
      if (!assets.value.some((a) => a.hash === asset.hash)) {
        const written = await this.store.writeAssets(id, [...assets.value, asset]);
        if (!written.ok) return written;
      }
      return ok(asset);
    });
  }
  async assets(id: ProjectId): Promise<Result<readonly Asset[]>> {
    return this.store.readAssets(id);
  }

  private async snapshot(state: ProjectState): Promise<void> {
    const snapshot: JsonValue = {
      revision: state.revision,
      stateHash: stateHash(state),
      resolved: state.resolved as JsonValue,
    };
    await this.store.writeSnapshot(state.meta.id, snapshot);
  }
}
