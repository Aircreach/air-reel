// service/generation：生成履约面——sweepFulfillments/fulfillments/
// requestGeneration/deliverFulfillment/rejectFulfillment/cancelFulfillment/
// transitionFulfillment/keyframePropose（ADR-015/024/025/026）。
// 结构化订单下发（cues/quality/首尾锚/预算/幂等键）、验证镜门、
// 双锚关键帧门、按计划量预算门；交付结构化回报回填冻结素材+
// 出处+账本并自动记 take；关键帧双锚提案经构造注入的 propose
// 走 proposals（审批/应用同一通道）。
// 禁止：写死任何具体生成服务（协商经 engine，注册表组合根注入）；
// 禁止 import 兄弟模块（只经 shared 与构造注入）；幂等交付不重复记账、
// 预算门零副作用等语义不许在别处复制第二份。
import {
  err,
  hashBytes,
  hashJson,
  ok,
  parseAssetHash,
  parseCommandId,
  parseLayerId,
  parseProposalId,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  addCost,
  cancelRecord,
  claimNextGeneration,
  generationQueue,
  reportGenerationFailure,
  classifyFailure,
  DEFAULT_HANDLE_TICKS,
  checkKeyframeGate,
  composeGenerationPrompt,
  emptyTakeSet,
  expireRecord,
  findFlatShot,
  fulfillRecord,
  generationGroupDurationTicks,
  generationPromptHash,
  isAssetRights,
  judgeBudget,
  projectBudget,
  projectCharacters,
  projectGenerationPlan,
  projectKeyframes,
  projectMusicClock,
  projectScenes,
  projectScriptIrOpinion,
  projectVariant,
  recordTake,
  rejectRecord,
  sceneToOpinionJson,
  shotActionCues,
  summarizeLedger,
  verificationPassed,
  type AnchorMode,
  type AssetRights,
  type CostVector,
  type FulfillmentRecord,
  type GenerationDelivery,
  type GenerationRequest,
  type GenerationStage,
  type KeyframeAnchorRole,
  type Layer,
  type Proposal,
  type RoleReferenceAsset,
  type SeedControl,
  type Take,
} from "@aircreach/air-reel-domain";
import {
  cheapestPolicy,
  estimateCostSafe,
  healthCheckSafe,
  negotiate,
  type ProviderContract,
} from "@aircreach/air-reel-engine";
import {
  fulfillmentSummary,
  type ProposeFn,
  type ServiceContext,
} from "./shared.js";

