// Provider 契约（A 级）：caps、能力需求、成本向量、确定性等级、履约方式、权利状态。
// 唯一执行口 execute(判别联合请求)（ADR-016）：能力差异只由
// caps.mediaKinds + 联合变体表达，调用方不再为每种 Provider 记一套
// 调用约定。契约按履约方式判别：automatic-api 必须有 execute，
// chat-mediated/manual-upload 禁止有 execute——挂起交付不假装自动，
// 非法状态不可表示（铁律 5），运行时注册表校验同一规则（registry）。
// 权利状态进 caps 而非文档注释：协商机制据此硬过滤，商用导出不可能静默
// 用上权利未明示的通道（消灭"靠人记得换通道"这类流程错误）。
import type { CapabilityKind, CoreError, Result } from "@aircreach/air-reel-core";
import {
  remapSetptsExpression,
  type AssetRights,
  type SeedControl,
  CostVector,
  GenerationRequest,
  Provenance,
} from "@aircreach/air-reel-domain";

export type Determinism = "deterministic" | "seeded" | "generative";
export type Fulfillment = "automatic-api" | "chat-mediated" | "manual-upload";
export type MediaKind =
  | "code-scene"
  | "visual-scene"
  | "generated-video"
  | "image"
  | "narration"
  | "music";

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
  /**
   * 首尾帧生成能力（ADR-025，必填显式声明不许缺省）：true=通道
   * 接受首+尾双锚插值；false=只接受首帧参考，visual 订单降级
   * 首帧+尾姿态提示词并明示。非生成通道声明 false。
   */
  readonly firstLastFrame: boolean;
  /** 参考图上限（ADR-030）：订单按此选参考图组子集（主图优先），
   * 超限降级明示；0=不支持参考图。 */
  readonly maxReferenceImages: number;
  /** seed 控制（ADR-030）：none/declared/enforced，不承诺跨通道。 */
  readonly seedControl: SeedControl;
  /** 补帧能力（ADR-030 救场）：ffmpeg minterpolate 通道 true。 */
  readonly frameInterpolation: boolean;
  /** 并发上限（ADR-032）：队列按此领取，聊天中介声明 1。 */
  readonly maxConcurrency: number;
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
 * 视觉镜头输入：成品素材（图片/视频）铺满画布 + 字幕烧录。
 * 字幕布局数值由 engine/layout 派生，与代码镜头同一份（双通道可比）。
 */
export interface VisualSceneInput {
  readonly assetPath: string;
  readonly visualKind: "image" | "video";
  readonly subtitle: string;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly fpsNum: number;
  readonly fpsDen: number;
  readonly workDir: string;
  readonly sceneId: string;
  readonly subtitleFontPx: number;
  readonly subtitleBottomPx: number;
  /** 源片段裁切起点 tick（导入长视频选段）；省略=从头循环补足。 */
  readonly trimStartTicks?: number;
  /** 救场时间重映射（ADR-030）：setpts 分段线性+可选补帧。 */
  readonly timeRemap?: import("@aircreach/air-reel-domain").TimeRemap;
  /** 重构图裁切焦点千分比（500=居中）；省略居中。 */
  readonly focusXPermille?: number;
  readonly focusYPermille?: number;
  readonly signal?: AbortSignal;
}

/** 配音词级边界（tick 偏移形状，与 domain NarrationWord 同形）。 */
export interface NarrationWordBoundary {
  readonly text: string;
  readonly offsetTicks: number;
  readonly durationTicks: number;
}

/**
 * 唯一执行口的请求判别联合（ADR-016）。Provider 只处理 caps.mediaKinds
 * 声明过的变体；收到未声明变体必须返回 err（协商已按 caps 过滤，
 * 直调错变体是调用方错误，不静默产出别的形状）。
 */
