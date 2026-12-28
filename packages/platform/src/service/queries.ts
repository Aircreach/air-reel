// service/queries：只读工具面——status/preview/timeline/transcript/qa/
// costReport/proposalDiff。读投影与摘要组装，不落日志、不改状态
// （status 读前懒过期扫经构造注入的 sweepFulfillments，属 generation）。
// 禁止：写工具与业务变更；禁止 import 兄弟模块（只经 shared 与构造
// 注入）；禁止第二份时间轴/文稿真相（投影只读 domain，docs/02）。
import { access } from "node:fs/promises";
import {
  err,
  ok,
  type JsonValue,
  type ProjectId,
  type ProposalId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  addCost,
  estimateRange,
  foldLog,
  judgeBudget,
  lastRenderSceneEstimate,
  listVariants,
  projectBudget,
  projectRuntimeLock,
  projectScenes,
  projectSubtitles,
  projectTimeline,
  projectTranscript,
  projectVariant,
  rebaseCommands,
  resolveSelection,
  stateHash,
  summarizeLedger,
  zeroCost,
  type Scene,
} from "@aircreach/air-reel-domain";
import type { JobRecord } from "../store.js";
import {
  jobSummary,
  proposalSummary,
  type ServiceContext,
  type SweepFulfillmentsFn,
} from "./shared.js";

export class QueriesModule {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly sweepFulfillments: SweepFulfillmentsFn,
  ) {}

  async status(id: ProjectId): Promise<Result<JsonValue>> {
    const state = await this.ctx.bus.state(id);
    if (!state.ok) return state;
    const proposals = await this.ctx.bus.proposals(id);
    if (!proposals.ok) return proposals;
    const jobs = await this.ctx.store.readJobs(id);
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
    const ledger = await this.ctx.store.readLedger(id);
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
    const state = await this.ctx.bus.state(id);
    if (!state.ok) return state;
    const spec = projectVariant(state.value, variant ?? null);
    if (!spec.ok) return spec;
    const timeline = projectTimeline(state.value, variant ?? null);
    if (!timeline.ok) return timeline;
    const cues = projectSubtitles(state.value, variant ?? null);
    if (!cues.ok) return cues;
    const jobs = await this.ctx.store.readJobs(id);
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
    const state = await this.ctx.bus.state(id);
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
    const state = await this.ctx.bus.state(id);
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

  async qa(id: ProjectId): Promise<Result<JsonValue>> {
    const jobs = await this.ctx.store.readJobs(id);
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
    const assets = await this.ctx.bus.assets(id);
    if (!assets.ok) return assets;
    let total = zeroCost;
    const byGenerator = new Map<string, number>();
    for (const asset of assets.value) {
      total = addCost(total, asset.provenance.cost);
      const generator = asset.provenance.generator ?? "(none)";
      byGenerator.set(generator, (byGenerator.get(generator) ?? 0) + 1);
    }
    const ledger = await this.ctx.store.readLedger(id);
    if (!ledger.ok) return ledger;
    const summary = summarizeLedger(ledger.value);
    const state = await this.ctx.bus.state(id);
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
    const proposals = await this.ctx.bus.proposals(id);
    if (!proposals.ok) return proposals;
    const target = proposals.value.find((p) => p.id === proposalId);
    if (!target) return err({ kind: "not-found", message: `提案不存在: ${proposalId}` });
    const meta = await this.ctx.bus.meta(id);
    if (!meta.ok) return meta;
    const log = await this.ctx.bus.log(id);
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
    const jobs = await this.ctx.store.readJobs(id);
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
}
