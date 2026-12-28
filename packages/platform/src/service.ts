// service：命令总线之上的工具面门面（docs/01/02，ADR-016 拆分）。
// 职责只剩组装：构造 ServiceContext（共享状态唯一持有者）与各职责
// 模块（queries/proposals/render-jobs/generation），方法逐一转发；
// 跨模块协作经构造注入回调（generation→propose、queries→sweep），
// 兄弟模块互不 import、无环。公开类型在此再导出，包外形状不变。
// 禁止：业务逻辑进门面（新功能先落对应职责模块再转发）；禁止在门面
// 持有第二份共享状态（任务登记/槽位归 render-jobs，store/bus/
// ports/时钟归 shared 的 ServiceContext）。
import type {
  CommandId,
  JsonValue,
  ProjectId,
  ProposalId,
  Result,
} from "@aircreach/air-reel-core";
import type {
  AssetRights,
  CostVector,
  EditIntent,
  FulfillmentRecord,
  GenerationStage,
  ProjectMeta,
  Proposal,
} from "@aircreach/air-reel-domain";
import type { CommandBus } from "./bus.js";
import { GenerationModule } from "./service/generation.js";
import { LongformModule } from "./service/longform.js";
import { ProposalsModule } from "./service/proposals.js";
import { QueriesModule } from "./service/queries.js";
import { RecipesModule } from "./service/recipes.js";
import { RenderJobsModule } from "./service/render-jobs.js";
import {
  ServiceContext,
  type RecipeKind,
  type RecipePortOptions,
  type RenderPortOptions,
  type ServicePorts,
} from "./service/shared.js";
import type { FileStore, JobRecord } from "./store.js";

export type {
  RecipeKind,
  RecipePort,
  RecipePortOptions,
  RenderOutcome,
  RenderPort,
  RenderPortOptions,
  ServicePorts,
} from "./service/shared.js";
export { MAX_CONCURRENT_RENDERS } from "./service/render-jobs.js";

export class AirReelService {
  private readonly queries: QueriesModule;
  private readonly proposals: ProposalsModule;
  private readonly renderJobs: RenderJobsModule;
  private readonly generation: GenerationModule;
  private readonly recipes: RecipesModule;
  private readonly longform: LongformModule;

  constructor(store: FileStore, bus: CommandBus, ports: ServicePorts) {
    const ctx = new ServiceContext(store, bus, ports);
    this.proposals = new ProposalsModule(ctx);
    this.generation = new GenerationModule(ctx, (id, proposal, key, revision) =>
      this.proposals.propose(id, proposal, key, revision),
    );
    this.queries = new QueriesModule(ctx, (id) =>
      this.generation.sweepFulfillments(id),
    );
    this.renderJobs = new RenderJobsModule(ctx);
    this.recipes = new RecipesModule(ctx);
    this.longform = new LongformModule(ctx, (id, proposal, key, revision) =>
      this.proposals.propose(id, proposal, key, revision),
    );
  }

  // ---- 读工具（queries）----
  status(id: ProjectId): Promise<Result<JsonValue>> {
    return this.queries.status(id);
  }
  preview(id: ProjectId, variant?: string | null): Promise<Result<JsonValue>> {
    return this.queries.preview(id, variant);
  }
  timeline(
    id: ProjectId,
    options: { variant?: string | null; sceneId?: string | null; playheadTick?: number | null } = {},
  ): Promise<Result<JsonValue>> {
    return this.queries.timeline(id, options);
  }
  transcript(
    id: ProjectId,
    options: { variant?: string | null; sceneId?: string | null; playheadTick?: number | null } = {},
  ): Promise<Result<JsonValue>> {
    return this.queries.transcript(id, options);
  }
  qa(id: ProjectId): Promise<Result<JsonValue>> {
    return this.queries.qa(id);
  }
  costReport(id: ProjectId): Promise<Result<JsonValue>> {
    return this.queries.costReport(id);
  }
  proposalDiff(id: ProjectId, proposalId: ProposalId): Promise<Result<JsonValue>> {
    return this.queries.proposalDiff(id, proposalId);
  }

  // ---- 提案写工具（proposals）----
  createProject(meta: ProjectMeta, idempotencyKey: string): Promise<Result<JsonValue>> {
    return this.proposals.createProject(meta, idempotencyKey);
  }
  propose(
    id: ProjectId,
    proposal: Proposal<"proposed">,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.proposals.propose(id, proposal, idempotencyKey, expectedRevision);
  }
  approve(
    id: ProjectId,
    proposalId: ProposalId,
    expectedHash: string,
    idempotencyKey: string,
    expectedRevision: number,
    approver = "local-user",
    approvedAtMs?: number,
  ): Promise<Result<JsonValue>> {
    return this.proposals.approve(
      id, proposalId, expectedHash, idempotencyKey, expectedRevision, approver, approvedAtMs,
    );
  }
  apply(
    id: ProjectId,
    proposalId: ProposalId,
    acceptedCommandIds: readonly CommandId[] | null,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.proposals.apply(id, proposalId, acceptedCommandIds, idempotencyKey, expectedRevision);
  }
  reject(
    id: ProjectId,
    proposalId: ProposalId,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.proposals.reject(id, proposalId, idempotencyKey, expectedRevision);
  }
  editPropose(
    id: ProjectId,
    intents: readonly EditIntent[],
    author: string,
    idempotencyKey: string,
    expectedRevision: number,
    variant: string | null = null,
  ): Promise<Result<JsonValue>> {
    return this.proposals.editPropose(id, intents, author, idempotencyKey, expectedRevision, variant);
  }

