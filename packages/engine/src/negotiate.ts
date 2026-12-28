// negotiate：caps 协商与可行性过滤（机制）；评分是可注入策略（docs/02）。
// 禁止硬编码某个 Provider、把策略写死。
import type { CostVector } from "@aircreach/air-reel-domain";
import {
  estimateCostSafe,
  healthCheckSafe,
  mapErrorSafe,
  type CostEstimateRequest,
  type ProviderContract,
  type ProviderExecutionOutputFor,
  type ProviderExecutionRequest,
  type RenderRequest,
} from "./contract.js";

export interface NegotiationPolicy {
  readonly name: string;
  /** 把多维成本折算成可比分数，越小越好。平台不预设汇率。 */
  readonly score: (cost: CostVector, provider: ProviderContract) => number;
}
export const cheapestPolicy: NegotiationPolicy = {
  name: "cheapest",
  score: (cost) => cost.currencyMinor * 1000 + cost.quotaUnits * 100 + cost.wallClockMs,
};
/** 质量优先：确定性等级与履约方式优先，成本次之。 */
export const qualityPolicy: NegotiationPolicy = {
  name: "quality",
  score: (cost, provider) =>
    (provider.determinism === "deterministic" ? 0 : provider.determinism === "seeded" ? 100000 : 200000) +
    (provider.fulfillment === "automatic-api" ? 0 : 50000) +
    cost.currencyMinor,
};

export interface NegotiationResult {
  readonly chosen: ProviderContract | null;
  readonly feasible: readonly ProviderContract[];
  readonly rejected: readonly { readonly provider: ProviderContract; readonly reason: string }[];
}