export class GenerationModule {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly propose: ProposeFn,
  ) {}

  /**
   * 懒过期扫：requested 超 expiresAtMs → expired 并落盘（超时语义）。
   * 写操作：在项目写锁内读-改-写；读/写失败 err，不假装无履约单。
   */
  async sweepFulfillments(
    id: ProjectId,
  ): Promise<Result<readonly FulfillmentRecord[]>> {
    return this.ctx.store.withProjectLock(id, async () => {
      const records = await this.ctx.store.readFulfillments(id);
      if (!records.ok) return records;
      const now = this.ctx.now();
      const swept = records.value.map((r) => expireRecord(r, now));
      if (swept.some((r, i) => r !== records.value[i])) {
        const written = await this.ctx.store.writeFulfillments(id, swept);
        if (!written.ok) return written;
      }
      return ok(swept);
    });
  }

  async fulfillments(
    id: ProjectId,
    status?: string | null,
  ): Promise<Result<JsonValue>> {
    const state = await this.ctx.bus.state(id);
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


  /** 串行生成队列状态（ADR-031）：队头/位置/退避等待/in-flight 可见。 */
  async generationQueueStatus(id: ProjectId): Promise<Result<JsonValue>> {
    const state = await this.ctx.bus.state(id);
    if (!state.ok) return state;
    const swept = await this.sweepFulfillments(id);
    if (!swept.ok) return swept;
    const now = this.ctx.now();
    const queue = generationQueue(swept.value, now);
    return ok({
      project: id,
      revision: state.value.revision,
      nowMs: now,
      inFlight: queue.find((e) => e.state === "in-flight")?.record.request.id ?? null,
      queue: queue.map((e) => ({
        position: e.position,
        state: e.state,
        waitMs: e.waitMs,
        attempts: e.record.request.queueAttempts,
        nextAttemptAtMs: e.record.request.queueNextAttemptAtMs,
        claimedBy: e.record.request.queueClaimedBy,
        lastFailure: e.record.request.queueLastFailure
          ? JSON.parse(JSON.stringify(e.record.request.queueLastFailure)) as JsonValue
          : null,
        fulfillment: fulfillmentSummary(e.record),
      })),
    });
  }

  /** 领取队头单（一次只发一个，ADR-031）；空队 claimed=null。 */
  async claimNextGeneration(
    id: ProjectId, claimedBy: string, idempotencyKey: string, expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    if (!claimedBy.trim()) return err({ kind: "validation", message: "claimedBy 必须是非空白领取者标识" });
    return this.ctx.idempotent(id, idempotencyKey,
      { tool: "generation_claim_next", claimedBy, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const result = claimNextGeneration(swept.value, claimedBy, this.ctx.now());
        if (!result.ok) return result;
        if (result.value.claimed) {
          const written = await this.ctx.store.writeFulfillments(id, result.value.records);
          if (!written.ok) return written;
        }
        const queue = generationQueue(result.value.records, this.ctx.now());
        return ok({
          claimed: result.value.claimed ? fulfillmentSummary(result.value.claimed) : null,
          queueLength: queue.length,
          revision: expectedRevision,
        });
      });
  }

  /** 回报生成失败（503 transport 退避回队头，超限转 rejected，ADR-031）。 */
  async reportGenerationFailure(
    id: ProjectId, fulfillmentId: string, detail: string,
    statusCode: number | null, reportedBy: string,
    idempotencyKey: string, expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    if (!detail.trim() || !reportedBy.trim()) {
      return err({ kind: "validation", message: "detail/reportedBy 必须是非空白" });
    }
    if (statusCode !== null && !Number.isInteger(statusCode)) {
      return err({ kind: "validation", message: "statusCode 必须是整数或省略" });
    }
    return this.ctx.idempotent(id, idempotencyKey,
      { tool: "generation_report_failure", fulfillmentId, detail, statusCode, reportedBy, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const record = swept.value.find((r) => r.request.id === fulfillmentId);
        if (!record) return err({ kind: "not-found", message: `履约单不存在: ${fulfillmentId}` });
        const failure = classifyFailure(detail, statusCode ?? undefined);
        const result = reportGenerationFailure(record, failure, reportedBy, this.ctx.now());
        if (!result.ok) return result;
        const written = await this.ctx.store.writeFulfillments(
          id, swept.value.map((r) => (r.request.id === fulfillmentId ? result.value.record : r)));
        if (!written.ok) return written;
        return ok({
          fulfillment: fulfillmentSummary(result.value.record),
          action: result.value.action,
          delayMs: result.value.delayMs,
          revision: expectedRevision,
        });
      });
  }

  /**
   * 发生成结构化请求单（ADR-024/025/026）：协商选 Provider（权利/
   * 许可/履约方式硬过滤、健康降级留痕）、双锚关键帧门、验证镜门
   * （非验证镜 visual 在验证镜 QA 动态项全过+挑片前冲突拒绝）、
   * 预算门按计划量预留（visual=takesPerShot 候选、keyframe=双单，
   * 超预算发单前报计划量拒绝）。同镜同阶段同候选位/锚角色同提示词
   * 已有待履约单则返回既有单，不重复花钱。订单结构化携带 cues/
   * quality/首尾锚哈希/预算快照/幂等键/revision。
   */
  async requestGeneration(
    id: ProjectId,
    input: {
      readonly sceneId: string;
      readonly stage: GenerationStage;
      /** visual 候选位（0 起，< takesPerShot）；省略=0。 */
      readonly candidateIndex?: number;
      /** keyframe 双单锚角色（stage=keyframe 必填，visual 禁止）。 */
      readonly anchorRole?: KeyframeAnchorRole;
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
    // 输入校验在幂等哈希前：非整数进规范编码会抛错而非校验错误。
    if (input.ttlMs !== undefined && (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0)) {
      return err({
        kind: "validation",
        message: `ttlMs 必须是正整数毫秒: ${String(input.ttlMs)}`,
      });
    }
    if (input.stage === "keyframe" && input.anchorRole === undefined) {
      return err({
        kind: "validation",
        message: "stage=keyframe 必须带 anchorRole=first-frame|last-frame（每镜首尾双单，ADR-025）",
      });
    }
    if (input.stage === "visual" && input.anchorRole !== undefined) {
      return err({ kind: "validation", message: "stage=visual 不得带 anchorRole（锚角色只属关键帧双单）" });
    }
    const candidateIndex = input.stage === "visual" ? (input.candidateIndex ?? 0) : null;
    if (candidateIndex !== null &&
        (!Number.isInteger(candidateIndex) || candidateIndex < 0)) {
      return err({
        kind: "validation",
        message: `candidateIndex 必须是非负整数候选位: ${String(input.candidateIndex)}`,
      });
    }
    if (input.stage === "keyframe" && input.candidateIndex !== undefined) {
      return err({ kind: "validation", message: "stage=keyframe 不得带 candidateIndex（候选位只属 visual 多候选）" });
    }
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      {
        tool: "generation_request", sceneId: input.sceneId, stage: input.stage,
        candidateIndex, anchorRole: input.anchorRole ?? null,
        providerId: input.providerId ?? null, variant: input.variant ?? null,
        ttlMs: input.ttlMs ?? null,
        rightsRequirement: input.rightsRequirement ?? null,
        licenseRequirement: input.licenseRequirement ?? null,
        fulfillments: input.fulfillments ? [...input.fulfillments] : null,
        expectedRevision,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const state = await this.ctx.bus.state(id);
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
        const shotId = scene.generation.groupId ?? scene.id;
        const plan = projectGenerationPlan(state.value);
        if (!plan.ok) return plan;
        if (candidateIndex !== null && candidateIndex >= plan.value.takesPerShot) {
          return err({
            kind: "validation",
            message:
              `candidateIndex ${candidateIndex} 超 takesPerShot=${plan.value.takesPerShot} ` +
              `（镜头 ${shotId} 计划候选数；改脚本声明 takesPerShot 再发）`,
          });
        }
        const script = projectScriptIrOpinion(state.value);
        if (!script.ok) return script;
        const musicClock = projectMusicClock(state.value);
        if (!musicClock.ok) return musicClock;
        const beatMap = musicClock.value?.beatMap ??
          (script.value?.clock.kind === "music" ? script.value.clock.beatMap ?? null : null);
        const flat = findFlatShot(script.value, shotId);
        const cues = flat ? shotActionCues(flat.shot) : [];
        const quality = flat?.shot.quality ?? null;
        const verificationShotId = plan.value.verificationShotId;
        const isVerification = input.stage === "visual" &&
          verificationShotId !== undefined && shotId === verificationShotId;
        // 验证镜门（ADR-024）：整批关键帧批准后先只发验证镜 visual，
        // 其选中 take QA 动态项全过才放行其余镜。
        if (input.stage === "visual" && verificationShotId !== undefined && !isVerification) {
          const sets = await this.ctx.store.readTakeSets(id);
          if (!sets.ok) return sets;
          const checks = await this.ctx.store.readContinuityChecks(id);
          if (!checks.ok) return checks;
          const verificationSet = sets.value.find((s) => s.shotId === verificationShotId) ?? null;
          if (!verificationPassed(verificationSet, checks.value)) {
            return err({
              kind: "conflict",
              message:
                `awaiting-verification：验证镜 ${verificationShotId} 未通过（须先发其 visual ` +
                `${plan.value.takesPerShot} 候选、continuity_record 带 takeId 判定动态五项、take_select 挑片，` +
                `选中 take QA 总判定 pass 且动态项全 pass），镜头 ${shotId} visual 不放行，不整批陪葬`,
            });
          }
        }
        const characters = projectCharacters(state.value);
        if (!characters.ok) return characters;
        const composed = composeGenerationPrompt(scene, characters.value);
        if (!composed.ok) return composed;
        let anchors: GenerationRequest["anchors"] = null;
        if (input.stage === "visual") {
          const gate = checkKeyframeGate(state.value, scene, composed.value);
          if (!gate.ok) return gate;
          if (gate.value) {
            anchors = { first: gate.value.first.assetHash, last: gate.value.last.assetHash };
          }
        }
        const spec = projectVariant(state.value, input.variant ?? null);
        if (!spec.ok) return spec;
        // 生成组请求时长=组总时长（一镜头多句生成整段，不按首句截断）。
        const groupDuration = generationGroupDurationTicks(scenes.value, scene);
        if (!groupDuration.ok) return groupDuration;
        const requestDurationTicks = groupDuration.value;
        const mediaKind = input.stage === "keyframe"
          ? "image" as const
          : scene.generation.kind === "video" ? "generated-video" as const : "image" as const;
        // Provider 选择：注入注册表时协商+健康降级；未注入且指定 providerId
        // 时按聊天中介挂起（适配层履约），不假装自动。
        const providers = this.ctx.ports.generationProviders ?? [];
        let providerId: string;
        let fulfillment: GenerationRequest["fulfillment"];
        let estimate: CostVector;
        let firstLastFrameCap: boolean | null = null;
        let seedControl: SeedControl = "none";
        let maxReferenceImages: number | null = null;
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
              durationTicks: requestDurationTicks,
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
          firstLastFrameCap = chosen.caps.firstLastFrame;
          seedControl = chosen.caps.seedControl;
          maxReferenceImages = chosen.caps.maxReferenceImages;
          const estimateResult = estimateCostSafe(chosen, {
            sceneId: scene.id, stage: input.stage, mediaKind,
            width: spec.value.canvas.width, height: spec.value.canvas.height,
            durationTicks: requestDurationTicks,
          });
          estimate = estimateResult.cost;
          if (estimateResult.failure) {
            attempts.push({
              providerId: chosen.id, outcome: "estimate-failed", detail: estimateResult.failure,
            });
          }
        }
        const promptHash = generationPromptHash(composed.value);
        // 订单提示词：关键帧双单按锚角色细化（ADR-025/029）：
        // 首锚=开头姿势/动势，尾锚=hold 落点姿态（非摆幅顶点）；
        // visual 降级时尾姿态进提示词（见下）。
        let prompt = composed.value.prompt;
        let negativePrompt = composed.value.negativePrompt;
        if (input.stage === "keyframe") {
          const first = input.anchorRole === "first-frame";
          const pose = first ? flat?.shot.entryPose : flat?.shot.exitPose;
          const cue = first ? cues[0] : cues[cues.length - 1];
          const anchorPose = pose
            ? `${first ? "入姿态（开头姿势）" : "出姿态（hold 落点）"}「${pose.poseId}」：${pose.description}`
            : cue
              ? first
                ? `首 cue「${cue.name}」开头姿势：${cue.description}`
                : `末 cue「${cue.name}」hold 落点姿态：${cue.description}`
              : first
                ? "动作开头姿势"
                : "动作 hold 落点姿态";
          prompt =
            `${prompt}。本单为${first ? "首帧锚（first-frame）" : "尾帧锚（last-frame）"}关键帧：` +
            (first
              ? `取${anchorPose}，带起势动势（裙摆发丝有方向感），不是静态摆拍`
              : `取${anchorPose}，动作收住、裙摆沉降回落，不是摆幅顶点/动作最高点夸张帧`) +
            (flat?.shot.continuity === "match-action" || flat?.shot.continuity === "occlusion-wipe"
              ? "；与相邻镜同 poseId 姿态成对（场景不同、姿态一致）"
              : flat?.shot.continuity === "segment-seam"
                ? "；与生成组上一段同 poseId 锚帧链成对（同场景同构图缝合）"
                : "");
          negativePrompt = [...new Set([
            ...negativePrompt.split("，").filter((t) => t !== ""),
            "静态摆拍", "standing still", "posing",
          ])].join("，");
        }
        // 锚模式（ADR-025）：双锚齐全时按通道 caps 决定插值/降级；
        // 聊天中介能力未声明两锚下发并要求回报 firstLastFrameUsed。
        let anchorMode: AnchorMode = "none";
        let degradationNote: string | null = null;
        if (anchors) {
          if (firstLastFrameCap === false) {
            anchorMode = "first-only-degraded";
            degradationNote =
              `通道 ${providerId} caps.firstLastFrame=false，不支持首尾帧插值：` +
              `降级为首帧锚参考 + 尾姿态提示词，尾锚哈希 ${anchors.last} 仅留痕不假装插值`;
            const exitPose = flat?.shot.exitPose;
            const lastCue = cues[cues.length - 1];
            prompt =
              `${prompt}。尾帧目标姿态（通道不支持尾帧锚，以提示词描述）：` +
              (exitPose ? exitPose.description : lastCue ? `末 cue「${lastCue.name}」hold 落点：${lastCue.description}` : "动作 hold 落点姿态");
          } else {
            anchorMode = "first-last";
            if (firstLastFrameCap === null) {
              degradationNote =
                `聊天中介通道 ${providerId} 首尾帧能力未声明：首尾双锚已下发，` +
                `回报必须声明 firstLastFrameUsed 实际是否使用尾锚`;
            }
          }
        }
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const records = swept.value;
        const existing = records.find(
          (r) => r.status === "requested" && r.request.sceneId === scene.id &&
            r.request.stage === input.stage && r.request.promptHash === promptHash &&
            r.request.providerId === providerId &&
            r.request.candidateIndex === candidateIndex &&
            r.request.anchorRole === (input.anchorRole ?? null),
        );
        if (existing) {
          return ok({
            fulfillment: fulfillmentSummary(existing),
            revision: expectedRevision,
            deduplicated: true,
            attempts,
          });
        }
        // 预算门按计划量预留（ADR-024）：账本实际 + 待履约预估 +
        // 本镜剩余计划量×本单预估（visual=takesPerShot 候选、
        // keyframe=首尾双单），任一维超预算发单前显式拒绝并报
        // 计划量，不静默降候选数。已发同镜同阶段同提示词的
        // requested/fulfilled 单计入已计划量，不重复预留。
        const budget = projectBudget(state.value);
        if (!budget.ok) return budget;
        const plannedCount = input.stage === "visual" ? plan.value.takesPerShot : 2;
        if (budget.value) {
          const ledger = await this.ctx.store.readLedger(id);
          if (!ledger.ok) return ledger;
          let committed = summarizeLedger(ledger.value).totalActual;
          for (const r of records) {
            if (r.status === "requested") committed = addCost(committed, r.request.estimate);
          }
          const issued = records.filter(
            (r) => (r.status === "requested" || r.status === "fulfilled") &&
              r.request.shotId === shotId && r.request.stage === input.stage &&
              r.request.promptHash === promptHash,
          ).length;
          const remaining = Math.max(1, plannedCount - issued);
          const projected = addCost(committed, {
            currencyMinor: estimate.currencyMinor * remaining,
            quotaUnits: estimate.quotaUnits * remaining,
            wallClockMs: estimate.wallClockMs * remaining,
          });
          const verdict = judgeBudget(budget.value, projected);
          if (verdict.overBudget) {
            return err({
              kind: "capability",
              message:
                `超预算拒绝发单：镜头 ${shotId} ${input.stage} 计划量 ${plannedCount}` +
                `（${input.stage === "visual" ? `takesPerShot=${plan.value.takesPerShot} 候选` : "首尾双单"}，` +
                `已发 ${issued}、本次预留 ${remaining} 单）维度 ${verdict.exceededDimensions.join(",")} ` +
                `预计累计 ${JSON.stringify(projected)} > 预算 ${JSON.stringify(budget.value)}；` +
                `请提高预算意见、降低 takesPerShot 声明或减少生成请求，不静默降候选数`,
            });
          }
        }
        let plainRefs = composed.value.referenceAssets;
        if (maxReferenceImages !== null && plainRefs.length > maxReferenceImages) {
          degradationNote = [degradationNote,
            `参考图组 ${plainRefs.length} 张超通道 caps.maxReferenceImages=${maxReferenceImages}：` +
            `按主图优先选子集 ${maxReferenceImages} 张下发，其余降级明示（ADR-030）`,
          ].filter(Boolean).join("；");
          plainRefs = plainRefs.slice(0, maxReferenceImages);
        }
        const referenceAssets: RoleReferenceAsset[] = plainRefs.map(
          (hash) => ({ hash, role: "reference" as const }),
        );
        if (anchors) {
          referenceAssets.push({ hash: anchors.first, role: "first-frame" });
          if (anchorMode === "first-last") {
            referenceAssets.push({ hash: anchors.last, role: "last-frame" });
          }
        }
        const now = this.ctx.now();
        const ticket: GenerationRequest = {
          id: `gen-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`,
          sceneId: scene.id,
          shotId,
          stage: input.stage,
          candidateIndex,
          anchorRole: input.anchorRole ?? null,
          verification: isVerification,
          mediaKind,
          prompt,
          negativePrompt,
          promptHash,
          cues,
          quality,
          beatMap,
          budget: budget.value ? { ...budget.value } : null,
          idempotencyKey,
          durationTicks: requestDurationTicks,
          width: spec.value.canvas.width,
          height: spec.value.canvas.height,
          referenceAssets,
          characterIds: [...scene.generation.characterIds],
          characterFingerprint: composed.value.characterFingerprint,
          anchors,
          anchorMode,
          degradationNote,
          seed: state.value.meta.seed,
          seedControl,
          handleTicks: input.stage === "visual"
            ? {
                before: flat?.shot.rescue?.handleBeforeTicks ?? DEFAULT_HANDLE_TICKS,
                after: flat?.shot.rescue?.handleAfterTicks ?? DEFAULT_HANDLE_TICKS,
              }
            : { before: 0, after: 0 },
          providerId,
          fulfillment,
          estimate,
          baseRevision: expectedRevision,
          createdAtMs: now,
          expiresAtMs: now + (input.ttlMs ?? 86_400_000),
          queueAttempts: 0,
          queueNextAttemptAtMs: 0,
          queueClaimedBy: null,
          queueClaimedAtMs: null,
          queueLastFailure: null,
        };
        const record: FulfillmentRecord = { status: "requested", request: ticket };
        const written = await this.ctx.store.writeFulfillments(id, [...records, record]);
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
   * 交付结构化回报回填（ADR-026）：实际提示词/成本向量/生成参数/
   * firstLastFrameUsed 结构化，note 自由文本；结果冻结为内容
   * 寻址素材 + 出处 + 账本，visual 交付自动记 take（ADR-024，
   * 成本已在交付账本不重复记）。幂等交付（同键同素材）返回原
   * 记录，不重复登记素材、不重复记账、不重复记 take。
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
      /** 生成参数（结构化回报；系统字段不许覆盖）。 */
      readonly params?: Readonly<Record<string, string>>;
      /** 实际使用提示词（润色后用词）；省略=订单提示词未润色。 */
      readonly actualPrompt?: string;
      /** 是否实际使用尾帧锚；聊天中介双锚单必填如实声明。 */
      readonly firstLastFrameUsed?: boolean;
      /** 实际种子（ADR-030）；省略=null 明示通道无 seed。 */
      readonly actualSeed?: string | null;
      /** 自由文本创作说明/自检叙述。 */
      readonly note?: string;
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
      if (input.actualPrompt !== undefined &&
          (typeof input.actualPrompt !== "string" || input.actualPrompt.trim() === "")) {
        return err({ kind: "validation", message: "actualPrompt 必须是非空白实际使用提示词" });
      }
      if (input.firstLastFrameUsed !== undefined &&
          typeof input.firstLastFrameUsed !== "boolean") {
        return err({ kind: "validation", message: "firstLastFrameUsed 必须是布尔" });
      }
      if (input.note !== undefined && typeof input.note !== "string") {
        return err({ kind: "validation", message: "note 必须是字符串" });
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
        "assetHash", "mediaType", "byteLength", "actualPrompt",
        "firstLastFrameUsed", "shotId", "candidateIndex", "anchorRole",
        "verification", "anchorMode",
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
    return this.ctx.idempotent(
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
        actualPrompt: input.actualPrompt ?? null,
        firstLastFrameUsed: input.firstLastFrameUsed ?? null,
        actualSeed: input.actualSeed ?? null,
        note: input.note ?? null,
        expectedRevision,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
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
          // 禁止四字符分组重复正则：数 MB 视频的 base64 会让 V8 正则栈溢出
          // （Maximum call stack size exceeded）；线性字符集检查 + 长度对齐 +
          // 下方规范编码往返比对共同保证严格性。
          if (
            input.bytesBase64 === "" ||
            input.bytesBase64.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(input.bytesBase64)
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
          const assets = await this.ctx.bus.assets(id);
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
        // 首尾锚实际使用回报（ADR-025）：降级/无锚声称用了尾锚是
        // 假装，拒绝；聊天中介双锚单缺回报拒绝；自动通道按
        // anchorMode 推定。幂等重交付沿用原记录判定不重验。
        let firstLastFrameUsed: boolean;
        if (record.status === "fulfilled") {
          firstLastFrameUsed = record.delivery.firstLastFrameUsed;
        } else if (input.firstLastFrameUsed !== undefined) {
          if (input.firstLastFrameUsed && record.request.anchorMode !== "first-last") {
            return err({
              kind: "validation",
              message:
                `firstLastFrameUsed=true 与订单 anchorMode=${record.request.anchorMode} 矛盾：` +
                `降级/无锚订单未下发尾锚参考，不许声称使用尾帧锚`,
            });
          }
          firstLastFrameUsed = input.firstLastFrameUsed;
        } else if (record.request.anchorMode === "first-last" &&
            record.request.fulfillment !== "automatic-api") {
          return err({
            kind: "validation",
            message:
              `履约单 ${record.request.id} 为首尾双锚订单（anchorMode=first-last），` +
              `回报必须声明 firstLastFrameUsed 实际是否使用尾锚（ADR-025）`,
          });
        } else {
          firstLastFrameUsed = record.request.anchorMode === "first-last";
        }
        const actualPrompt = input.actualPrompt ?? record.request.prompt;
        const delivery: GenerationDelivery = {
          assetHash,
          mediaType,
          byteLength,
          actualPrompt,
          firstLastFrameUsed,
          actualSeed: input.actualSeed ?? null,
          ...(input.note !== undefined ? { note: input.note } : {}),
          provenance: {
            source: record.request.providerId,
            license: input.license,
            rights: input.rights,
            generator: record.request.providerId,
            prompt: actualPrompt,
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
              shotId: record.request.shotId,
              candidateIndex: String(record.request.candidateIndex),
              anchorRole: String(record.request.anchorRole),
              verification: String(record.request.verification),
              anchorMode: record.request.anchorMode,
              firstLastFrameUsed: String(firstLastFrameUsed),
              seedControl: record.request.seedControl,
              actualSeed: String(input.actualSeed ?? null),
            },
            cost,
          },
          deliveredBy: input.deliveredBy,
          deliveredAtMs: this.ctx.now(),
          idempotencyKey,
        };
        const transitioned = fulfillRecord(record, delivery);
        if (!transitioned.ok) return transitioned;
        const alreadyFulfilled = record.status === "fulfilled";
        if (!alreadyFulfilled) {
          // 预算门（实际成本）：账本实际 + 其他待履约预估 + 本单实际
          // 超预算显式拒绝且零副作用（不登记素材/不记账/不转移状态）；
          // 幂等重交付（alreadyFulfilled）不重复判定。
          const state = await this.ctx.bus.state(id);
          if (!state.ok) return state;
          const budget = projectBudget(state.value);
          if (!budget.ok) return budget;
          if (budget.value) {
            const ledger = await this.ctx.store.readLedger(id);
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
            const put = await this.ctx.store.putBlob(bytes);
            if (!put.ok) return put;
          }
          const registered = await this.ctx.bus.registerAsset(id, {
            hash: assetHash, mediaType, byteLength, provenance: delivery.provenance,
          });
          if (!registered.ok) return registered;
          const ledger = await this.ctx.store.readLedger(id);
          if (!ledger.ok) return ledger;
          const ledgerId = `ledger-${record.request.id}`;
          if (!ledger.value.some((e) => e.id === ledgerId)) {
            const appended = await this.ctx.store.appendLedger(id, {
              id: ledgerId,
              actionKind: `generation-${record.request.stage}`,
              providerId: record.request.providerId,
              sceneId: record.request.sceneId,
              estimate: record.request.estimate,
              actual: cost,
              estimateSource: "provider-estimate",
              outcome: "succeeded",
              recordedAtMs: this.ctx.now(),
              detail: `fulfillment ${record.request.id} ${record.request.mediaKind} quota=${cost.quotaUnits}`,
            });
            if (!appended.ok) return appended;
          }
          const written = await this.ctx.store.writeFulfillments(
            id,
            records.map((r) => (r.request.id === fulfillmentId ? transitioned.value : r)),
          );
          if (!written.ok) return written;
        }
        // visual 交付自动记 take（ADR-024）：候选聚合不再靠人工
        // take_record 补记；takeId 由履约单派生幂等，成本已在
        // 交付账本（generation-visual）不重复记账。幂等重交付
        // 同样确保 take 存在（崩溃恢复）。
        let takeSummary: JsonValue = null;
        if (record.request.stage === "visual" && transitioned.value.status === "fulfilled") {
          const sets = await this.ctx.store.readTakeSets(id);
          if (!sets.ok) return sets;
          const set = sets.value.find((s) => s.shotId === record.request.shotId) ??
            emptyTakeSet(record.request.shotId);
          const take: Take = {
            id: `take-${record.request.id}`,
            shotId: record.request.shotId,
            requestId: record.request.id,
            assetHash: transitioned.value.delivery.assetHash,
            mediaKind: record.request.mediaKind === "generated-video" ? "video" : "image",
            cost,
            deliveredBy: input.deliveredBy,
            deliveredAtMs: transitioned.value.delivery.deliveredAtMs,
          };
          const recorded = recordTake(set, take);
          if (!recorded.ok) return recorded;
          if (recorded.value !== set) {
            const writtenSets = await this.ctx.store.writeTakeSets(id, [
              ...sets.value.filter((s) => s.shotId !== record.request.shotId),
              recorded.value,
            ]);
            if (!writtenSets.ok) return writtenSets;
          }
          takeSummary = {
            shotId: record.request.shotId,
            takeId: take.id,
            candidateIndex: record.request.candidateIndex,
            selectedTakeId: recorded.value.selectedTakeId,
            takeCount: recorded.value.takes.length,
          };
        }
        return ok({
          fulfillment: fulfillmentSummary(transitioned.value),
          take: takeSummary,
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
      (record) => rejectRecord(record, reason, classifyFailure(reason), rejectedBy, this.ctx.now()));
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
      (record) => cancelRecord(record, reason, cancelledBy, this.ctx.now()));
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
    return this.ctx.idempotent(
      id,
      idempotencyKey,
      { tool, fulfillmentId, reason: requestFields.reason, by: requestFields.by, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const swept = await this.sweepFulfillments(id);
        if (!swept.ok) return swept;
        const records = swept.value;
        const record = records.find((r) => r.request.id === fulfillmentId);
        if (!record) return err({ kind: "not-found", message: `履约单不存在: ${fulfillmentId}` });
        const next = transition(record);
        if (!next.ok) return next;
        const written = await this.ctx.store.writeFulfillments(
          id,
          records.map((r) => (r.request.id === fulfillmentId ? next.value : r)),
        );
        if (!written.ok) return written;
        return ok({ fulfillment: fulfillmentSummary(next.value), revision: expectedRevision });
      },
    );
  }

  /**
   * 关键帧双锚成对提案（ADR-025）：已交付首/尾双单 → 提案
   * （keyframes 意见 {first,last} + 场景 keyframeAsset/
   * lastKeyframeAsset）。两单须同镜、同提示词哈希、anchorRole
   * 一首一尾；审批（绑定哈希+审批人+时间）与应用走既有
   * approve/apply；拒绝后改提示词重提新双单（旧单保留审计）。
   * match-action 相邻镜尾/首同 poseId 不同场景，审批时并排
   * 核对姿态一致（提案 reason 标注双锚素材哈希）。
   */
  async keyframePropose(
    id: ProjectId,
    firstFulfillmentId: string,
    lastFulfillmentId: string,
    author: string,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    // 读履约/状态生成提案与 propose 落盘同一临界区（内层重入锁）。
    return this.ctx.store.withProjectLock(id, async () => {
      const swept = await this.sweepFulfillments(id);
      if (!swept.ok) return swept;
      const records = swept.value;
      const first = records.find((r) => r.request.id === firstFulfillmentId);
      if (!first) return err({ kind: "not-found", message: `履约单不存在: ${firstFulfillmentId}` });
      const last = records.find((r) => r.request.id === lastFulfillmentId);
      if (!last) return err({ kind: "not-found", message: `履约单不存在: ${lastFulfillmentId}` });
      for (const [record, role] of [[first, "first-frame"], [last, "last-frame"]] as const) {
        if (record.status !== "fulfilled" || record.request.stage !== "keyframe" ||
            record.request.anchorRole !== role) {
          return err({
            kind: "conflict",
            message:
              `履约单 ${record.request.id} 状态 ${record.status}/${record.request.stage}/` +
              `${String(record.request.anchorRole)}，关键帧成对提案须首单 anchorRole=first-frame、` +
              `尾单 anchorRole=last-frame 且均已交付（ADR-025）`,
          });
        }
      }
      if (first.status !== "fulfilled" || last.status !== "fulfilled") {
        return err({ kind: "conflict", message: "关键帧双单未均已交付" });
      }
      if (first.request.shotId !== last.request.shotId ||
          first.request.sceneId !== last.request.sceneId) {
        return err({
          kind: "validation",
          message:
            `关键帧双单不同镜：首单 ${first.request.shotId}/${first.request.sceneId} ≠ ` +
            `尾单 ${last.request.shotId}/${last.request.sceneId}，成对审批须同镜双锚`,
        });
      }
      if (first.request.promptHash !== last.request.promptHash) {
        return err({
          kind: "conflict",
          message: "关键帧双单提示词哈希不一致（提示词/角色已变化）：同口径重发双单再成对提案",
        });
      }
      const state = await this.ctx.bus.state(id);
      if (!state.ok) return state;
      const scenes = projectScenes(state.value);
      if (!scenes.ok) return scenes;
      const existing = projectKeyframes(state.value);
      if (!existing.ok) return existing;
      const keyframes: Record<string, JsonValue> = {};
      for (const [sceneId, kf] of existing.value) {
        keyframes[sceneId] = {
          first: { ...kf.first },
          last: { ...kf.last },
        };
      }
      keyframes[first.request.sceneId] = {
        first: {
          assetHash: first.delivery.assetHash,
          requestId: first.request.id,
          promptHash: first.request.promptHash,
        },
        last: {
          assetHash: last.delivery.assetHash,
          requestId: last.request.id,
          promptHash: last.request.promptHash,
        },
      };
      const nextScenes = scenes.value.map((s) =>
        s.id === first.request.sceneId
          ? {
              ...s,
              keyframeAsset: first.delivery.assetHash,
              lastKeyframeAsset: last.delivery.assetHash,
            }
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
          reason:
            `关键帧双锚成对审批：镜头 ${first.request.shotId} 首锚 ${first.delivery.assetHash} ` +
            `尾锚 ${last.delivery.assetHash}（并排核对姿态/动势）`,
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
}
