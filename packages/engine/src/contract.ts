// Provider 契约（A 级）：caps、能力需求、成本向量、确定性等级、履约方式、权利状态。
// 【炫技标注】defineProvider 泛型门面消灭契约漂移；运行时注册表是真相（docs/03）。
// 权利状态进 caps 而非文档注释：协商机制据此硬过滤，商用导出不可能静默
// 用上权利未明示的通道（消灭"靠人记得换通道"这类流程错误）。
import type { CapabilityKind, CoreError } from "@aircreach/air-reel-core";
import type { AssetRights, CostVector, GenerationRequest } from "@aircreach/air-reel-domain";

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

/**
 * 工具许可类别（ADR-012）：与产出物权利 rights 分维声明。
 * Remotion 工具许可受限但产出权利不受限；edge-tts 工具免费但产出
 * 商用权利未明示——混在一个字段会互相误杀。
 */
export type LicenseClass =
  | "permissive"
  | "source-available-restricted"
  | "copyleft"
  | "proprietary";
export interface LicenseTerms {
  readonly class: LicenseClass;
  /** 人读说明：免费范围/付费门槛，呈现给审批者，不参与机制判定。 */
  readonly note: string;
}
/** 请求侧许可要求：permissive-only 硬过滤受限许可通道。 */
export type LicenseRequirement = "any" | "permissive-only";

export interface ProviderCaps {
  readonly mediaKinds: readonly MediaKind[];
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly rights: RightsStatus;
  readonly license: LicenseTerms;
}

/**
 * 代码镜头输入（计划 AST 的一个节点形状）：全部代码镜头解释器共用，
 * 布局数值由 engine/layout 派生，解释器只负责把同一 composition
 * 采样成帧（预览即导出、双通道可比）。
 */
export interface CodeSceneInput {
  readonly sceneId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly fpsNum: number;
  readonly fpsDen: number;
  readonly layout: import("./layout.js").SceneLayout;
}

/**
 * 自动 API 生成的交付输入：字节 + 媒体类型 + 实际成本 + 许可声明。
 * 聊天中介/人工上传 Provider 不实现 generate——履约经请求单挂起交付，
 * 不假装自动（ADR-015）。出处其余字段由平台凭请求单组装。
 */
export interface GenerationOutput {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly license: string;
  /** 产出权利状态必填：交付登记如实标注，不由平台猜测。 */
  readonly rights: AssetRights;
  readonly cost: CostVector;
  readonly params?: Readonly<Record<string, string>>;
}

/**
 * 成本估计的真实请求摘要（不再传空对象）：协商/账本调用方把已知维度
 * 全给，Provider 按自己关心的维度估。字段全可选但摘要本身必填——
 * 估价口径可审计，不靠缺省值猜请求形状。
 */
export interface CostEstimateRequest {
  readonly mediaKind: MediaKind;
  readonly width?: number;
  readonly height?: number;
  readonly durationTicks?: number;
  /** 配音类：待合成文本（按字数估配额/墙钟）。 */
  readonly text?: string;
  readonly sceneId?: string;
  readonly stage?: string;
}

export interface ProviderContract {
  readonly id: string;
  /**
   * Provider 实现版本指纹（必填）：进动作缓存键，升级实现即失效旧
   * 缓存，不靠人记得清缓存。格式自由（如 "hyperframes-0.10.79"），
   * 变更产出语义必须 bump。
   */
  readonly version: string;
  readonly caps: ProviderCaps;
  readonly capabilities: readonly CapabilityKind[];
  readonly determinism: Determinism;
  readonly fulfillment: Fulfillment;
  /** 单次调用成本估计（多维向量，策略负责折算）。入参为真实请求摘要。 */
  readonly estimateCost: (request: CostEstimateRequest) => CostVector;
  /** 健康检查：协商前探活，失败者被过滤并记录，不静默使用。 */
  readonly healthCheck: () => Promise<HealthStatus>;
  /** 错误分类映射：Provider 私有错误 → 平台 CoreError，不泄漏私有形状。 */
  readonly mapError: (error: unknown) => CoreError;
  /** 仅 automatic-api 生成 Provider 实现；其余履约方式缺省即挂起交付。 */
  readonly generate?: (
    request: GenerationRequest,
  ) => Promise<
    | { readonly ok: true; readonly value: GenerationOutput }
    | { readonly ok: false; readonly error: unknown }
  >;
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

/**
 * Provider 回调抛错不许击穿平台（协商/账本/降级）：统一安全包装，
 * 抛错或返回非法成本向量时降级为零估计 + 留痕说明，调用方落日志。
 */
export function estimateCostSafe(
  provider: ProviderContract,
  request: CostEstimateRequest,
): { readonly cost: CostVector; readonly failure?: string } {
  try {
    const cost = provider.estimateCost(request);
    const dims = [cost.currencyMinor, cost.quotaUnits, cost.wallClockMs];
    if (!dims.every((v) => Number.isFinite(v) && v >= 0)) {
      return {
        cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
        failure: `estimateCost 返回非法成本向量 ${JSON.stringify(cost)}`,
      };
    }
    return { cost };
  } catch (e) {
    return {
      cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
      failure: `estimateCost 抛错: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** mapError 本身抛错时回退默认映射并标注，不击穿降级留痕。 */
export function mapErrorSafe(provider: ProviderContract, error: unknown): CoreError {
  try {
    const mapped = provider.mapError(error);
    if (typeof mapped?.message === "string" && mapped.message !== "") return mapped;
    return {
      kind: "provider",
      message: `${provider.id} mapError 返回非法结果，原始错误: ${defaultMapError(error).message}`,
    };
  } catch (e) {
    return {
      kind: "provider",
      message:
        `${provider.id} mapError 抛错（${e instanceof Error ? e.message : String(e)}），` +
        `原始错误: ${defaultMapError(error).message}`,
    };
  }
}

/** healthCheck 抛错/返回非法形状归 down 并留痕，不击穿协商。 */
export async function healthCheckSafe(provider: ProviderContract): Promise<HealthStatus> {
  try {
    const health = await provider.healthCheck();
    if (health.kind === "healthy") return health;
    if (
      (health.kind === "degraded" || health.kind === "down") &&
      typeof health.detail === "string"
    ) {
      return health;
    }
    return { kind: "down", detail: `${provider.id} healthCheck 返回非法形状` };
  } catch (e) {
    return {
      kind: "down",
      detail: `${provider.id} healthCheck 抛错: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** 泛型门面：静态已知 Provider 的类型安全注册。 */
export function defineProvider<C extends ProviderContract>(contract: C): C {
  return contract;
}

export interface RenderRequest {
  readonly mediaKind: MediaKind;
  readonly width: number;
  readonly height: number;
  /** 预计时长 tick（已知时给）：进 estimateCost 摘要，估价不靠缺省。 */
  readonly durationTicks?: number;
  /** 配音类待合成文本（已知时给）：同上。 */
  readonly text?: string;
  /** 权利要求必填：调用方必须显式声明用途，不许默认放行（docs/03 禁默认掩盖决策）。 */
  readonly rightsRequirement: RightsRequirement;
  /** 许可要求必填：同上，下游组织可一键排除受限许可通道。 */
  readonly licenseRequirement: LicenseRequirement;
  /** 履约方式过滤（可选）：如只要 automatic-api 同步生成，或只要聊天中介。 */
  readonly fulfillments?: readonly Fulfillment[];
}
