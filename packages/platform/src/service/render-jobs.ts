// service/render-jobs：渲染任务面——render/cancel/waitJob、任务登记、
// 并发槽（FIFO 排队超限不拒绝）、controllers/jobPromises 任务登记表。
// 渲染经注入的 RenderPort 执行，平台不认识具体 Provider（组合根组装）。
// 禁止：绕过任务登记直跑渲染；禁止第二份 controllers/jobPromises/槽位
// 状态（唯一持有者即本模块）；禁止 import 兄弟模块（只经 shared 与
// 构造注入）；登记写串行化与项目写锁语义不许改动复制。
import {
  err,
  hashJson,
  ok,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import { runOutsideProjectLocks } from "../lock.js";
import type { JobRecord } from "../store.js";
import {
  jobSummary,
  type RenderOutcome,
  type RenderPortOptions,
  type ServiceContext,
} from "./shared.js";

/** service 渲染并发上限：超限排队不拒绝（job 保持 running/queued）。 */
export const MAX_CONCURRENT_RENDERS = 2;

export class RenderJobsModule {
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

  constructor(private readonly ctx: ServiceContext) {}

  async render(
    id: ProjectId,
    outputName: string,
    idempotencyKey: string,
    expectedRevision: number,
    options: RenderPortOptions = {},
  ): Promise<Result<JsonValue>> {
    const jobId = `job-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`;
    return this.ctx.idempotent(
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
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        if (!this.ctx.ports.render) {
          return err({ kind: "capability", message: "本进程未注入 RenderPort，无法渲染" });
        }
        const jobs = await this.ctx.store.readJobs(id);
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
        const written = await this.ctx.store.writeJobs(
          id,
          [...jobs.value.filter((j) => j.id !== jobId), running],
        );
        if (!written.ok) return written;
        const controller = new AbortController();
        this.controllers.set(jobId, controller);
        const port = this.ctx.ports.render;
        // 任务记录写入串行化 + 项目写锁：进度写不得在完成写之后落地
        // 复活 running，也不得与其它写工具的登记表读-改-写交错。
        let writeChain: Promise<void> = Promise.resolve();
        const enqueueJobWrite = (update: (jobs: readonly JobRecord[]) => JobRecord[]): Promise<void> => {
          writeChain = writeChain.then(async () => {
            try {
              await this.ctx.store.withProjectLock(id, async () => {
                const current = await this.ctx.store.readJobs(id);
                if (!current.ok) return current;
                return this.ctx.store.writeJobs(id, update(current.value));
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
        const jobs = await this.ctx.store.readJobs(id);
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
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      { tool: "cancel", jobId, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const jobs = await this.ctx.store.readJobs(id);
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
    const jobs = await this.ctx.store.readJobs(id);
    if (!jobs.ok) return jobs;
    const job = jobs.value.find((j) => j.id === jobId);
    return job ? ok(job) : err({ kind: "not-found", message: `任务不存在: ${jobId}` });
  }
}