  // ---- 渲染任务（render-jobs）----
  render(
    id: ProjectId,
    outputName: string,
    idempotencyKey: string,
    expectedRevision: number,
    options: RenderPortOptions = {},
  ): Promise<Result<JsonValue>> {
    return this.renderJobs.render(id, outputName, idempotencyKey, expectedRevision, options);
  }
  cancel(
    id: ProjectId,
    jobId: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.renderJobs.cancel(id, jobId, idempotencyKey, expectedRevision);
  }
  /** 等待本进程任务完成（CLI/测试用；跨进程请轮询 status）。 */
  waitJob(id: ProjectId, jobId: string): Promise<Result<JobRecord>> {
    return this.renderJobs.waitJob(id, jobId);
  }

  // ---- 生成履约（generation，ADR-015）----
  sweepFulfillments(id: ProjectId): Promise<Result<readonly FulfillmentRecord[]>> {
    return this.generation.sweepFulfillments(id);
  }
  fulfillments(id: ProjectId, status?: string | null): Promise<Result<JsonValue>> {
    return this.generation.fulfillments(id, status);
  }
  requestGeneration(
    id: ProjectId,
    input: {
      readonly sceneId: string;
      readonly stage: GenerationStage;
      readonly providerId?: string;
      readonly variant?: string | null;
      readonly ttlMs?: number;
      readonly rightsRequirement?: "any" | "commercial-confirmed";
      readonly licenseRequirement?: "any" | "permissive-only";
      readonly fulfillments?: readonly ("automatic-api" | "chat-mediated" | "manual-upload")[];
    },
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.generation.requestGeneration(id, input, idempotencyKey, expectedRevision);
  }
  deliverFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    input: {
      readonly bytesBase64?: string;
      readonly assetHash?: string;
      readonly mediaType?: string;
      readonly license: string;
      /** 产出权利状态必填：登记如实标注，平台不猜测。 */
      readonly rights: AssetRights;
      readonly deliveredBy: string;
      /** 实际成本逐维可选：缺省维回填请求单预估（不写 0 冒充实测）。 */
      readonly cost?: Partial<CostVector>;
      readonly params?: Readonly<Record<string, string>>;
    },
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.generation.deliverFulfillment(id, fulfillmentId, input, idempotencyKey, expectedRevision);
  }
  rejectFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    reason: string,
    rejectedBy: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.generation.rejectFulfillment(id, fulfillmentId, reason, rejectedBy, idempotencyKey, expectedRevision);
  }
  cancelFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    reason: string,
    cancelledBy: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.generation.cancelFulfillment(id, fulfillmentId, reason, cancelledBy, idempotencyKey, expectedRevision);
  }
  keyframePropose(
    id: ProjectId,
    fulfillmentId: string,
    author: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.generation.keyframePropose(id, fulfillmentId, author, idempotencyKey, expectedRevision);
  }
  // ---- 长视频业务（longform，docs/10）----
  biblePut(id: ProjectId, bible: unknown, key: string, revision: number): Promise<Result<JsonValue>> {
    return this.longform.biblePut(id, bible, key, revision);
  }
  bibleGet(bibleId: string, version?: number): Promise<Result<JsonValue>> {
    return this.longform.bibleGet(bibleId, version);
  }
  scriptValidate(input: Parameters<LongformModule["scriptValidate"]>[0]): Promise<Result<JsonValue>> {
    return this.longform.scriptValidate(input);
  }
  bibleInvalidationReport(input: Parameters<LongformModule["bibleInvalidationReport"]>[0]): Promise<Result<JsonValue>> {
    return this.longform.bibleInvalidationReport(input);
  }
  shotCompile(input: Parameters<LongformModule["shotCompile"]>[0]): Promise<Result<JsonValue>> {
    return this.longform.shotCompile(input);
  }
  takeList(id: ProjectId, shotId?: string): Promise<Result<JsonValue>> {
    return this.longform.takeList(id, shotId);
  }
  takeRecord(id: ProjectId, input: Parameters<LongformModule["takeRecord"]>[1], key: string, revision: number): Promise<Result<JsonValue>> {
    return this.longform.takeRecord(id, input, key, revision);
  }
  takeSelect(id: ProjectId, shotId: string, takeId: string, key: string, revision: number, author?: string): Promise<Result<JsonValue>> {
    return this.longform.takeSelect(id, shotId, takeId, key, revision, author);
  }
  continuityList(id: ProjectId, shotId?: string): Promise<Result<JsonValue>> {
    return this.longform.continuityList(id, shotId);
  }
  continuityRecord(id: ProjectId, input: Parameters<LongformModule["continuityRecord"]>[1], key: string, revision: number): Promise<Result<JsonValue>> {
    return this.longform.continuityRecord(id, input, key, revision);
  }
  musicTrackPut(id: ProjectId, input: Parameters<LongformModule["musicTrackPut"]>[1], key: string, revision: number): Promise<Result<JsonValue>> {
    return this.longform.musicTrackPut(id, input, key, revision);
  }

  // ---- 配方（recipes，经注入 RecipePort）----
  runRecipe(
    kind: RecipeKind,
    script: JsonValue,
    idempotencyKey: string,
    expectedRevision: number,
    options: RecipePortOptions = {},
  ): Promise<Result<JsonValue>> {
    return this.recipes.runRecipe(kind, script, idempotencyKey, expectedRevision, options);
  }
}
