// Provider 契约（A 级）：caps、能力需求、成本向量、确定性等级、履约方式、权利状态。
// 【炫技标注】defineProvider 泛型门面消灭契约漂移；运行时注册表是真相（docs/03）。
// 权利状态进 caps 而非文档注释：协商机制据此硬过滤，商用导出不可能静默
// 用上权利未明示的通道（消灭"靠人记得换通道"这类流程错误）。
import type { CapabilityKind, CoreError, JsonValue } from "@aircreach/air-reel-core";
import type { CostVector } from "@aircreach/air-reel-domain";

export type Determinism = "deterministic" | "seeded" | "generative";
export type Fulfillment = "automatic-api" | "chat-mediated" | "manual-upload";
export type MediaKind = "code-scene" | "generated-video" | "image" | "narration" | "music";

/**
 * 产出物权利状态（Provider 必须显式声明，不许缺省）：
 * - commercial-confirmed：官方明示可商用；
 * - commercial-unconfirmed：商用权利未获明示（如非官方端点），个人可用；
 * - noncommercial-only：明示仅限非商用。
 */
export type RightsStatus =
  | "commercial-confirmed"
  | "commercial-unconfirmed"
  | "noncommercial-only";

/** 请求侧权利要求：any 不过滤；commercial-confirmed 只放行明示可商用通道。 */
export type RightsRequirement = "any" | "commercial-confirmed";

export interface ProviderCaps {
  readonly mediaKinds: readonly MediaKind[];
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly rights: RightsStatus;
}

export interface ProviderContract {
  readonly id: string;
  readonly caps: ProviderCaps;
  readonly capabilities: readonly CapabilityKind[];
  readonly determinism: Determinism;
  readonly fulfillment: Fulfillment;
  /** 单次调用成本估计（多维向量，策略负责折算）。 */
  readonly estimateCost: (request: JsonValue) => CostVector;
  /** 健康检查：协商前探活，失败者被过滤并记录，不静默使用。 */
  readonly healthCheck: () => Promise<HealthStatus>;
  /** 错误分类映射：Provider 私有错误 → 平台 CoreError，不泄漏私有形状。 */
  readonly mapError: (error: unknown) => CoreError;
}

export type HealthStatus =
  | { readonly kind: "healthy" }
  | { readonly kind: "degraded"; readonly detail: string }
  | { readonly kind: "down"; readonly detail: string };

/** 默认错误映射：未知错误归 provider 类，消息保留。 */
export const defaultMapError = (error: unknown): CoreError => ({
  kind: "provider",
  message: error instanceof Error ? error.message : String(error),
});

/** 泛型门面：静态已知 Provider 的类型安全注册。 */
export function defineProvider<C extends ProviderContract>(contract: C): C {
  return contract;
}

export interface RenderRequest {
  readonly mediaKind: MediaKind;
  readonly width: number;
  readonly height: number;
  /** 权利要求必填：调用方必须显式声明用途，不许默认放行（docs/03 禁默认掩盖决策）。 */
  readonly rightsRequirement: RightsRequirement;
}
