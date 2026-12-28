// service/shared：service 各职责模块的共用底座——RenderPort/ServicePorts
// 类型、摘要形状（proposal/fulfillment/job）、ServiceContext（store/bus/
// ports/时钟的唯一持有者 + 幂等执行 + 前置 revision 校验）、跨模块回调
// 类型（ProposeFn/SweepFulfillmentsFn，构造注入断环）。
// 禁止：具体工具业务（读投影归 queries、提案归 proposals、渲染任务归
// render-jobs、履约归 generation）；禁止复制第二份共享状态；禁止 import
// 任一兄弟模块（兄弟只经本文件与构造注入协作，docs/02 service 拆分）。
import {
  err,
  hashJson,
  ok,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  proposalHash,
  type FulfillmentRecord,
  type Proposal,
} from "@aircreach/air-reel-domain";
import type { ProviderContract } from "@aircreach/air-reel-engine";
import type { CommandBus } from "../bus.js";
import type { FileStore, JobRecord } from "../store.js";

export interface RenderOutcome {
  readonly outputPath: string;
  readonly qaPass: boolean;
  readonly qaVerdicts: JsonValue;
  readonly executed: readonly string[];
  readonly cached: readonly string[];
  readonly finalHash: string;
  readonly durationTicks: number;
  /** 实际执行 Provider 汇总（多通道逗号列出；单通道即该 id）。 */
  readonly providerId: string;
  /** 逐场景实际执行 Provider（降级/缓存命中如实记录，不报协商首选）。 */
  readonly sceneProviders: readonly {
    readonly sceneId: string;
    readonly providerId: string;
  }[];
  readonly variant: string | null;
}
export interface RenderPortOptions {
  readonly variant?: string | null;
  readonly providerId?: string;
  /** 提案预览渲染：模拟折叠提案命令后渲染，不落日志（改后联系表）。 */
  readonly proposalId?: ProposalId;
  readonly licenseRequirement?: "any" | "permissive-only";
  readonly rightsRequirement?: "any" | "commercial-confirmed";
  readonly onProgress?: (progress: {
    readonly done: number;
    readonly total: number;
    readonly current: string;
  }) => void;
}
/** 渲染端口：组合根注入。signal 取消必须被尊重（子进程终止）。 */
export type RenderPort = (
  projectId: ProjectId,
  outputName: string,
  signal: AbortSignal,
  options: RenderPortOptions,
) => Promise<Result<RenderOutcome>>;

/**
 * 配方端口：组合根注入（platform 不依赖 recipes 包，无环）。
 * kind 判别配方；script 为未解析脚本 JSON（解析在配方包运行时校验），
 * generation-resume 时 script 为 {projectId}。产出报告 JSON。
 */
export type RecipeKind = "comic-drama" | "clip" | "generation-resume";
export interface RecipePortOptions {
  readonly outputName?: string;
  readonly approver?: string;
  readonly autoApprove?: boolean;
  readonly author?: string;
}
export type RecipePort = (
  kind: RecipeKind,
  script: JsonValue,
  options: RecipePortOptions,
) => Promise<Result<JsonValue>>;

export interface ServicePorts {
  readonly render?: RenderPort;
  readonly recipe?: RecipePort;
  /** 生成 Provider 注册表（组合根注入）；缺省时请求单按聊天中介挂起。 */
  readonly generationProviders?: readonly ProviderContract[];
  /** 时钟注入（履约超时/审批时刻）；缺省 Date.now。 */
  readonly now?: () => number;
}

/** 跨模块回调：generation 关键帧提案走 proposals.propose（构造注入）。 */
export type ProposeFn = (
  id: ProjectId,
  proposal: Proposal<"proposed">,
  idempotencyKey: string,
  expectedRevision: number,
) => Promise<Result<JsonValue>>;

/** 跨模块回调：queries.status 读前懒过期扫走 generation（构造注入）。 */
export type SweepFulfillmentsFn = (
  id: ProjectId,
) => Promise<Result<readonly FulfillmentRecord[]>>;

export const proposalSummary = (p: Proposal): JsonValue => ({
  id: p.id,
  status: p.status,
  baseRevision: p.baseRevision,
  author: p.author,
  hash: proposalHash(p),
  pendingCommandIds: p.commands.map((c) => c.id),
  acceptedCommandIds: [...p.acceptedCommandIds],
  ...(p.invalidReason !== undefined ? { invalidReason: p.invalidReason } : {}),
  ...(p.approval !== undefined
    ? { approval: { hash: p.approval.hash, approver: p.approval.approver, approvedAtMs: p.approval.approvedAtMs } }
    : {}),
});

