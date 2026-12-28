// registry：运行时注册表（真相）与动态 Provider 边界校验（docs/03 双轨）。
// 【炫技标注】注册表 + 运行时契约校验消灭"动态加载的 Provider 形状漂移"；
// 新 Provider 只实现契约并注册，不改 core/domain/engine/platform（接入清单 docs/02）。
import { err, ok, type Result } from "@aircreach/air-reel-core";
import type { ProviderContract } from "./contract.js";

const DETERMINISM = ["deterministic", "seeded", "generative"];
const FULFILLMENT = ["automatic-api", "chat-mediated", "manual-upload"];
const MEDIA_KINDS = ["code-scene", "generated-video", "image", "narration", "music"];
const RIGHTS = ["commercial-confirmed", "commercial-unconfirmed", "noncommercial-only"];
const LICENSE_CLASSES = ["permissive", "source-available-restricted", "copyleft", "proprietary"];
const CAPABILITY_KINDS = ["fs-read", "fs-write", "net", "process", "clock", "random", "model-api"];
const GENERATION_KINDS = ["image", "generated-video"];

/** 动态 Provider 入表前校验：类型只防进程内，跨边界靠运行时（docs/03）。 */
export function validateProviderContract(raw: unknown): Result<ProviderContract> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "Provider 契约必须是对象" });
  }
  const p = raw as Record<string, unknown>;
  const bad = (field: string): Result<ProviderContract> =>
    err({ kind: "validation", message: `Provider 契约字段不合法: ${field}` });
  if (typeof p["id"] !== "string" || p["id"].trim() === "") return bad("id");
  // version 进缓存键指纹：缺失/空白会让升级不失效旧缓存，必填非空。
  if (typeof p["version"] !== "string" || p["version"].trim() === "") return bad("version");
  const caps = p["caps"] as Record<string, unknown> | undefined;
  const mediaKinds = caps?.["mediaKinds"];
  if (
    !caps ||
    !Array.isArray(mediaKinds) ||
    mediaKinds.length === 0 ||
    !mediaKinds.every((k) => MEDIA_KINDS.includes(k as string)) ||
    new Set(mediaKinds).size !== mediaKinds.length
  ) {
    return bad("caps.mediaKinds（非空、不重复、合法枚举）");
  }
  const positiveFinite = (v: unknown): boolean =>
    typeof v === "number" && Number.isFinite(v) && v > 0;
  if (!positiveFinite(caps["maxWidth"]) || !positiveFinite(caps["maxHeight"])) {
    return bad("caps.maxWidth/maxHeight（正有限数；无画布通道声明 1）");
  }
  if (!RIGHTS.includes(caps["rights"] as string)) return bad("caps.rights");
  const license = caps["license"] as Record<string, unknown> | undefined;
  if (
    !license ||
    !LICENSE_CLASSES.includes(license["class"] as string) ||
    typeof license["note"] !== "string" ||
    license["note"].trim() === ""
  ) {
    return bad("caps.license（class 合法且 note 非空白）");
  }
  const capabilities = p["capabilities"];
  if (
    !Array.isArray(capabilities) ||
    !capabilities.every((k) => CAPABILITY_KINDS.includes(k as string)) ||
    new Set(capabilities).size !== capabilities.length
  ) {
    return bad("capabilities（元素须为合法 CapabilityKind 且不重复）");
  }
  if (!DETERMINISM.includes(p["determinism"] as string)) return bad("determinism");
  if (!FULFILLMENT.includes(p["fulfillment"] as string)) return bad("fulfillment");
  if (typeof p["estimateCost"] !== "function") return bad("estimateCost");
  if (typeof p["healthCheck"] !== "function") return bad("healthCheck");
  if (typeof p["mapError"] !== "function") return bad("mapError");
  if (p["generate"] !== undefined && typeof p["generate"] !== "function") return bad("generate");
  const isGeneration = (mediaKinds as string[]).some((k) => GENERATION_KINDS.includes(k));
  if (p["fulfillment"] !== "automatic-api" && p["generate"] !== undefined) {
    // 聊天中介/人工上传靠请求单挂起交付，声明 generate 即假装自动（ADR-015）。
    return bad("generate（chat-mediated/manual-upload 不得声明 generate）");
  }
  if (p["fulfillment"] === "automatic-api" && isGeneration && p["generate"] === undefined) {
    return bad("generate（automatic-api 生成类必须声明 generate 执行口）");
  }
  if (p["fulfillment"] === "automatic-api" && p["generate"] !== undefined && !isGeneration) {
    return bad("generate（非生成类 Provider 不许声明生成执行口）");
  }
  return ok(raw as ProviderContract);
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderContract>();

  register(provider: ProviderContract): Result<ProviderContract> {
    const valid = validateProviderContract(provider);
    if (!valid.ok) return valid;
    if (this.providers.has(provider.id)) {
      return err({ kind: "conflict", message: `Provider 已注册: ${provider.id}` });
    }
    this.providers.set(provider.id, provider);
    return ok(provider);
  }
  get(id: string): ProviderContract | null {
    return this.providers.get(id) ?? null;
  }
  list(): readonly ProviderContract[] {
    return [...this.providers.values()];
  }
}
