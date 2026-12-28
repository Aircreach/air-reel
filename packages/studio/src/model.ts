// studio 读模型：Storyboard 数据 + 状态清单派生（docs/07）。
// 读直达 domain 读投影（唯一跨层边，白名单执法）；写一律经 service 工具面。
// 界面状态不是真相：本模块只把日志/任务/账本投影成呈现数据。
import type { JsonValue, ProjectId, Result } from "@aircreach/air-reel-core";
import { ok } from "@aircreach/air-reel-core";
import {
  listVariants,
  projectSubtitles,
  projectTimeline,
  projectVariant,
} from "@aircreach/air-reel-domain";
import type {
  AirReelService,
  CommandBus,
  FileStore,
  JobRecord,
} from "@aircreach/air-reel-platform";

/** 状态清单（docs/07）：每种状态有呈现与出路，判别联合穷尽。 */
export type StudioState =
  | { readonly kind: "empty-project"; readonly message: string; readonly action: string }
  | { readonly kind: "generating"; readonly message: string; readonly action: string }
  | {
      readonly kind: "rendering";
      readonly message: string;
      readonly action: string;
      readonly jobId: string;
      readonly done: number;
      readonly total: number;
    }
  | { readonly kind: "provider-failed"; readonly message: string; readonly action: string }
  | { readonly kind: "qa-failed"; readonly message: string; readonly action: string }
  | { readonly kind: "proposal-conflict"; readonly message: string; readonly action: string }
  | { readonly kind: "over-budget"; readonly message: string; readonly action: string }
  | { readonly kind: "ready"; readonly message: string; readonly action: string };

export interface StudioStateInput {
  readonly sceneCount: number;
  readonly jobs: readonly JobRecord[];
  readonly proposalStatuses: readonly string[];
  readonly qaPass: boolean | null;
  readonly overBudget: boolean;
  readonly recipeStage: string | null;
}

export function deriveStudioStates(input: StudioStateInput): readonly StudioState[] {
  const states: StudioState[] = [];
  if (input.sceneCount === 0) {
    states.push({
      kind: "empty-project",
      message: "空项目：还没有分镜结构",
      action: "用讲解配方脚本生成分镜，或经提案添加结构意见层",
    });
  }
  if (input.recipeStage !== null) {
    states.push({
      kind: "generating",
      message: `生成中：配方阶段 ${input.recipeStage}`,
      action: "等待阶段完成；失败会保留已登记素材与账本记录",
    });
  }
  const running = input.jobs.find((j) => j.status === "running");
  if (running) {
    states.push({
      kind: "rendering",
      message: `渲染中：${running.progress?.current ?? "queued"}`,
      action: "可取消任务；取消不影响项目日志与已缓存动作",
      jobId: running.id,
      done: running.progress?.done ?? 0,
      total: running.progress?.total ?? 0,
    });
  }
  const latest = [...input.jobs].reverse()[0];
  if (latest && latest.status === "failed") {
    states.push({
      kind: "provider-failed",
      message: `Provider/渲染失败：${latest.detail ?? "未知错误"}`,
      action: "重试渲染，或切换渲染通道后再试",
    });
  }
  if (input.qaPass === false) {
    states.push({
      kind: "qa-failed",
      message: "QA 不通过：见下方逐项判定与阈值",
      action: "按失败项定位镜头/响度/字幕，修改后重新渲染",
    });
  }
  if (input.proposalStatuses.includes("invalidated")) {
    states.push({
      kind: "proposal-conflict",
      message: "提案冲突失效：部分接受后剩余命令重验未通过",
      action: "查看失效原因，基于当前 revision 重新提案，不静默合并",
    });
  }
  if (input.overBudget) {
    states.push({
      kind: "over-budget",
      message: "成本超预算：账本实际消耗已超过预算意见",
      action: "查看成本面板的超支维度；调高预算意见或减少生成/渲染",
    });
  }
  if (states.length === 0) {
    states.push({
      kind: "ready",
      message: "就绪",
      action: "可渲染、审批提案或运行配方",
    });
  }
  return states;
}

/**
 * 渲染通道呈现数据（注册表驱动，ADR-016）：组合根从注册的 Provider
 * contract 派生后注入，studio 只收数据、不 import providers-*，
 * ui.ts 不硬编码具体 Provider。新通道注册后自动出现在列表里。
 */
export interface RenderChannel {
  readonly id: string;
  readonly label: string;
  readonly licenseNote: string;
}

export interface StoryboardDeps {
  readonly store: FileStore;
  readonly bus: CommandBus;
  readonly service: AirReelService;
  readonly channels: readonly RenderChannel[];
}

/**
 * Storyboard 读模型 JSON：场景卡片（domain 投影）+ 变体规格 + 提案 diff
 * （service）+ 任务/进度 + QA + 成本（账本区间带来源）+ 状态清单。
 */