export type ProviderExecutionRequest =
  | {
      readonly kind: "code-scene";
      readonly input: CodeSceneInput;
      readonly workDir: string;
      readonly signal?: AbortSignal;
    }
  | {
      readonly kind: "narration";
      readonly text: string;
      readonly voice?: string;
      readonly rate?: string;
    }
  | { readonly kind: "generation"; readonly request: GenerationRequest }
  | { readonly kind: "visual-scene"; readonly input: VisualSceneInput };

/**
 * 执行产出判别联合，与请求同 kind：调用方按 kind 收窄后字段齐全，
 * 不判空、不猜形状（消灭可选口组合爆炸与"产出形状靠约定"这类错误）。
 * generation 变体即自动 API 生成的交付输入：字节 + 媒体类型 +
 * 实际成本 + 许可/权利声明，出处其余字段由平台凭请求单组装。
 */
export type ProviderExecutionOutput =
  | {
      readonly kind: "code-scene";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly cost: CostVector;
    }
  | {
      readonly kind: "visual-scene";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly cost: CostVector;
    }
  | {
      readonly kind: "narration";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly wordBoundaries: readonly NarrationWordBoundary[];
      readonly attempts: number;
      readonly cost: CostVector;
      /** 出处在 Provider 内组装（音色/语速/权利只有它知道），调用方不拼。 */
      readonly provenance: Provenance;
    }
  | {
      readonly kind: "generation";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly license: string;
      /** 产出权利状态必填：交付登记如实标注，不由平台猜测。 */
      readonly rights: AssetRights;
      readonly cost: CostVector;
      readonly params?: Readonly<Record<string, string>>;
      /** 实际使用提示词（润色后用词，ADR-026）；省略=订单提示词。 */
      readonly actualPrompt?: string;
      /** 是否实际使用尾帧锚；省略按 caps/anchorMode 推定并留痕。 */
      readonly firstLastFrameUsed?: boolean;
      /** 实际种子（ADR-030）；省略/null=通道无 seed 明示。 */
      readonly actualSeed?: string | null;
      readonly note?: string;
    };

/**
 * 【炫技标注】按请求 kind 索引产出变体：executeWithFallback 的产出类型
 * 随 executionRequest 收窄，消灭"降级管线返回宽联合、调用方再判 kind"
 * 与"请求/产出 kind 不匹配"两类错误（运行时再验一遍防动态 Provider）。
 */
export type ProviderExecutionOutputFor<K extends ProviderExecutionRequest["kind"]> =
  Extract<ProviderExecutionOutput, { readonly kind: K }>;

interface ProviderContractBase {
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
  /** 单次调用成本估计（多维向量，策略负责折算）。入参为真实请求摘要。 */
  readonly estimateCost: (request: CostEstimateRequest) => CostVector;
  /** 健康检查：协商前探活，失败者被过滤并记录，不静默使用。 */
  readonly healthCheck: () => Promise<HealthStatus>;
  /** 错误分类映射：Provider 私有错误 → 平台 CoreError，不泄漏私有形状。 */
  readonly mapError: (error: unknown) => CoreError;
}

/** 自动 API Provider：唯一执行口必填，同步执行进协商/降级管线。 */
export interface AutomaticProviderContract extends ProviderContractBase {
  readonly fulfillment: "automatic-api";
  readonly execute: (
    request: ProviderExecutionRequest,
  ) => Promise<Result<ProviderExecutionOutput>>;
}

/**
 * 挂起履约 Provider（聊天中介/人工上传）：禁止有 execute，履约经
 * 请求单挂起交付，不假装自动（ADR-015/016）。execute?: never 使
 * "挂起通道带同步执行口"在类型层不可表示。
 */
export interface SuspendedProviderContract extends ProviderContractBase {
  readonly fulfillment: "chat-mediated" | "manual-upload";
  readonly execute?: never;
}

export type ProviderContract = AutomaticProviderContract | SuspendedProviderContract;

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

export { remapSetptsExpression };
