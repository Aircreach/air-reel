// service：命令总线之上的工具面。HTTP/MCP/CLI 都是它的客户端（docs/01/02）。
// 写操作一律带幂等键 + 前置 revision：重复调用不重复花钱、不重复落日志；
// revision 对不上直接冲突，不静默合并。渲染经注入的 RenderPort 执行——
// 平台不认识具体 Provider，组合根（cli）负责组装。
import { access } from "node:fs/promises";
import {
  err,
  hashBytes,
  hashJson,
  ok,
  parseAssetHash,
  parseCommandId,
  parseLayerId,
  parseProposalId,
  type CommandId,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  addCost,
  estimateRange,
  foldLog,
  generateEditProposal,
  isAssetRights,
  judgeBudget,
  lastRenderSceneEstimate,
  listVariants,
  projectBudget,
  projectRuntimeLock,
  projectScenes,
  projectSubtitles,
  projectTimeline,
  projectTranscript,
  resolveSelection,
  projectVariant,
  proposalHash,
  rebaseCommands,
  stateHash,
  summarizeLedger,
  validateCanvasDimensions,
  zeroCost,
  cancelRecord,
  checkKeyframeGate,
  composeGenerationPrompt,
  expireRecord,
  fulfillRecord,
  generationPromptHash,
  projectCharacters,
  projectKeyframes,
  rejectRecord,
  sceneToOpinionJson,
  type AssetRights,
  type CostVector,
  type EditIntent,
  type FulfillmentRecord,
  type GenerationDelivery,
  type GenerationRequest,
  type GenerationStage,
  type Layer,
  type ProjectMeta,
  type Proposal,
  type Scene,
} from "@aircreach/air-reel-domain";
import {
  cheapestPolicy,
  estimateCostSafe,
  healthCheckSafe,
  negotiate,
  type ProviderContract,
} from "@aircreach/air-reel-engine";
import type { CommandBus } from "./bus.js";
import { runOutsideProjectLocks } from "./lock.js";
import type { FileStore, JobRecord } from "./store.js";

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

export interface ServicePorts {
  readonly render?: RenderPort;
  /** 生成 Provider 注册表（组合根注入）；缺省时请求单按聊天中介挂起。 */
  readonly generationProviders?: readonly ProviderContract[];
  /** 时钟注入（履约超时/审批时刻）；缺省 Date.now。 */
  readonly now?: () => number;
}