export async function buildStoryboard(
  deps: StoryboardDeps,
  id: ProjectId,
  variant: string | null,
  recipeStage: string | null,
): Promise<Result<JsonValue>> {
  const state = await deps.bus.state(id);
  if (!state.ok) return state;
  const spec = projectVariant(state.value, variant);
  if (!spec.ok) return spec;
  const timeline = projectTimeline(state.value, variant);
  const cues = projectSubtitles(state.value, variant);
  const proposals = await deps.bus.proposals(id);
  if (!proposals.ok) return proposals;
  const jobs = await deps.store.readJobs(id);
  if (!jobs.ok) return jobs;
  const cost = await deps.service.costReport(id);
  const qa = await deps.service.qa(id);
  const status = await deps.service.status(id);
  const diffs: JsonValue[] = [];
  for (const proposal of proposals.value) {
    if (["proposed", "approved", "partially-applied", "invalidated"].includes(proposal.status)) {
      const diff = await deps.service.proposalDiff(id, proposal.id);
      if (diff.ok) diffs.push(diff.value);
    }
  }
  const costValue =
    cost.ok && typeof cost.value === "object" && cost.value !== null && !Array.isArray(cost.value)
      ? (cost.value as Record<string, JsonValue>)
      : {};
  const budget = costValue["budget"];
  const overBudget =
    typeof budget === "object" && budget !== null && !Array.isArray(budget)
      ? (budget as Record<string, JsonValue>)["overBudget"] === true
      : false;
  const qaValue =
    qa.ok && typeof qa.value === "object" && qa.value !== null && !Array.isArray(qa.value)
      ? (qa.value as Record<string, JsonValue>)
      : null;
  const scenes = timeline.ok
    ? timeline.value.clips.map((clip) => ({
        id: clip.scene.id,
        title: clip.scene.title,
        subtitle: clip.scene.subtitle,
        narration: clip.scene.narration,
        durationTicks: clip.scene.durationTicks,
        durationSecondsX100: Math.round((clip.scene.durationTicks * 100) / 120000),
        startTick: clip.interval.start,
        endTick: clip.interval.end,
        visualKind: clip.scene.visualKind ?? "code-scene",
        ...(clip.scene.narrationAsset ? { narrationAsset: clip.scene.narrationAsset } : {}),
        ...(clip.scene.visualAsset ? { visualAsset: clip.scene.visualAsset } : {}),
      }))
    : [];
  const states = deriveStudioStates({
    sceneCount: scenes.length,
    jobs: jobs.value,
    proposalStatuses: proposals.value.map((p) => p.status),
    qaPass: qaValue ? qaValue["qaPass"] === true : null,
    overBudget,
    recipeStage,
  });
  const latestRender = [...jobs.value]
    .reverse()
    // qa-failed 产物保留，联系表照常可读（状态呈现不变）。
    .find((j) => (j.status === "succeeded" || j.status === "qa-failed") && j.outputPath && !j.proposalId);
  return ok({
    project: id,
    title: state.value.meta.title,
    channels: deps.channels.map((c) => ({ ...c })),
    revision: state.value.revision,
    variant: spec.value.name,
    variants: [...listVariants(state.value)],
    canvas: {
      width: spec.value.canvas.width,
      height: spec.value.canvas.height,
      frameRate: { ...spec.value.canvas.frameRate },
    },
    subtitleSafeArea: { ...spec.value.subtitle },
    totalDurationTicks: timeline.ok ? timeline.value.totalDuration : 0,
    scenes,
    subtitles: cues.ok
      ? cues.value.map((cue) => ({
          sceneId: cue.sceneId,
          text: cue.text,
          startTick: cue.interval.start,
          endTick: cue.interval.end,
        }))
      : [],
    status: status.ok ? status.value : null,
    proposals: diffs,
    jobs: jobs.value.map((j) => ({
      id: j.id,
      kind: j.kind,
      status: j.status,
      ...(j.progress ? { progress: { ...j.progress } } : {}),
      ...(j.variant ? { variant: j.variant } : {}),
      ...(j.providerId ? { providerId: j.providerId } : {}),
      ...(j.proposalId ? { proposalId: j.proposalId } : {}),
      ...(j.detail ? { detail: j.detail } : {}),
      ...(j.outputPath ? { outputPath: j.outputPath, contactSheetPath: `${j.outputPath}.contact.jpg` } : {}),
      ...(j.qaPass !== undefined ? { qaPass: j.qaPass } : {}),
    })),
    qa: qaValue,
    cost: cost.ok ? cost.value : null,
    states: states.map((s) => ({ ...s })),
    ...(latestRender?.outputPath
      ? { latestContactSheetPath: `${latestRender.outputPath}.contact.jpg` }
      : {}),
  });
}
