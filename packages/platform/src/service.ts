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
  projectSubtitles,
  projectTimeline,
  proposalHash,
  stateHash,
  zeroCost,
  type ProjectMeta,
  type Proposal,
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
}
/** 渲染端口：组合根注入。signal 取消必须被尊重（子进程终止）。 */
export type RenderPort = (
  projectId: ProjectId,
  outputName: string,
  signal: AbortSignal,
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
      proposals: proposals.value.map(proposalSummary),
      jobs: jobs.value.map(jobSummary),
    });
  }

  async preview(id: ProjectId): Promise<Result<JsonValue>> {
    const state = await this.bus.state(id);
    if (!state.ok) return state;
    const timeline = projectTimeline(state.value);
    if (!timeline.ok) return timeline;
    const cues = projectSubtitles(state.value);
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
      totalDurationTicks: timeline.value.totalDuration,
      scenes: timeline.value.clips.map((clip) => ({
        id: clip.scene.id,
        title: clip.scene.title,
        subtitle: clip.scene.subtitle,
        startTick: clip.interval.start,
        endTick: clip.interval.end,
        visualKind: clip.scene.visualKind ?? "code-scene",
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

  /** 成本汇总：素材出处成本向量求和（完整成本账本待付费 Provider 触发，docs/02）。 */
  async cost(id: ProjectId): Promise<Result<JsonValue>> {
    const assets = await this.bus.assets(id);
    if (!assets.ok) return assets;
    let total = zeroCost;
    const byGenerator = new Map<string, number>();
    for (const asset of assets.value) {
      total = addCost(total, asset.provenance.cost);
      const generator = asset.provenance.generator ?? "(none)";
      byGenerator.set(generator, (byGenerator.get(generator) ?? 0) + 1);
    }
    return ok({
      project: id,
      assetCount: assets.value.length,
      total: { ...total },
      assetsByGenerator: Object.fromEntries(byGenerator),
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

  async render(
    id: ProjectId,
    outputName: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    return this.idempotent(
      id,
      idempotencyKey,
      { tool: "render", outputName, expectedRevision },
      async () => {
        const revision = await this.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (!this.ports.render) {
          return err({ kind: "capability", message: "本进程未注入 RenderPort，无法渲染" });
        }
        const jobId = `job-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`;
        const jobs = await this.store.readJobs(id);
        if (!jobs.ok) return jobs;
        const running: JobRecord = { id: jobId, kind: "render", status: "running" };
        await this.store.writeJobs(id, [...jobs.value.filter((j) => j.id !== jobId), running]);
        const controller = new AbortController();
        this.controllers.set(jobId, controller);
        const port = this.ports.render;
        const promise = (async (): Promise<JobRecord> => {
          const outcome = await port(id, outputName, controller.signal);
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
              }
            : {
                id: jobId,
                kind: "render",
                status: controller.signal.aborted ? "cancelled" : "failed",
                detail: outcome.error.message,
              };
          const current = await this.store.readJobs(id);
          if (current.ok) {
            await this.store.writeJobs(
              id,
              current.value.map((j) => (j.id === jobId ? finished : j)),
            );
          }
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
