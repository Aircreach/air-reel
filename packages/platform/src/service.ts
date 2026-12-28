// service：命令总线之上的工具面。HTTP/MCP/CLI 都是它的客户端（docs/01/02）。
// 写操作一律带幂等键 + 前置 revision：重复调用不重复花钱、不重复落日志；
// revision 对不上直接冲突，不静默合并。渲染经注入的 RenderPort 执行——
// 平台不认识具体 Provider，组合根（cli）负责组装。
import { access } from "node:fs/promises";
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
  addCost,
  estimateRange,
  foldLog,
  generateEditProposal,
  judgeBudget,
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
  zeroCost,
  type EditIntent,
  type ProjectMeta,
  type Proposal,
  type Scene,
} from "@aircreach/air-reel-domain";
import type { CommandBus } from "./bus.js";
import type { FileStore, JobRecord } from "./store.js";

export interface RenderOutcome {
  readonly outputPath: string;
  readonly qaPass: boolean;
  readonly qaVerdicts: JsonValue;
  readonly executed: readonly string[];
  readonly cached: readonly string[];
  readonly finalHash: string;
  readonly durationTicks: number;
  readonly providerId: string;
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

export class AirReelService {
  private readonly controllers = new Map<string, AbortController>();
  private readonly jobPromises = new Map<string, Promise<JobRecord>>();

  constructor(
    private readonly store: FileStore,
    private readonly bus: CommandBus,
    private readonly ports: ServicePorts,
  ) {}

  // ---- 读工具 ----
  async status(id: ProjectId): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const proposals = await this.bus.proposals(id);
    if (!proposals.ok) return proposals;
    const jobs = await this.store.readJobs(id);
    if (!jobs.ok) return jobs;
    const timeline = projectTimeline(state.value);
    const runtimeLock = projectRuntimeLock(state.value);
    const budget = projectBudget(state.value);
    const ledger = await this.store.readLedger(id);
    const ledgerSummary = ledger.ok ? summarizeLedger(ledger.value) : null;
    const budgetVerdict =
      budget.ok && budget.value && ledgerSummary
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
      sceneCount: timeline.ok ? timeline.value.clips.length : 0,
      totalDurationTicks: timeline.ok ? timeline.value.totalDuration : 0,
      variants: [...listVariants(state.value)],
      runtimeLock: runtimeLock.ok ? runtimeLock.value : null,
      overBudget: budgetVerdict ? budgetVerdict.overBudget : false,
      proposals: proposals.value.map(proposalSummary),
      jobs: jobs.value.map(jobSummary),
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
    const latest = [...jobs.value].reverse().find((j) => j.status === "succeeded" && j.outputPath);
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
    const budget = state.ok ? projectBudget(state.value) : null;
    const verdict =
      budget && budget.ok && budget.value
        ? judgeBudget(budget.value, summary.totalActual)
        : null;
    // 下一次渲染区间：以账本最近一次 render-scene 预估合计为基数展宽；
    // 无历史时区间基数为零并如实标注来源，不编造数字。
    const lastRenderEstimate = ledger.value
      .filter((e) => e.actionKind === "render-scene")
      .reduce((acc, e) => addCost(acc, e.estimate), zeroCost);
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
    const afterScenes = after.ok ? projectScenes(after.value) : null;
    const jobs = await this.store.readJobs(id);
    const latestRender = jobs.ok
      ? [...jobs.value].reverse().find((j) => j.status === "succeeded" && j.outputPath && !j.proposalId)
      : undefined;
    const previewRender = jobs.ok
      ? [...jobs.value]
          .reverse()
          .find((j) => j.status === "succeeded" && j.outputPath && j.proposalId === proposalId)
      : undefined;
    return ok({
      project: id,
      proposal: proposalSummary(target),
      revision: before.value.revision,
      conflict: after.ok ? null : after.error.message,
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
        scenes: beforeScenes.ok ? sceneSummary(beforeScenes.value) : [],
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
  private async idempotent(
    id: ProjectId,
    key: string,
    request: JsonValue,
    run: () => Promise<Result<JsonValue>>,
  ): Promise<Result<JsonValue>> {
    if (key.trim() === "") {
      return err({ kind: "validation", message: "写工具必须带 idempotencyKey" });
    }
    const requestHash = hashJson(request);
    const records = await this.store.readIdempotency(id);
    if (records.ok) {
      const hit = records.value.find((r) => r.key === key);
      if (hit) {
        return hit.requestHash === requestHash
          ? ok(hit.result)
          : err({ kind: "conflict", message: `幂等键 ${key} 已用于不同请求` });
      }
    }
    const result = await run();
    if (!result.ok) return result;
    const current = await this.store.readIdempotency(id);
    if (current.ok) {
      await this.store.writeIdempotency(id, [
        ...current.value,
        { key, requestHash, result: result.value },
      ]);
    }
    return result;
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
    // 项目可能已由同键创建：先查幂等记录再建，避免重复创建冲突误报。
    if (await this.store.projectExists(meta.id)) {
      const records = await this.store.readIdempotency(meta.id);
      const hit = records.ok ? records.value.find((r) => r.key === idempotencyKey) : undefined;
      if (hit && hit.requestHash === hashJson(request)) return ok(hit.result);
      return err({ kind: "conflict", message: `项目已存在: ${meta.id}` });
    }
    const created = await this.bus.createProject(meta);
    if (!created.ok) return created;
    return this.idempotent(meta.id, idempotencyKey, request, async () =>
      ok({ project: meta.id, revision: 0, stateHash: stateHash(created.value) }),
    );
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
      { tool: "propose", proposal: proposal.id, hash: proposalHash(proposal), expectedRevision },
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
  ): Promise<Result<JsonValue>> {
    return this.idempotent(
      id,
      idempotencyKey,
      { tool: "approve", proposal: proposalId, expectedHash, expectedRevision },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const approved = await this.bus.approve(id, proposalId, expectedHash);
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
        const jobId = `job-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`;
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
        await this.store.writeJobs(id, [...jobs.value.filter((j) => j.id !== jobId), running]);
        const controller = new AbortController();
        this.controllers.set(jobId, controller);
        const port = this.ports.render;
        // 任务记录写入串行化：进度写不得在完成写之后落地复活 running。
        let writeChain: Promise<void> = Promise.resolve();
        const enqueueJobWrite = (update: (jobs: readonly JobRecord[]) => JobRecord[]): Promise<void> => {
          writeChain = writeChain.then(async () => {
            const current = await this.store.readJobs(id);
            if (current.ok) await this.store.writeJobs(id, update(current.value));
          });
          return writeChain;
        };
        const promise = (async (): Promise<JobRecord> => {
          const outcome = await port(id, outputName, controller.signal, {
            ...options,
            onProgress: (progress) => {
              void enqueueJobWrite((jobs) =>
                jobs.map((j) =>
                  j.id === jobId && j.status === "running" ? { ...j, progress } : j,
                ),
              );
            },
          });
          const finished: JobRecord = outcome.ok
            ? {
                id: jobId,
                kind: "render",
                status: "succeeded",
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
          await enqueueJobWrite((jobs) =>
            jobs.map((j) => (j.id === jobId ? finished : j)),
          );
          this.controllers.delete(jobId);
          return finished;
        })();
        this.jobPromises.set(jobId, promise);
        return ok({ job: jobSummary(running), revision: expectedRevision });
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
