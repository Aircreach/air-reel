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

/** 动态 Provider 入表前校验：类型只防进程内，跨边界靠运行时（docs/03）。 */
export function validateProviderContract(raw: unknown): Result<ProviderContract> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "Provider 契约必须是对象" });
  }
  const p = raw as Record<string, unknown>;
  const bad = (field: string): Result<ProviderContract> =>
    err({ kind: "validation", message: `Provider 契约字段不合法: ${field}` });
  if (typeof p["id"] !== "string" || p["id"] === "") return bad("id");
  const caps = p["caps"] as Record<string, unknown> | undefined;
  if (
    !caps ||
    !Array.isArray(caps["mediaKinds"]) ||
    !caps["mediaKinds"].every((k) => MEDIA_KINDS.includes(k as string)) ||
    typeof caps["maxWidth"] !== "number" ||
    typeof caps["maxHeight"] !== "number" ||
    !RIGHTS.includes(caps["rights"] as string)
  ) {
    return bad("caps");
  }
  const license = caps["license"] as Record<string, unknown> | undefined;
  if (
    !license ||
    !LICENSE_CLASSES.includes(license["class"] as string) ||
    typeof license["note"] !== "string"
  ) {
    return bad("caps.license");
  }
  if (!Array.isArray(p["capabilities"])) return bad("capabilities");
  if (!DETERMINISM.includes(p["determinism"] as string)) return bad("determinism");
  if (!FULFILLMENT.includes(p["fulfillment"] as string)) return bad("fulfillment");
  if (typeof p["estimateCost"] !== "function") return bad("estimateCost");
  if (typeof p["healthCheck"] !== "function") return bad("healthCheck");
  if (typeof p["mapError"] !== "function") return bad("mapError");
  if (p["generate"] !== undefined && typeof p["generate"] !== "function") return bad("generate");
  if (p["fulfillment"] === "automatic-api" && p["generate"] !== undefined &&
      !(caps["mediaKinds"] as string[]).some((k) => k === "image" || k === "generated-video")) {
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