const proposalSummary = (p: Proposal): JsonValue => ({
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

const fulfillmentSummary = (r: FulfillmentRecord): JsonValue => ({
  id: r.request.id,
  status: r.status,
  sceneId: r.request.sceneId,
  stage: r.request.stage,
  mediaKind: r.request.mediaKind,
  providerId: r.request.providerId,
  fulfillment: r.request.fulfillment,
  prompt: r.request.prompt,
  negativePrompt: r.request.negativePrompt,
  promptHash: r.request.promptHash,
  durationTicks: r.request.durationTicks,
  width: r.request.width,
  height: r.request.height,
  referenceAssets: [...r.request.referenceAssets],
  characterIds: [...r.request.characterIds],
  ...(r.request.keyframeAsset ? { keyframeAsset: r.request.keyframeAsset } : {}),
  seed: r.request.seed,
  estimate: { ...r.request.estimate },
  baseRevision: r.request.baseRevision,
  createdAtMs: r.request.createdAtMs,
  expiresAtMs: r.request.expiresAtMs,
  ...(r.status === "fulfilled"
    ? {
        delivery: {
          assetHash: r.delivery.assetHash,
          mediaType: r.delivery.mediaType,
          byteLength: r.delivery.byteLength,
          deliveredBy: r.delivery.deliveredBy,
          deliveredAtMs: r.delivery.deliveredAtMs,
          provenance: JSON.parse(JSON.stringify(r.delivery.provenance)) as JsonValue,
        },
      }
    : {}),
  ...(r.status === "rejected" ? { reason: r.reason, rejectedBy: r.rejectedBy } : {}),
  ...(r.status === "cancelled" ? { reason: r.reason, cancelledBy: r.cancelledBy } : {}),
  ...(r.status === "expired" ? { expiredAtMs: r.expiredAtMs } : {}),
});
const jobSummary = (j: JobRecord): JsonValue => ({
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

/** service 渲染并发上限：超限排队不拒绝（job 保持 running/queued）。 */
export const MAX_CONCURRENT_RENDERS = 2;

export class AirReelService {
  private readonly controllers = new Map<string, AbortController>();
  private readonly jobPromises = new Map<string, Promise<JobRecord>>();
  private renderActive = 0;
  private readonly renderWaiters: {
    readonly grant: () => void;
    readonly signal: AbortSignal;
    readonly onAbort: () => void;
  }[] = [];

  /**
   * 渲染槽位（FIFO 排队）：拿到槽位返回 true；排队中被取消返回 false
   * 且不占槽。释放时唤醒队首未取消者。
   */
  private acquireRenderSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.renderActive < MAX_CONCURRENT_RENDERS) {
      this.renderActive++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const waiter = {
        signal,
        grant: (): void => {
          signal.removeEventListener("abort", waiter.onAbort);
          resolve(true);
        },
        onAbort: (): void => {
          const index = this.renderWaiters.indexOf(waiter);
          if (index >= 0) this.renderWaiters.splice(index, 1);
          resolve(false);
        },
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.renderWaiters.push(waiter);
    });
  }
  private releaseRenderSlot(): void {
    const next = this.renderWaiters.shift();
    if (next && !next.signal.aborted) {
      next.grant(); // 槽位直接转交，renderActive 不变
      return;
    }
    this.renderActive = Math.max(0, this.renderActive - 1);
    if (next) this.releaseRenderSlot();
  }

  constructor(
    private readonly store: FileStore,
    private readonly bus: CommandBus,
    private readonly ports: ServicePorts,
  ) {}

  private now(): number {
    return this.ports.now ? this.ports.now() : Date.now();
  }

  // ---- 读工具 ----
  async status(id: ProjectId): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const proposals = await this.bus.proposals(id);
    if (!proposals.ok) return proposals;
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    // timeline/runtime/budget/ledger 解析失败显式 err，不报假健康
    // （sceneCount=0 / overBudget=false 冒充正常）。
    // 无 scenes 意见 = 空项目（合法，sceneCount=0）；scenes 形状损坏才 err。
    const timeline = state.value.resolved["scenes"] === undefined
      ? null
      : projectTimeline(state.value);
    if (timeline && !timeline.ok) return timeline;
    const runtimeLock = projectRuntimeLock(state.value);
    if (!runtimeLock.ok) return runtimeLock;
    const budget = projectBudget(state.value);
    if (!budget.ok) return budget;
    const swept = await this.sweepFulfillments(id);
    if (!swept.ok) return swept;
    const ledger = await this.store.readLedger(id);
    if (!ledger.ok) return ledger;
    const ledgerSummary = summarizeLedger(ledger.value);
    const budgetVerdict = budget.value
      ? judgeBudget(budget.value, ledgerSummary.totalActual)
      : null;
    return ok({
      project: state.value.meta.id,
      title: state.value.meta.title,
      revision: state.value.revision,
      stateHash: stateHash(state.value),
      canvas: {
        width: state.value.meta.canvas.width,
        height: state.value.meta.canvas.height,
        frameRate: { ...state.value.meta.canvas.frameRate },
      },
      layers: state.value.layers.map((l) => l.id),
      sceneCount: timeline ? timeline.value.clips.length : 0,
      totalDurationTicks: timeline ? timeline.value.totalDuration : 0,
      variants: [...listVariants(state.value)],
      runtimeLock: runtimeLock.value,
      // 无预算意见时 overBudget=false 是如实（无预算可超），budget=null 区分。
      overBudget: budgetVerdict ? budgetVerdict.overBudget : false,
      budget: budgetVerdict
        ? {
            overBudget: budgetVerdict.overBudget,
            exceededDimensions: [...budgetVerdict.exceededDimensions],
          }
        : null,
      proposals: proposals.value.map(proposalSummary),
      jobs: jobs.value.map(jobSummary),
      pendingFulfillments: swept.value.filter((r) => r.status === "requested").length,
    });
  }

  async preview(id: ProjectId, variant?: string | null): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const spec = projectVariant(state.value, variant ?? null);
    if (!spec.ok) return spec;
    const timeline = projectTimeline(state.value, variant ?? null);
    if (!timeline.ok) return timeline;
    const cues = projectSubtitles(state.value, variant ?? null);
    if (!cues.ok) return cues;
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    // qa-failed 产物保留可预览（状态如实区分，联系表照常呈现）。
    const latest = [...jobs.value]
      .reverse()
      .find((j) => (j.status === "succeeded" || j.status === "qa-failed") && j.outputPath);
    let contactSheetPath: string | undefined;
    if (latest?.outputPath) {
      const candidate = `${latest.outputPath}.contact.jpg`;
      try {
        await access(candidate);
        contactSheetPath = candidate;
      } catch {
        contactSheetPath = undefined;
      }
    }
    return ok({
      project: id,
      revision: state.value.revision,
      variant: spec.value.name,
      canvas: {
        width: spec.value.canvas.width,
        height: spec.value.canvas.height,
        frameRate: { ...spec.value.canvas.frameRate },
      },
      subtitleSafeArea: { ...spec.value.subtitle },
      variants: [...listVariants(state.value)],
      totalDurationTicks: timeline.value.totalDuration,
      scenes: timeline.value.clips.map((clip) => ({
        id: clip.scene.id,
        title: clip.scene.title,
        subtitle: clip.scene.subtitle,
        narration: clip.scene.narration,
        durationTicks: clip.scene.durationTicks,
        startTick: clip.interval.start,
        endTick: clip.interval.end,
        visualKind: clip.scene.visualKind ?? "code-scene",
        ...(clip.scene.narrationAsset ? { narrationAsset: clip.scene.narrationAsset } : {}),
        ...(clip.scene.visualAsset ? { visualAsset: clip.scene.visualAsset } : {}),
      })),
      subtitles: cues.value.map((cue) => ({
        sceneId: cue.sceneId,
        text: cue.text,
        startTick: cue.interval.start,
        endTick: cue.interval.end,
      })),
      ...(latest?.outputPath ? { latestRenderPath: latest.outputPath } : {}),
      ...(contactSheetPath ? { contactSheetPath } : {}),
    });
  }


  /** Timeline 读投影：三轨 tick 布局 + 来源/锁定 + 共享选中/revision。 */
  async timeline(
    id: ProjectId,
    options: { variant?: string | null; sceneId?: string | null; playheadTick?: number | null } = {},
  ): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const variant = options.variant ?? null;
    const timeline = projectTimeline(state.value, variant);
    if (!timeline.ok) return timeline;
    const selection = resolveSelection(
      state.value, options.sceneId ?? null, options.playheadTick ?? null, variant);
    if (!selection.ok) return selection;
    return ok({
      project: id,
      revision: state.value.revision,
      variant,
      totalDurationTicks: timeline.value.totalDuration,
      source: timeline.value.source ? { ...timeline.value.source } : null,
      selection: {
        sceneId: selection.value.sceneId,
        sceneIndex: selection.value.sceneIndex,
        playheadTick: selection.value.playheadTick,
        interval: selection.value.interval ? { ...selection.value.interval } : null,
      },
      tracks: timeline.value.tracks.map((track) => ({
        kind: track.kind, label: track.label,
        clips: track.clips.map((clip) => ({
          sceneId: clip.sceneId, label: clip.label, detail: clip.detail,
          startTick: clip.interval.start, endTick: clip.interval.end,
        })),
      })),
    });
  }

  /** Transcript 读投影：逐句逐词对齐（无词界降级句级并标注）+ 共享选中。 */
  async transcript(
    id: ProjectId,
    options: { variant?: string | null; sceneId?: string | null; playheadTick?: number | null } = {},
  ): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const variant = options.variant ?? null;
    const transcript = projectTranscript(state.value, variant);
    if (!transcript.ok) return transcript;
    const selection = resolveSelection(
      state.value, options.sceneId ?? null, options.playheadTick ?? null, variant);
    if (!selection.ok) return selection;
    return ok({
      project: id,
      revision: state.value.revision,
      variant,
      totalDurationTicks: transcript.value.totalDuration,
      source: transcript.value.source ? { ...transcript.value.source } : null,
      selection: {
        sceneId: selection.value.sceneId,
        sceneIndex: selection.value.sceneIndex,
        playheadTick: selection.value.playheadTick,
      },
      sentences: transcript.value.sentences.map((s) => ({
        sceneId: s.sceneId, title: s.title, subtitle: s.subtitle, narration: s.narration,
        startTick: s.interval.start, endTick: s.interval.end,
        alignment: s.alignment, narrationStale: s.narrationStale,
        words: s.words.map((w) => ({
          text: w.text, startTick: w.interval.start, endTick: w.interval.end,
        })),
      })),
    });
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
    return this.store.withProjectLock(id, async () => {
      const state = await this.bus.state(id);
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

  async qa(id: ProjectId): Promise<Result<JsonValue>> {
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    const latest = [...jobs.value].reverse().find((j) => j.qaVerdicts !== undefined);
    if (!latest) {
      return err({ kind: "not-found", message: `项目 ${id} 尚无渲染 QA，先 render` });
    }
    return ok({
      project: id,
      jobId: latest.id,
      qaPass: latest.qaPass ?? false,
      verdicts: latest.qaVerdicts as JsonValue,
      ...(latest.outputPath ? { outputPath: latest.outputPath } : {}),
    });
  }

  /**
   * 成本报告（cost_report）：素材出处向量 + 成本账本实际消耗/预估偏差
   * + 预算判定 + 下一次整片渲染的成本区间（带来源，docs/07）。
   */
  async costReport(id: ProjectId): Promise<Result<JsonValue>> {
    const assets = await this.bus.assets(id);
    if (!assets.ok) return assets;
    let total = zeroCost;
    const byGenerator = new Map<string, number>();
    for (const asset of assets.value) {
      total = addCost(total, asset.provenance.cost);
      const generator = asset.provenance.generator ?? "(none)";
      byGenerator.set(generator, (byGenerator.get(generator) ?? 0) + 1);
    }
    const ledger = await this.store.readLedger(id);
    if (!ledger.ok) return ledger;
    const summary = summarizeLedger(ledger.value);
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const budget = projectBudget(state.value);
    if (!budget.ok) return budget;
    const verdict = budget.value ? judgeBudget(budget.value, summary.totalActual) : null;
    // 下一次渲染区间：只取最近一次渲染的 render-scene 预估集为基数
    // （不累加全部历史）；无历史时基数为零并如实标注来源。
    const lastRenderEstimate = lastRenderSceneEstimate(ledger.value);
    const range = estimateRange(lastRenderEstimate, ledger.value);
    return ok({
      project: id,
      assetCount: assets.value.length,
      assetCostTotal: { ...total },
      assetsByGenerator: Object.fromEntries(byGenerator),
      ledger: {
        entryCount: summary.entryCount,
        totalEstimate: { ...summary.totalEstimate },
        totalActual: { ...summary.totalActual },
        deviation: { ...summary.deviation },
        deviationPermille: { ...summary.deviationPermille },
        byProvider: JSON.parse(JSON.stringify(summary.byProvider)) as JsonValue,
        byActionKind: JSON.parse(JSON.stringify(summary.byActionKind)) as JsonValue,
        recent: ledger.value.slice(-20).map((e) => ({
          id: e.id,
          actionKind: e.actionKind,
          providerId: e.providerId,
          outcome: e.outcome,
          estimate: { ...e.estimate },
          actual: { ...e.actual },
          estimateSource: e.estimateSource,
          ...(e.sceneId !== undefined ? { sceneId: e.sceneId } : {}),
          ...(e.variant !== undefined ? { variant: e.variant } : {}),
        })),
      },
      budget: verdict
        ? {
            overBudget: verdict.overBudget,
            exceededDimensions: [...verdict.exceededDimensions],
            budget: { ...verdict.budget },
            actual: { ...verdict.actual },
          }
        : null,
      nextRenderRange: {
        low: { ...range.low },
        high: { ...range.high },
        source: range.source,
        detail: range.detail,
      },
    });
  }

  /**
   * 提案 diff：命令逐条 + 改前/改后场景对照。改后状态由纯折叠模拟，
   * 不落日志；模拟失败即冲突呈现（不静默合并，docs/07）。
   */
  async proposalDiff(id: ProjectId, proposalId: ProposalId): Promise<Result<JsonValue>> {
    const proposals = await this.bus.proposals(id);
    if (!proposals.ok) return proposals;
    const target = proposals.value.find((p) => p.id === proposalId);
    if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
    const meta = await this.bus.meta(id);
    if (!meta.ok) return meta;
    const log = await this.bus.log(id);
    if (!log.ok) return log;
    const before = foldLog(meta.value, log.value);
    if (!before.ok) return before;
    const rebased = rebaseCommands(target.commands, log.value.length);
    const after = foldLog(meta.value, [...log.value, ...rebased]);
    const sceneSummary = (scenes: readonly Scene[]): JsonValue =>
      scenes.map((s) => ({
        id: s.id,
        title: s.title,
        subtitle: s.subtitle,
        narration: s.narration,
        durationTicks: s.durationTicks,
        visualKind: s.visualKind ?? "code-scene",
      }));
    const beforeScenes = projectScenes(before.value);
    if (!beforeScenes.ok) return beforeScenes;
    const afterScenes = after.ok ? projectScenes(after.value) : null;
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    const hasArtifact = (j: JobRecord): boolean =>
      (j.status === "succeeded" || j.status === "qa-failed") && !!j.outputPath;
    const latestRender = [...jobs.value]
      .reverse()
      .find((j) => hasArtifact(j) && !j.proposalId);
    const previewRender = [...jobs.value]
      .reverse()
      .find((j) => hasArtifact(j) && j.proposalId === proposalId);
    return ok({
      project: id,
      proposal: proposalSummary(target),
      revision: before.value.revision,
      conflict: !after.ok
        ? after.error.message
        : afterScenes && !afterScenes.ok
          ? afterScenes.error.message
          : null,
      commands: target.commands.map((c) => ({
        id: c.id,
        author: c.author,
        reason: c.reason,
        scope: c.scope,
        reversibility: c.reversibility,
        body:
          c.body.kind === "add-layer"
            ? {
                kind: "add-layer",
                layerId: c.body.layer.id,
                strength: c.body.layer.strength,
                locksScope: c.body.layer.locksScope,
                opinionKeys: Object.keys(c.body.layer.opinions),
                opinions: c.body.layer.opinions as JsonValue,
              }
            : { kind: "remove-layer", layerId: c.body.layerId },
      })),
      before: {
        stateHash: stateHash(before.value),
        scenes: sceneSummary(beforeScenes.value),
        ...(latestRender?.outputPath
          ? { contactSheetPath: `${latestRender.outputPath}.contact.jpg` }
          : {}),
      },
      after: after.ok
        ? {
            stateHash: stateHash(after.value),
            scenes: afterScenes && afterScenes.ok ? sceneSummary(afterScenes.value) : [],
            ...(previewRender?.outputPath
              ? { contactSheetPath: `${previewRender.outputPath}.contact.jpg` }
              : {}),
          }
        : null,
    });
  }

  // ---- 写工具（幂等键 + 前置 revision）----
  /**
   * 幂等执行：查-执行-记账全程在项目写锁内串行。记录读/写失败一律
   * err 且不继续执行——读不到记录就执行等于放弃幂等保证。
   * refreshHit：同键同请求命中时刷新返回（如 render job 已终态）。
   */
  private async idempotent(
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

  private async checkRevision(id: ProjectId, expectedRevision: number): Promise<Result<number>> {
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
    return this.store.withProjectLock(meta.id, async () => {
      if (await this.store.projectExists(meta.id)) {
        const records = await this.store.readIdempotency(meta.id);
        if (!records.ok) return records;
        const hit = records.value.find((r) => r.key === idempotencyKey);
        if (hit && hit.requestHash === hashJson(request)) return ok(hit.result);
        return err({ kind: "conflict", message: `项目已存在: ${meta.id}` });
      }
      const created = await this.bus.createProject(meta);
      if (!created.ok) return created;
      return this.idempotent(meta.id, idempotencyKey, request, async () =>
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
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "propose",
        proposal: JSON.parse(JSON.stringify(proposal)) as JsonValue,
        expectedRevision,
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (proposal.baseRevision !== expectedRevision) {
          return err({
            kind: "conflict",
            message: `提案 baseRevision ${proposal.baseRevision} != 前置 revision ${expectedRevision}`,
          });
        }
        const proposed = await this.bus.propose(id, proposal);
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
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "approve", proposal: proposalId, expectedHash, expectedRevision,
        approver, approvedAtMs: approvedAtMs ?? null,
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const approved = await this.bus.approve(id, proposalId, expectedHash, {
          approver,
          approvedAtMs: approvedAtMs ?? this.now(),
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
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "apply",
        proposal: proposalId,
        accepted: acceptedCommandIds === null ? "all" : [...acceptedCommandIds],
        expectedRevision,
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (acceptedCommandIds === null) {
          const applied = await this.bus.applyProposal(id, proposalId);
          if (!applied.ok) return applied;
          const proposals = await this.bus.proposals(id);
          const summary = proposals.ok
            ? proposals.value.find((p) => p.id === proposalId)
            : undefined;
          return ok({
            revision: applied.value.revision,
            stateHash: stateHash(applied.value),
            ...(summary ? { proposal: proposalSummary(summary) } : {}),
          });
        }
        const partial = await this.bus.applyProposalPartial(id, proposalId, acceptedCommandIds);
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
    return this.idempotent(
      id,
      idempotencyKey,
      { tool: "reject", proposal: proposalId, expectedRevision },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const rejected = await this.bus.reject(id, proposalId);
        return rejected.ok
          ? ok({ proposal: proposalSummary(rejected.value), revision: expectedRevision })
          : rejected;
      },
    );
  }

  async render(
    id: ProjectId,
    outputName: string,
    idempotencyKey: string,
    expectedRevision: number,
    options: RenderPortOptions = {},
  ): Promise<Result<JsonValue>> {
    const jobId = `job-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`;
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "render",
        outputName,
        expectedRevision,
        variant: options.variant ?? null,
        providerId: options.providerId ?? null,
        proposalId: options.proposalId ?? null,
        licenseRequirement: options.licenseRequirement ?? "any",
        rightsRequirement: options.rightsRequirement ?? "any",
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (!this.ports.render) {
          return err({ kind: "capability", message: "本进程未注入 RenderPort，无法渲染" });
        }
        const jobs = await this.store.readJobs(id);
        if (!jobs.ok) return jobs;
        const running: JobRecord = {
          id: jobId,
          kind: "render",
          status: "running",
          progress: { done: 0, total: 0, current: "queued" },
          ...(options.variant ? { variant: options.variant } : {}),
          ...(options.providerId ? { providerId: options.providerId } : {}),
          ...(options.proposalId ? { proposalId: options.proposalId } : {}),
        };
        const written = await this.store.writeJobs(
          id,
          [...jobs.value.filter((j) => j.id !== jobId), running],
        );
        if (!written.ok) return written;
        const controller = new AbortController();
        this.controllers.set(jobId, controller);
        const port = this.ports.render;
        // 任务记录写入串行化 + 项目写锁：进度写不得在完成写之后落地
        // 复活 running，也不得与其它写工具的登记表读-改-写交错。
        let writeChain: Promise<void> = Promise.resolve();
        const enqueueJobWrite = (update: (jobs: readonly JobRecord[]) => JobRecord[]): Promise<void> => {
          writeChain = writeChain.then(async () => {
            try {
              await this.store.withProjectLock(id, async () => {
                const current = await this.store.readJobs(id);
                if (!current.ok) return current;
                return this.store.writeJobs(id, update(current.value));
              });
            } catch {
              // 登记写失败不击穿任务链；任务终态以 waitJob/文件为准复核。
            }
          });
          return writeChain;
        };
        // 渲染执行本身不持锁：job 异步体退出持锁上下文，登记写再真加锁。
        const promise = runOutsideProjectLocks(async (): Promise<JobRecord> => {
          let finished: JobRecord;
          // 并发上限排队：超限等槽（job 已登记 running/queued），不拒绝；
          // 排队中取消则不执行 port，落 cancelled。
          const acquired = await this.acquireRenderSlot(controller.signal);
          try {
            const outcome: Result<RenderOutcome> = !acquired
              ? err({ kind: "capability" as const, message: "渲染已取消（排队中）" })
              : await port(id, outputName, controller.signal, {
              ...options,
              onProgress: (progress) => {
                void enqueueJobWrite((jobs) =>
                  jobs.map((j) =>
                    j.id === jobId && j.status === "running" ? { ...j, progress } : j,
                  ),
                );
              },
              });
            finished = outcome.ok
              ? {
                  id: jobId,
                  kind: "render",
                  // QA 不通过状态如实区分（产物保留），不冒充 succeeded。
                  status: outcome.value.qaPass ? "succeeded" : "qa-failed",
                  outputPath: outcome.value.outputPath,
                  qaPass: outcome.value.qaPass,
                  qaVerdicts: outcome.value.qaVerdicts,
                  finalHash: outcome.value.finalHash,
                  durationTicks: outcome.value.durationTicks,
                  executed: outcome.value.executed,
                  cached: outcome.value.cached,
                  providerId: outcome.value.providerId,
                  ...(outcome.value.variant ? { variant: outcome.value.variant } : {}),
                  ...(options.proposalId ? { proposalId: options.proposalId } : {}),
                }
              : {
                  id: jobId,
                  kind: "render",
                  status: controller.signal.aborted ? "cancelled" : "failed",
                  detail: outcome.error.message,
                  ...(options.variant ? { variant: options.variant } : {}),
                  ...(options.providerId ? { providerId: options.providerId } : {}),
                  ...(options.proposalId ? { proposalId: options.proposalId } : {}),
                };
          } catch (e) {
            // port 抛错落 failed/cancelled + detail，不留 running 僵尸任务。
            finished = {
              id: jobId,
              kind: "render",
              status: controller.signal.aborted ? "cancelled" : "failed",
              detail: e instanceof Error ? e.message : String(e),
              ...(options.variant ? { variant: options.variant } : {}),
              ...(options.providerId ? { providerId: options.providerId } : {}),
              ...(options.proposalId ? { proposalId: options.proposalId } : {}),
            };
          }
          try {
            await enqueueJobWrite((jobs) =>
              jobs.map((j) => (j.id === jobId ? finished : j)),
            );
          } finally {
            if (acquired) this.releaseRenderSlot();
            this.controllers.delete(jobId);
            this.jobPromises.delete(jobId);
          }
          return finished;
        });
        this.jobPromises.set(jobId, promise);
        return ok({ job: jobSummary(running), revision: expectedRevision });
      },
      // 同幂等键重调：job 已终态返回终态摘要，不回放旧 running。
      async (stored) => {
        const jobs = await this.store.readJobs(id);
        if (!jobs.ok) return jobs;
        const job = jobs.value.find((j) => j.id === jobId);
        return job && job.status !== "running"
          ? ok({ job: jobSummary(job), revision: expectedRevision })
          : ok(stored);
      },
    );
  }

  async cancel(
    id: ProjectId,
    jobId: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.idempotent(
      id,
      idempotencyKey,
      { tool: "cancel", jobId, expectedRevision },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const jobs = await this.store.readJobs(id);
        if (!jobs.ok) return jobs;
        const job = jobs.value.find((j) => j.id === jobId);
        if (!job) return err({ kind: "not-found", message: `任务不存在: ${jobId}` });
        if (job.status !== "running") {
          return ok({ job: jobSummary(job), revision: expectedRevision });
        }
        const controller = this.controllers.get(jobId);
        if (!controller) {
          return err({
            kind: "conflict",
            message: `任务 ${jobId} 不在本进程运行（可能已随进程重启中断），无法取消`,
          });
        }
        controller.abort();
        return ok({
          job: { ...(jobSummary(job) as Record<string, JsonValue>), status: "cancelling" },
          revision: expectedRevision,
        });
      },
    );
  }


  // ---- 生成履约（ADR-015）：请求单挂起、交付回填、关键帧门 ----
  /**
   * 懒过期扫：requested 超 expiresAtMs → expired 并落盘（超时语义）。
   * 写操作：在项目写锁内读-改-写；读/写失败 err，不假装无履约单。
   */
  async sweepFulfillments(
    id: ProjectId,
  ): Promise<Result<readonly FulfillmentRecord[]>> {
    return this.store.withProjectLock(id, async () => {
      const records = await this.store.readFulfillments(id);
      if (!records.ok) return records;
      const now = this.now();
      const swept = records.value.map((r) => expireRecord(r, now));
      if (swept.some((r, i) => r !== records.value[i])) {
        const written = await this.store.writeFulfillments(id, swept);
        if (!written.ok) return written;
      }
      return ok(swept);
    });
  }

  async fulfillments(
    id: ProjectId,
    status?: string | null,
  ): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const swept = await this.sweepFulfillments(id);
    if (!swept.ok) return swept;
    const records = swept.value;
    const filtered = status ? records.filter((r) => r.status === status) : records;
    return ok({
      project: id,
      revision: state.value.revision,
      fulfillments: filtered.map(fulfillmentSummary),
      pending: records.filter((r) => r.status === "requested").length,
    });
  }

  /**
   * 发生成请求单：协商选 Provider（权利/许可/履约方式硬过滤、健康降级
   * 留痕）、关键帧门、预算门（账本实际+待履约预估+本单预估超预算显式
   * 拒绝）。同场景同阶段同提示词已有待履约单则返回既有单，不重复花钱。
   */
  async requestGeneration(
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
    // ttl 校验在幂等哈希前：非整数进规范编码会抛错而非校验错误。
    if (input.ttlMs !== undefined && (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0)) {
      return err({
        kind: "validation",
        message: `ttlMs 必须是正整数毫秒: ${String(input.ttlMs)}`,
      });
    }
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "generation_request", sceneId: input.sceneId, stage: input.stage,
        providerId: input.providerId ?? null, variant: input.variant ?? null,
        ttlMs: input.ttlMs ?? null,
        rightsRequirement: input.rightsRequirement ?? null,
        licenseRequirement: input.licenseRequirement ?? null,
        fulfillments: input.fulfillments ? [...input.fulfillments] : null,
        expectedRevision,
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const state = await this.bus.state(id);
        if (!state.ok) return state;
        const scenes = projectScenes(state.value, input.variant ?? null);
        if (!scenes.ok) return scenes;
        const scene = scenes.value.find((s) => s.id === input.sceneId);
        if (!scene) return err({ kind: "not-found", message: `场景不存在: ${input.sceneId}` });
        if (!scene.generation) {
          return err({ kind: "validation", message: `场景 ${scene.id} 没有 generation 规格` });
        }
        if (input.stage === "keyframe" && !scene.generation.keyframe) {
          return err({
            kind: "validation",
            message: `场景 ${scene.id} 未声明 keyframe=true，不需要关键帧请求`,
          });
        }
        const characters = projectCharacters(state.value);
        if (!characters.ok) return characters;
        const composed = composeGenerationPrompt(scene, characters.value);
        if (!composed.ok) return composed;
        let keyframeAsset: GenerationRequest["keyframeAsset"];
        if (input.stage === "visual") {
          const gate = checkKeyframeGate(state.value, scene, composed.value);
          if (!gate.ok) return gate;
          keyframeAsset = gate.value?.assetHash;
        }
        const spec = projectVariant(state.value, input.variant ?? null);
        if (!spec.ok) return spec;
        const mediaKind = input.stage === "keyframe"
          ? "image" as const
          : scene.generation.kind === "video" ? "generated-video" as const : "image" as const;
        // Provider 选择：注入注册表时协商+健康降级；未注入且指定 providerId
        // 时按聊天中介挂起（适配层履约），不假装自动。
        const providers = this.ports.generationProviders ?? [];
        let providerId: string;
        let fulfillment: GenerationRequest["fulfillment"];
        let estimate: CostVector;
        const attempts: { providerId: string; outcome: string; detail: string }[] = [];
        if (providers.length === 0) {
          // 空注册表无 caps 可验：权利/许可/履约硬要求下拒绝，不静默挂起
          // 一个无法证明满足要求的通道。
          const rightsReq = input.rightsRequirement ?? "any";
          const licenseReq = input.licenseRequirement ?? "any";
          if (
            rightsReq === "commercial-confirmed" ||
            licenseReq === "permissive-only" ||
            (input.fulfillments !== undefined &&
              !input.fulfillments.includes("chat-mediated"))
          ) {
            return err({
              kind: "provider",
              message:
                `无可行生成通道：本进程未注入生成 Provider 注册表，无法验证 ` +
                `rights=${rightsReq}/license=${licenseReq}` +
                (input.fulfillments
                  ? `/fulfillments=${input.fulfillments.join("/")}`
                  : "") +
                ` 要求；请由组合根注入满足要求的 Provider，或放宽要求后按聊天中介挂起`,
            });
          }
          if (!input.providerId) {
            return err({
              kind: "capability",
              message: "本进程未注入生成 Provider 注册表：请指定 providerId 按聊天中介挂起，或由组合根注入",
            });
          }
          providerId = input.providerId;
          fulfillment = "chat-mediated";
          estimate = { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 };
        } else {
          const pool = input.providerId
            ? providers.filter((p) => p.id === input.providerId)
            : providers;
          if (input.providerId && pool.length === 0) {
            return err({ kind: "not-found", message: `生成 Provider 不存在: ${input.providerId}` });
          }
          const result = negotiate(
            {
              mediaKind,
              width: spec.value.canvas.width,
              height: spec.value.canvas.height,
              durationTicks: scene.durationTicks,
              rightsRequirement: input.rightsRequirement ?? "any",
              licenseRequirement: input.licenseRequirement ?? "any",
              ...(input.fulfillments ? { fulfillments: input.fulfillments } : {}),
            },
            pool,
            cheapestPolicy,
          );
          let chosen: ProviderContract | null = null;
          // 健康排序惩罚：degraded 不优先于 healthy；healthCheck 抛错归 down 留痕。
          const probed = [];
          for (const [order, candidate] of result.feasible.entries()) {
            probed.push({ candidate, health: await healthCheckSafe(candidate), order });
          }
          for (const { candidate, health } of probed) {
            if (health.kind === "down") {
              attempts.push({ providerId: candidate.id, outcome: "unhealthy", detail: health.detail });
            }
          }
          const rank = (kind: string): number => (kind === "healthy" ? 0 : 1);
          probed.sort((a, b) => rank(a.health.kind) - rank(b.health.kind) || a.order - b.order);
          for (const { candidate, health } of probed) {
            if (health.kind === "down") continue;
            attempts.push({
              providerId: candidate.id,
              outcome: "selected",
              detail: health.kind === "degraded" ? `degraded: ${health.detail}` : health.kind,
            });
            chosen = candidate;
            break;
          }
          if (!chosen) {
            return err({
              kind: "provider",
              message:
                `无可行生成通道（${mediaKind}）: ` +
                JSON.stringify({
                  rejected: result.rejected.map((r) => ({ id: r.provider.id, reason: r.reason })),
                  attempts,
                }),
            });
          }
          providerId = chosen.id;
          fulfillment = chosen.fulfillment;
          const estimateResult = estimateCostSafe(chosen, {
            sceneId: scene.id, stage: input.stage, mediaKind,
            width: spec.value.canvas.width, height: spec.value.canvas.height,
            durationTicks: scene.durationTicks,
          });
          estimate = estimateResult.cost;
          if (estimateResult.failure) {
            attempts.push({
              providerId: chosen.id, outcome: "estimate-failed", detail: estimateResult.failure,
            });
          }
        }
        const promptHash = generationPromptHash(composed.value);
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const records = swept.value;
        const existing = records.find(
          (r) => r.status === "requested" && r.request.sceneId === scene.id &&
            r.request.stage === input.stage && r.request.promptHash === promptHash &&
            r.request.providerId === providerId,
        );
        if (existing) {
          return ok({
            fulfillment: fulfillmentSummary(existing),
            revision: expectedRevision,
            deduplicated: true,
            attempts,
          });
        }
        // 预算门：账本实际 + 待履约预估 + 本单预估，任一维超预算显式拒绝。
        const budget = projectBudget(state.value);
        if (!budget.ok) return budget;
        if (budget.value) {
          const ledger = await this.store.readLedger(id);
          if (!ledger.ok) return ledger;
          let committed = summarizeLedger(ledger.value).totalActual;
          for (const r of records) {
            if (r.status === "requested") committed = addCost(committed, r.request.estimate);
          }
          const projected = addCost(committed, estimate);
          const verdict = judgeBudget(budget.value, projected);
          if (verdict.overBudget) {
            return err({
              kind: "capability",
              message:
                `超预算拒绝发单：维度 ${verdict.exceededDimensions.join(",")} ` +
                `预计累计 ${JSON.stringify(projected)} > 预算 ${JSON.stringify(budget.value)}；` +
                `请提高预算意见或减少生成请求`,
            });
          }
        }
        const now = this.now();
        const ticket: GenerationRequest = {
          id: `gen-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`,
          sceneId: scene.id,
          stage: input.stage,
          mediaKind,
          prompt: composed.value.prompt,
          negativePrompt: composed.value.negativePrompt,
          promptHash,
          durationTicks: scene.durationTicks,
          width: spec.value.canvas.width,
          height: spec.value.canvas.height,
          referenceAssets: [
            ...composed.value.referenceAssets,
            ...(keyframeAsset && !composed.value.referenceAssets.includes(keyframeAsset)
              ? [keyframeAsset]
              : []),
          ],
          characterIds: [...scene.generation.characterIds],
          characterFingerprint: composed.value.characterFingerprint,
          ...(keyframeAsset ? { keyframeAsset } : {}),
          seed: state.value.meta.seed,
          providerId,
          fulfillment,
          estimate,
          baseRevision: expectedRevision,
          createdAtMs: now,
          expiresAtMs: now + (input.ttlMs ?? 86_400_000),
        };
        const record: FulfillmentRecord = { status: "requested", request: ticket };
        const written = await this.store.writeFulfillments(id, [...records, record]);
        if (!written.ok) return written;
        return ok({
          fulfillment: fulfillmentSummary(record),
          revision: expectedRevision,
          deduplicated: false,
          attempts,
        });
      },
    );
  }

  /**
   * 交付回填：结果冻结为内容寻址素材 + 出处（提示词/参数/成本）+ 账本。
   * 幂等交付（同键同素材）返回原记录，不重复登记素材、不重复记账。
   */
  async deliverFulfillment(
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
    // 输入校验在幂等哈希前：非整数 cost 进规范编码会抛错而非校验错误。
      if (!isAssetRights(input.rights)) {
        return err({
          kind: "validation",
          message: `rights 不合法: ${String(input.rights)}（须为 commercial-confirmed|unconfirmed|unknown）`,
        });
      }
      if (typeof input.license !== "string" || input.license.trim() === "") {
        return err({ kind: "validation", message: "license 必须是非空白许可声明" });
      }
      if (typeof input.deliveredBy !== "string" || input.deliveredBy.trim() === "") {
        return err({ kind: "validation", message: "deliveredBy 必须是非空白交付者标识" });
      }
      if (input.bytesBase64 !== undefined && input.assetHash !== undefined) {
        return err({
          kind: "validation",
          message: "bytesBase64 与 assetHash 不得同时给：二选一交付（字节或已登记素材）",
        });
      }
      // params 不得覆盖 provenance 系统字段：出处由平台凭请求单组装，
      // 交付方参数只能补充，不能改写 source/license/rights/cost 等。
      const reservedParams = new Set([
        "source", "license", "rights", "cost", "generator", "prompt", "seed",
        "requestId", "sceneId", "stage", "mediaKind", "promptHash",
        "negativePrompt", "characterIds", "fulfillment", "deliveredBy",
        "assetHash", "mediaType", "byteLength",
      ]);
      for (const [key, value] of Object.entries(input.params ?? {})) {
        if (reservedParams.has(key)) {
          return err({
            kind: "validation",
            message: `params.${key} 是 provenance 系统字段，不许交付方覆盖`,
          });
        }
        if (typeof value !== "string") {
          return err({ kind: "validation", message: `params.${key} 必须是字符串` });
        }
      }
      for (const dim of ["currencyMinor", "quotaUnits", "wallClockMs"] as const) {
        const v = input.cost?.[dim];
        if (v !== undefined && (!Number.isInteger(v) || v < 0)) {
          return err({ kind: "validation", message: `cost.${dim} 必须是非负整数: ${String(v)}` });
        }
      }
    return this.idempotent(
      id,
      idempotencyKey,
      {
        tool: "fulfillment_deliver", fulfillmentId,
        assetHash: input.assetHash ?? null,
        bytesHash: input.bytesBase64
          ? hashBytes(Buffer.from(input.bytesBase64, "base64"))
          : null,
        mediaType: input.mediaType ?? null,
        license: input.license,
        rights: input.rights,
        deliveredBy: input.deliveredBy,
        cost: input.cost ? { ...input.cost } : null,
        params: input.params ? { ...input.params } : null,
        expectedRevision,
      },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const records = swept.value;
        const record = records.find((r) => r.request.id === fulfillmentId);
        if (!record) return err({ kind: "not-found", message: `履约单不存在: ${fulfillmentId}` });
        let bytes: Uint8Array | null = null;
        let assetHash: GenerationDelivery["assetHash"];
        let mediaType: string;
        let byteLength: number;
        // mediaType 必须与请求 mediaKind 同族（image/*、video/*、audio/*）。
        const mediaPrefix =
          record.request.mediaKind === "image"
            ? "image/"
            : record.request.mediaKind === "generated-video"
              ? "video/"
              : "audio/";
        const checkMediaType = (candidate: string): Result<void> =>
          candidate.startsWith(mediaPrefix) && candidate.length > mediaPrefix.length
            ? ok(undefined)
            : err({
                kind: "validation",
                message:
                  `mediaType ${candidate} 与请求 mediaKind ${record.request.mediaKind} 不匹配` +
                  `（须为 ${mediaPrefix}*）`,
              });
        if (input.bytesBase64 !== undefined) {
          // 严格 base64：非法字符/空白/非规范填充一律拒绝，不靠宽容解码猜。
          if (
            input.bytesBase64 === "" ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
              input.bytesBase64,
            )
          ) {
            return err({ kind: "validation", message: "bytesBase64 不是严格 base64 编码" });
          }
          bytes = Buffer.from(input.bytesBase64, "base64");
          if (bytes.length === 0 || Buffer.from(bytes).toString("base64") !== input.bytesBase64) {
            return err({ kind: "validation", message: "bytesBase64 不是规范 base64 编码或为空" });
          }
          if (!input.mediaType) {
            return err({ kind: "validation", message: "字节交付必须带 mediaType" });
          }
          const mediaOk = checkMediaType(input.mediaType);
          if (!mediaOk.ok) return mediaOk;
          assetHash = hashBytes(bytes);
          mediaType = input.mediaType;
          byteLength = bytes.length;
        } else if (input.assetHash) {
          const parsed = parseAssetHash(input.assetHash);
          if (!parsed.ok) return parsed;
          const assets = await this.bus.assets(id);
          if (!assets.ok) return assets;
          const asset = assets.value.find((a) => a.hash === parsed.value);
          if (!asset) {
            return err({
              kind: "not-found",
              message: `素材 ${parsed.value} 未登记：先登记出处或用字节交付`,
            });
          }
          if (input.mediaType !== undefined && input.mediaType !== asset.mediaType) {
            return err({
              kind: "validation",
              message: `mediaType ${input.mediaType} 与已登记素材 ${asset.mediaType} 不一致`,
            });
          }
          const mediaOk = checkMediaType(asset.mediaType);
          if (!mediaOk.ok) return mediaOk;
          assetHash = asset.hash;
          mediaType = asset.mediaType;
          byteLength = asset.byteLength;
        } else {
          return err({ kind: "validation", message: "交付必须带 bytesBase64 或 assetHash" });
        }
        // 缺省维回填预估：只给出部分维度时其余维按请求单预估记账。
        const cost: CostVector = {
          currencyMinor: input.cost?.currencyMinor ?? record.request.estimate.currencyMinor,
          quotaUnits: input.cost?.quotaUnits ?? record.request.estimate.quotaUnits,
          wallClockMs: input.cost?.wallClockMs ?? record.request.estimate.wallClockMs,
        };
        const delivery: GenerationDelivery = {
          assetHash,
          mediaType,
          byteLength,
          provenance: {
            source: record.request.providerId,
            license: input.license,
            rights: input.rights,
            generator: record.request.providerId,
            prompt: record.request.prompt,
            seed: record.request.seed,
            params: {
              ...(input.params ?? {}),
              // 系统字段后写：即便校验漏网也不被交付方参数覆盖。
              requestId: record.request.id,
              sceneId: record.request.sceneId,
              stage: record.request.stage,
              mediaKind: record.request.mediaKind,
              promptHash: record.request.promptHash,
              negativePrompt: record.request.negativePrompt,
              characterIds: record.request.characterIds.join(","),
              fulfillment: record.request.fulfillment,
            },
            cost,
          },
          deliveredBy: input.deliveredBy,
          deliveredAtMs: this.now(),
          idempotencyKey,
        };
        const transitioned = fulfillRecord(record, delivery);
        if (!transitioned.ok) return transitioned;
        const alreadyFulfilled = record.status === "fulfilled";
        if (!alreadyFulfilled) {
          // 预算门（实际成本）：账本实际 + 其他待履约预估 + 本单实际
          // 超预算显式拒绝且零副作用（不登记素材/不记账/不转移状态）；
          // 幂等重交付（alreadyFulfilled）不重复判定。
          const state = await this.bus.state(id);
          if (!state.ok) return state;
          const budget = projectBudget(state.value);
          if (!budget.ok) return budget;
          if (budget.value) {
            const ledger = await this.store.readLedger(id);
            if (!ledger.ok) return ledger;
            const ledgerId = `ledger-${record.request.id}`;
            const alreadyLedgered = ledger.value.some((e) => e.id === ledgerId);
            let projected = summarizeLedger(ledger.value).totalActual;
            for (const r of records) {
              if (r.status === "requested" && r.request.id !== record.request.id) {
                projected = addCost(projected, r.request.estimate);
              }
            }
            // 本单实际已入账（崩溃恢复重交付）不重复计入。
            if (!alreadyLedgered) projected = addCost(projected, cost);
            const verdict = judgeBudget(budget.value, projected);
            if (verdict.overBudget) {
              return err({
                kind: "capability",
                message:
                  `超预算拒绝交付：维度 ${verdict.exceededDimensions.join(",")} ` +
                  `预计累计 ${JSON.stringify(projected)} > 预算 ${JSON.stringify(budget.value)}；` +
                  `请提高预算意见、按更低实际成本重交付，或拒绝/取消履约单`,
              });
            }
          }
          if (bytes) {
            const put = await this.store.putBlob(bytes);
            if (!put.ok) return put;
          }
          const registered = await this.bus.registerAsset(id, {
            hash: assetHash, mediaType, byteLength, provenance: delivery.provenance,
          });
          if (!registered.ok) return registered;
          const ledger = await this.store.readLedger(id);
          if (!ledger.ok) return ledger;
          const ledgerId = `ledger-${record.request.id}`;
          if (!ledger.value.some((e) => e.id === ledgerId)) {
            const appended = await this.store.appendLedger(id, {
              id: ledgerId,
              actionKind: `generation-${record.request.stage}`,
              providerId: record.request.providerId,
              sceneId: record.request.sceneId,
              estimate: record.request.estimate,
              actual: cost,
              estimateSource: "provider-estimate",
              outcome: "succeeded",
              recordedAtMs: this.now(),
              detail: `fulfillment ${record.request.id} ${record.request.mediaKind} quota=${cost.quotaUnits}`,
            });
            if (!appended.ok) return appended;
          }
          const written = await this.store.writeFulfillments(
            id,
            records.map((r) => (r.request.id === fulfillmentId ? transitioned.value : r)),
          );
          if (!written.ok) return written;
        }
        return ok({
          fulfillment: fulfillmentSummary(transitioned.value),
          revision: expectedRevision,
          deduplicated: alreadyFulfilled,
        });
      },
    );
  }

  async rejectFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    reason: string,
    rejectedBy: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.transitionFulfillment(id, fulfillmentId, idempotencyKey, expectedRevision,
      "fulfillment_reject", { reason, by: rejectedBy },
      (record) => rejectRecord(record, reason, rejectedBy, this.now()));
  }

  async cancelFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    reason: string,
    cancelledBy: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.transitionFulfillment(id, fulfillmentId, idempotencyKey, expectedRevision,
      "fulfillment_cancel", { reason, by: cancelledBy },
      (record) => cancelRecord(record, reason, cancelledBy, this.now()));
  }

  private async transitionFulfillment(
    id: ProjectId,
    fulfillmentId: string,
    idempotencyKey: string,
    expectedRevision: number,
    tool: string,
    requestFields: { readonly reason: string; readonly by: string },
    transition: (record: FulfillmentRecord) => Result<FulfillmentRecord>,
  ): Promise<Result<JsonValue>> {
    return this.idempotent(
      id,
      idempotencyKey,
      { tool, fulfillmentId, reason: requestFields.reason, by: requestFields.by, expectedRevision },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const records = swept.value;
        const record = records.find((r) => r.request.id === fulfillmentId);
        if (!record) return err({ kind: "not-found", message: `履约单不存在: ${fulfillmentId}` });
        const next = transition(record);
        if (!next.ok) return next;
        const written = await this.store.writeFulfillments(
          id,
          records.map((r) => (r.request.id === fulfillmentId ? next.value : r)),
        );
        if (!written.ok) return written;
        return ok({ fulfillment: fulfillmentSummary(next.value), revision: expectedRevision });
      },
    );
  }

  /**
   * 关键帧提案：已交付关键帧 → 提案（keyframes 意见 + 场景 keyframeAsset）。
   * 审批（绑定哈希+审批人+时间）与应用走既有 approve/apply；拒绝后
   * 改提示词重提新关键帧请求（旧单保留审计）。
   */
  async keyframePropose(
    id: ProjectId,
    fulfillmentId: string,
    author: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    // 读履约/状态生成提案与 propose 落盘同一临界区（内层重入锁）。
    return this.store.withProjectLock(id, async () => {
      const swept = await this.sweepFulfillments(id);
      if (!swept.ok) return swept;
      const records = swept.value;
      const record = records.find((r) => r.request.id === fulfillmentId);
      if (!record) return err({ kind: "not-found", message: `履约单不存在: ${fulfillmentId}` });
      if (record.status !== "fulfilled" || record.request.stage !== "keyframe") {
        return err({
          kind: "conflict",
          message: `履约单 ${fulfillmentId} 状态 ${record.status}/${record.request.stage}，只有已交付关键帧可提案审批`,
        });
      }
      const state = await this.bus.state(id);
      if (!state.ok) return state;
      const scenes = projectScenes(state.value);
      if (!scenes.ok) return scenes;
      const existing = projectKeyframes(state.value);
      if (!existing.ok) return existing;
      const keyframes: Record<string, JsonValue> = {};
      for (const [sceneId, kf] of existing.value) {
        keyframes[sceneId] = {
          assetHash: kf.assetHash, requestId: kf.requestId, promptHash: kf.promptHash,
        };
      }
      keyframes[record.request.sceneId] = {
        assetHash: record.delivery.assetHash,
        requestId: record.request.id,
        promptHash: record.request.promptHash,
      };
      const nextScenes = scenes.value.map((s) =>
        s.id === record.request.sceneId
          ? { ...s, keyframeAsset: record.delivery.assetHash }
          : s,
      );
      const suffix = hashJson({ project: id, key: idempotencyKey }).slice(0, 12);
      const proposalId = parseProposalId(`prop-keyframe-${suffix}`);
      if (!proposalId.ok) return proposalId;
      const commandId = parseCommandId(`keyframe-${suffix}-cmd-1`);
      if (!commandId.ok) return commandId;
      const layerId = parseLayerId(`keyframe-${suffix}-layer-1`);
      if (!layerId.ok) return layerId;
      const layer: Layer = {
        id: layerId.value,
        strength: Math.max(0, ...state.value.layers.map((l) => l.strength)) + 10,
        scope: "generation",
        author,
        locksScope: false,
        opinions: {
          keyframes,
          scenes: nextScenes.map(sceneToOpinionJson),
        },
      };
      const proposal: Proposal<"proposed"> = {
        id: proposalId.value,
        baseRevision: expectedRevision,
        author,
        commands: [{
          id: commandId.value,
          expectedRevision,
          author,
          reason: `关键帧审批：场景 ${record.request.sceneId} 素材 ${record.delivery.assetHash}`,
          scope: "generation",
          reversibility: "reversible",
          body: { kind: "add-layer", layer },
        }],
        acceptedCommandIds: [],
        status: "proposed",
      };
      return this.propose(id, proposal, idempotencyKey, expectedRevision);
    });
  }

  /** 等待本进程任务完成（CLI/测试用；跨进程请轮询 status）。 */
  async waitJob(id: ProjectId, jobId: string): Promise<Result<JobRecord>> {
    const promise = this.jobPromises.get(jobId);
    if (promise) return ok(await promise);
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    const job = jobs.value.find((j) => j.id === jobId);
    return job ? ok(job) : err({ kind: "not-found", message: `任务不存在: ${jobId}` });
  }
}