export function negotiate(
  request: RenderRequest,
  providers: readonly ProviderContract[],
  policy: NegotiationPolicy,
): NegotiationResult {
  const feasible: ProviderContract[] = [];
  const rejected: { provider: ProviderContract; reason: string }[] = [];
  for (const provider of providers) {
    if (!provider.caps.mediaKinds.includes(request.mediaKind)) {
      rejected.push({ provider, reason: `不支持 ${request.mediaKind}` });
    } else if (request.width > provider.caps.maxWidth || request.height > provider.caps.maxHeight) {
      rejected.push({ provider, reason: "超出最大画布" });
    } else if (
      request.rightsRequirement === "commercial-confirmed" &&
      provider.caps.rights !== "commercial-confirmed"
    ) {
      // 权利硬过滤（机制层，不靠策略评分）：商用导出绝不落到未明示通道。
      rejected.push({
        provider,
        reason: `权利状态 ${provider.caps.rights} 不满足 commercial-confirmed 要求`,
      });
    } else if (
      request.fulfillments !== undefined &&
      !request.fulfillments.includes(provider.fulfillment)
    ) {
      rejected.push({
        provider,
        reason: `履约方式 ${provider.fulfillment} 不在允许集 ${request.fulfillments.join("/")}`,
      });
    } else if (
      request.licenseRequirement === "permissive-only" &&
      provider.caps.license.class !== "permissive"
    ) {
      // 许可硬过滤（ADR-012）：受限许可通道（如 Remotion）可被一键排除。
      rejected.push({
        provider,
        reason: `许可类别 ${provider.caps.license.class} 不满足 permissive-only 要求（${provider.caps.license.note}）`,
      });
    } else {
      feasible.push(provider);
    }
  }
  // estimateCost 传真实请求摘要（画布/时长/文本），不再空对象；
  // 估价抛错/非法向量者移入 rejected 留痕，不击穿协商、不静默当零价。
  const summary: CostEstimateRequest = {
    mediaKind: request.mediaKind,
    width: request.width,
    height: request.height,
    ...(request.durationTicks !== undefined ? { durationTicks: request.durationTicks } : {}),
    ...(request.text !== undefined ? { text: request.text } : {}),
  };
  const scored: { provider: ProviderContract; score: number }[] = [];
  for (const provider of feasible) {
    const estimate = estimateCostSafe(provider, summary);
    if (estimate.failure) {
      rejected.push({ provider, reason: estimate.failure });
      continue;
    }
    let score: number;
    try {
      score = policy.score(estimate.cost, provider);
    } catch (e) {
      rejected.push({
        provider,
        reason: `协商策略 ${policy.name} 评分抛错: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }
    if (!Number.isFinite(score)) {
      rejected.push({ provider, reason: `协商策略 ${policy.name} 评分非有限数: ${score}` });
      continue;
    }
    scored.push({ provider, score });
  }
  const sorted = scored.sort((a, b) => a.score - b.score).map((s) => s.provider);
  return { chosen: sorted[0] ?? null, feasible: sorted, rejected };
}

export interface FallbackAttempt {
  readonly providerId: string;
  readonly outcome: "success" | "failed" | "unhealthy" | "skipped";
  readonly detail: string;
}
export interface FallbackResult<T> {
  readonly value: T;
  readonly providerId: string;
  readonly attempts: readonly FallbackAttempt[];
}

/**
 * 降级执行（ADR-016）：按协商排序依次调 provider.execute(executionRequest)，
 * 健康检查不过或执行失败自动切备选并记录。不再传 run 回调——执行口
 * 只有一个，调用约定不再由每个调用方自带一份。
 * 【炫技标注】泛型 R 把产出类型收窄到与请求同 kind 的变体
 * （ProviderExecutionOutputFor），消灭调用方再判 kind/判空；运行时
 * 仍验产出 kind，动态 Provider 产出异 kind 按失败留痕降级。
 * 挂起履约（chat-mediated/manual-upload）不进同步执行：协商可行集
 * 里的挂起 Provider 以 skipped 留痕跳过，不假装自动（ADR-015/016）。
 * 不静默换 Provider——attempts 完整留痕，调用方必须落日志/报告。
 */
export async function executeWithFallback<R extends ProviderExecutionRequest>(
  renderRequest: RenderRequest,
  executionRequest: R,
  providers: readonly ProviderContract[],
  policy: NegotiationPolicy,
): Promise<
  | {
      readonly ok: true;
      readonly result: FallbackResult<ProviderExecutionOutputFor<R["kind"]>>;
    }
  | { readonly ok: false; readonly attempts: readonly FallbackAttempt[] }
> {
  const { feasible } = negotiate(renderRequest, providers, policy);
  const attempts: FallbackAttempt[] = [];
  // 健康排序惩罚：degraded 不优先于 healthy（同级保持协商序）；
  // healthCheck 抛错归 down 留痕。先全量探活再执行，排序才成立。
  // 挂起 Provider 不探活不执行（无同步执行口），只留 skipped 痕。
  const probed: {
    provider: ProviderContract;
    health: Awaited<ReturnType<typeof healthCheckSafe>>;
    order: number;
  }[] = [];
  for (const [order, provider] of feasible.entries()) {
    if (provider.fulfillment !== "automatic-api") continue;
    probed.push({ provider, health: await healthCheckSafe(provider), order });
  }
  const healthRank = (kind: string): number => (kind === "healthy" ? 0 : kind === "degraded" ? 1 : 2);
  probed.sort(
    (a, b) => healthRank(a.health.kind) - healthRank(b.health.kind) || a.order - b.order,
  );
  // down 与挂起者先全量留痕（哪怕健康者一次成功，被跳过通道也可审计），
  // 按协商序合并呈现。
  const preTraced: { order: number; attempt: FallbackAttempt }[] = [];
  for (const { provider, health, order } of probed) {
    if (health.kind === "down") {
      preTraced.push({
        order,
        attempt: { providerId: provider.id, outcome: "unhealthy", detail: health.detail },
      });
    }
  }
  for (const [order, provider] of feasible.entries()) {
    if (provider.fulfillment !== "automatic-api") {
      preTraced.push({
        order,
        attempt: {
          providerId: provider.id,
          outcome: "skipped",
          detail: `履约方式 ${provider.fulfillment} 无 execute 执行口（挂起交付），不进同步执行`,
        },
      });
    }
  }
  attempts.push(...preTraced.sort((a, b) => a.order - b.order).map((t) => t.attempt));
  for (const { provider, health } of probed) {
    if (health.kind === "down") continue;
    // probed 只含 automatic-api，execute 必填（契约判别联合保证）。
    if (provider.fulfillment !== "automatic-api") continue;
    let outcome: Awaited<ReturnType<typeof provider.execute>>;
    try {
      outcome = await provider.execute(executionRequest);
    } catch (e) {
      // Provider 抛错不许击穿降级机制：归为失败尝试并留痕。
      attempts.push({
        providerId: provider.id,
        outcome: "failed",
        detail: mapErrorSafe(provider, e).message,
      });
      continue;
    }
    if (typeof outcome !== "object" || outcome === null || typeof outcome.ok !== "boolean") {
      attempts.push({
        providerId: provider.id,
        outcome: "failed",
        detail: `${provider.id} execute 返回非法形状（非 Result）`,
      });
      continue;
    }
    if (!outcome.ok) {
      // execute 返回的已是 CoreError（Provider 内映射过），消息直用；
      // 形状非法时回退 mapErrorSafe 留痕。
      const message =
        typeof outcome.error?.message === "string" && outcome.error.message !== ""
          ? outcome.error.message
          : mapErrorSafe(provider, outcome.error).message;
      attempts.push({ providerId: provider.id, outcome: "failed", detail: message });
      continue;
    }
    if (outcome.value?.kind !== executionRequest.kind) {
      attempts.push({
        providerId: provider.id,
        outcome: "failed",
        detail:
          `${provider.id} execute 产出 kind ${String(outcome.value?.kind)} ` +
          `与请求 kind ${executionRequest.kind} 不匹配（契约违规）`,
      });
      continue;
    }
    attempts.push({
      providerId: provider.id,
      outcome: "success",
      detail: health.kind === "degraded" ? `degraded: ${health.detail}` : health.kind,
    });
    return {
      ok: true,
      result: {
        value: outcome.value as ProviderExecutionOutputFor<R["kind"]>,
        providerId: provider.id,
        attempts,
      },
    };
  }
  return { ok: false, attempts };
}
