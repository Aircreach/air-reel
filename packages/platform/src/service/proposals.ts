// service/proposals：提案写工具面——createProject/propose/approve/apply/
// reject/editPropose。审批绑定提案哈希+审批人+时间；editPropose 把编辑
// 意图经 domain 纯函数生成提案后走本模块 propose（同一入口）。
// 禁止：直接改项目状态（只经 bus 落日志，docs/02 command）；禁止 import
// 兄弟模块（只经 shared 与构造注入）；幂等/revision 校验只用
// ServiceContext 的唯一实现，不复制第二份。
import {
  err,
  hashJson,
  ok,
  type CommandId,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  generateEditProposal,
  stateHash,
  validateCanvasDimensions,
  type EditIntent,
  type ProjectMeta,
  type Proposal,
} from "@aircreach/air-reel-domain";
import { proposalSummary, type ServiceContext } from "./shared.js";

export class ProposalsModule {
  constructor(private readonly ctx: ServiceContext) {}

  async createProject(
    meta: ProjectMeta,
    idempotencyKey: string,
  ): Promise<Result<JsonValue>> {
    const dims = validateCanvasDimensions(meta.canvas.width, meta.canvas.height);
    if (!dims.ok) return dims;
    const request: JsonValue = {
      tool: "create_project",
      project: meta.id,
      title: meta.title,
      seed: meta.seed,
      canvas: {
        width: meta.canvas.width,
        height: meta.canvas.height,
        frameRate: { ...meta.canvas.frameRate },
      },
    };
    // 存在检查-创建-记账同一临界区；项目可能已由同键创建，先查幂等
    // 记录再建，避免重复创建冲突误报。记录读失败 err，不假装不存在。
    return this.ctx.store.withProjectLock(meta.id, async () => {
      if (await this.ctx.store.projectExists(meta.id)) {
        const records = await this.ctx.store.readIdempotency(meta.id);
        if (!records.ok) return records;
        const hit = records.value.find((r) => r.key === idempotencyKey);
        if (hit && hit.requestHash === hashJson(request)) return ok(hit.result);
        return err({ kind: "conflict", message: `项目已存在: ${meta.id}` });
      }
      const created = await this.ctx.bus.createProject(meta);
      if (!created.ok) return created;
      return this.ctx.idempotent(meta.id, idempotencyKey, request, async () =>
        ok({ project: meta.id, revision: 0, stateHash: stateHash(created.value) }),
      );
    });
  }

  async propose(
    id: ProjectId,
    proposal: Proposal<"proposed">,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      {
        tool: "propose",
        proposal: JSON.parse(JSON.stringify(proposal)) as JsonValue,
        expectedRevision,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (proposal.baseRevision !== expectedRevision) {
          return err({
            kind: "conflict",
            message: `提案 baseRevision ${proposal.baseRevision} != 前置 revision ${expectedRevision}`,
          });
        }
        const proposed = await this.ctx.bus.propose(id, proposal);
        return proposed.ok
          ? ok({ proposal: proposalSummary(proposed.value), revision: expectedRevision })
          : proposed;
      },
    );
  }

  async approve(
    id: ProjectId,
    proposalId: ProposalId,
    expectedHash: string,
    idempotencyKey: string,
    expectedRevision: number,
    approver = "local-user",
    approvedAtMs?: number,
  ): Promise<Result<JsonValue>> {
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      {
        tool: "approve", proposal: proposalId, expectedHash, expectedRevision,
        approver, approvedAtMs: approvedAtMs ?? null,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const approved = await this.ctx.bus.approve(id, proposalId, expectedHash, {
          approver,
          approvedAtMs: approvedAtMs ?? this.ctx.now(),
        });
        return approved.ok
          ? ok({ proposal: proposalSummary(approved.value), revision: expectedRevision })
          : approved;
      },
    );
  }

  async apply(
    id: ProjectId,
    proposalId: ProposalId,
    acceptedCommandIds: readonly CommandId[] | null,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      {
        tool: "apply",
        proposal: proposalId,
        accepted: acceptedCommandIds === null ? "all" : [...acceptedCommandIds],
        expectedRevision,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (acceptedCommandIds === null) {
          const applied = await this.ctx.bus.applyProposal(id, proposalId);
          if (!applied.ok) return applied;
          const proposals = await this.ctx.bus.proposals(id);
          const summary = proposals.ok
            ? proposals.value.find((p) => p.id === proposalId)
            : undefined;
          return ok({
            revision: applied.value.revision,
            stateHash: stateHash(applied.value),
            ...(summary ? { proposal: proposalSummary(summary) } : {}),
          });
        }
        const partial = await this.ctx.bus.applyProposalPartial(id, proposalId, acceptedCommandIds);
        return partial.ok
          ? ok({
              revision: partial.value.state.revision,
              stateHash: stateHash(partial.value.state),
              proposal: proposalSummary(partial.value.proposal),
            })
          : partial;
      },
    );
  }

  async reject(
    id: ProjectId,
    proposalId: ProposalId,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      { tool: "reject", proposal: proposalId, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const rejected = await this.ctx.bus.reject(id, proposalId);
        return rejected.ok
          ? ok({ proposal: proposalSummary(rejected.value), revision: expectedRevision })
          : rejected;
      },
    );
  }

  /**
   * 编辑意图 → 提案：domain 纯函数生成命令后走 propose 总线。
   * 界面/Agent/程序同一入口；审批与部分接受与普通提案一致。
   */
  async editPropose(
    id: ProjectId,
    intents: readonly EditIntent[],
    author: string,
    idempotencyKey: string,
    expectedRevision: number,
    variant: string | null = null,
  ): Promise<Result<JsonValue>> {
    // 读状态生成提案与 propose 落盘须同一临界区（propose 内幂等重入锁）。
    return this.ctx.store.withProjectLock(id, async () => {
      const state = await this.ctx.bus.state(id);
      if (!state.ok) return state;
      const suffix = hashJson({ project: id, key: idempotencyKey }).slice(0, 12);
      const proposal = generateEditProposal(state.value, intents, {
        proposalId: `prop-edit-${suffix}`,
        author,
        variant,
        idPrefix: `edit-${suffix}`,
      });
      if (!proposal.ok) return proposal;
      return this.propose(id, proposal.value, idempotencyKey, expectedRevision);
    });
  }
}
