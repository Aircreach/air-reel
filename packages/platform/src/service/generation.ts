// service/generation：生成履约面——sweepFulfillments/fulfillments/
// requestGeneration/deliverFulfillment/rejectFulfillment/cancelFulfillment/
// transitionFulfillment/keyframePropose（ADR-015）。请求单挂起、交付回填
// 冻结素材+出处+账本、关键帧门与预算门；关键帧提案经构造注入的
// propose 走 proposals（审批/应用同一通道）。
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
  checkKeyframeGate,
  composeGenerationPrompt,
  expireRecord,
  fulfillRecord,
  generationGroupDurationTicks,
  generationPromptHash,
  isAssetRights,
  judgeBudget,
  projectBudget,
  projectCharacters,
  projectKeyframes,
  projectScenes,
  projectVariant,
  rejectRecord,
  sceneToOpinionJson,
  summarizeLedger,
  type AssetRights,
  type CostVector,
  type FulfillmentRecord,
  type GenerationDelivery,
  type GenerationRequest,
  type GenerationStage,
  type Layer,
  type Proposal,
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
    return this.ctx.idempotent(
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
          const ledger = await this.ctx.store.readLedger(id);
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
        const now = this.ctx.now();
        const ticket: GenerationRequest = {
          id: `gen-${hashJson({ project: id, key: idempotencyKey }).slice(0, 16)}`,
          sceneId: scene.id,
          stage: input.stage,
          mediaKind,
          prompt: composed.value.prompt,
          negativePrompt: composed.value.negativePrompt,
          promptHash,
          durationTicks: requestDurationTicks,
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
      (record) => rejectRecord(record, reason, rejectedBy, this.ctx.now()));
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
    return this.ctx.store.withProjectLock(id, async () => {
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
      const state = await this.ctx.bus.state(id);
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
}