export const fulfillmentSummary = (r: FulfillmentRecord): JsonValue => ({
  id: r.request.id,
  status: r.status,
  sceneId: r.request.sceneId,
  shotId: r.request.shotId,
  stage: r.request.stage,
  candidateIndex: r.request.candidateIndex,
  anchorRole: r.request.anchorRole,
  verification: r.request.verification,
  mediaKind: r.request.mediaKind,
  providerId: r.request.providerId,
  fulfillment: r.request.fulfillment,
  prompt: r.request.prompt,
  negativePrompt: r.request.negativePrompt,
  promptHash: r.request.promptHash,
  // 结构化订单骨架（ADR-026）：cues/quality/预算/锚随单下发，
  // 履约方逐拍对照生成、回报逐项判定，平台可机器校验覆盖度。
  cues: JSON.parse(JSON.stringify(r.request.cues)) as JsonValue,
  quality: r.request.quality
    ? (JSON.parse(JSON.stringify(r.request.quality)) as JsonValue)
    : null,
  beatMap: r.request.beatMap
    ? (JSON.parse(JSON.stringify(r.request.beatMap)) as JsonValue)
    : null,
  budget: r.request.budget ? { ...r.request.budget } : null,
  idempotencyKey: r.request.idempotencyKey,
  durationTicks: r.request.durationTicks,
  width: r.request.width,
  height: r.request.height,
  referenceAssets: r.request.referenceAssets.map((ref) => ({ ...ref })),
  characterIds: [...r.request.characterIds],
  anchors: r.request.anchors ? { ...r.request.anchors } : null,
  anchorMode: r.request.anchorMode,
  degradationNote: r.request.degradationNote,
  seed: r.request.seed,
  seedControl: r.request.seedControl,
  handleTicks: { ...r.request.handleTicks },
  estimate: { ...r.request.estimate },
  baseRevision: r.request.baseRevision,
  createdAtMs: r.request.createdAtMs,
  expiresAtMs: r.request.expiresAtMs,
  queue: {
    attempts: r.request.queueAttempts,
    nextAttemptAtMs: r.request.queueNextAttemptAtMs,
    claimedBy: r.request.queueClaimedBy,
    claimedAtMs: r.request.queueClaimedAtMs,
    lastFailure: r.request.queueLastFailure
      ? JSON.parse(JSON.stringify(r.request.queueLastFailure)) as JsonValue : null,
  },
  ...(r.status === "fulfilled"
    ? {
        delivery: {
          assetHash: r.delivery.assetHash,
          mediaType: r.delivery.mediaType,
          byteLength: r.delivery.byteLength,
          actualPrompt: r.delivery.actualPrompt,
          firstLastFrameUsed: r.delivery.firstLastFrameUsed,
          actualSeed: r.delivery.actualSeed,
          ...(r.delivery.note !== undefined ? { note: r.delivery.note } : {}),
          deliveredBy: r.delivery.deliveredBy,
          deliveredAtMs: r.delivery.deliveredAtMs,
          provenance: JSON.parse(JSON.stringify(r.delivery.provenance)) as JsonValue,
        },
      }
    : {}),
  ...(r.status === "rejected" ? { reason: r.reason, rejectedBy: r.rejectedBy, failure: JSON.parse(JSON.stringify(r.failure)) as JsonValue } : {}),
  ...(r.status === "cancelled" ? { reason: r.reason, cancelledBy: r.cancelledBy } : {}),
  ...(r.status === "expired" ? { expiredAtMs: r.expiredAtMs } : {}),
});

export const jobSummary = (j: JobRecord): JsonValue => ({
  id: j.id,
  kind: j.kind,
  status: j.status,
  ...(j.progress !== undefined ? { progress: { ...j.progress } } : {}),
  ...(j.variant !== undefined ? { variant: j.variant } : {}),
  ...(j.providerId !== undefined ? { providerId: j.providerId } : {}),
  ...(j.proposalId !== undefined ? { proposalId: j.proposalId } : {}),
  ...(j.stage !== undefined ? { stage: j.stage } : {}),
  ...(j.outputPath !== undefined ? { outputPath: j.outputPath } : {}),
  ...(j.detail !== undefined ? { detail: j.detail } : {}),
  ...(j.qaPass !== undefined ? { qaPass: j.qaPass } : {}),
  ...(j.finalHash !== undefined ? { finalHash: j.finalHash } : {}),
  ...(j.durationTicks !== undefined ? { durationTicks: j.durationTicks } : {}),
  ...(j.executed !== undefined ? { executed: [...j.executed] } : {}),
  ...(j.cached !== undefined ? { cached: [...j.cached] } : {}),
});

/**
 * 共享上下文：store/bus/ports 只在此持有一份，各模块构造注入同一实例。
 * 幂等与 revision 校验语义唯一实现处（锁/账本语义不许各模块复制）。
 */
export class ServiceContext {
  constructor(
    readonly store: FileStore,
    readonly bus: CommandBus,
    readonly ports: ServicePorts,
  ) {}

  now(): number {
    return this.ports.now ? this.ports.now() : Date.now();
  }

  /**
   * 幂等执行：查-执行-记账全程在项目写锁内串行。记录读/写失败一律
   * err 且不继续执行——读不到记录就执行等于放弃幂等保证。
   * refreshHit：同键同请求命中时刷新返回（如 render job 已终态）。
   */
  async idempotent(
    id: ProjectId,
    key: string,
    request: JsonValue,
    run: () => Promise<Result<JsonValue>>,
    refreshHit?: (stored: JsonValue) => Promise<Result<JsonValue>>,
  ): Promise<Result<JsonValue>> {
    if (key.trim() === "") {
      return err({ kind: "validation", message: "写工具必须带 idempotencyKey" });
    }
    const requestHash = hashJson(request);
    return this.store.withProjectLock(id, async () => {
      const records = await this.store.readIdempotency(id);
      if (!records.ok) return records;
      const hit = records.value.find((r) => r.key === key);
      if (hit) {
        if (hit.requestHash !== requestHash) {
          return err({ kind: "conflict", message: `幂等键 ${key} 已用于不同请求` });
        }
        return refreshHit ? refreshHit(hit.result) : ok(hit.result);
      }
      const result = await run();
      if (!result.ok) return result;
      const current = await this.store.readIdempotency(id);
      if (!current.ok) return current;
      const written = await this.store.writeIdempotency(id, [
        ...current.value,
        { key, requestHash, result: result.value },
      ]);
      if (!written.ok) return written;
      return result;
    });
  }

  async checkRevision(id: ProjectId, expectedRevision: number): Promise<Result<number>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    if (state.value.revision !== expectedRevision) {
      return err({
        kind: "conflict",
        message: `前置 revision ${expectedRevision} != 当前 ${state.value.revision}`,
      });
    }
    return ok(state.value.revision);
  }
}
