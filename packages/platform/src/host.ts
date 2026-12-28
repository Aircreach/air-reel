// host：插件能力发放与回收。禁止环境权限——默认拒绝，显式发放。
import {
  capCovers,
  capMissing,
  capSet,
  err,
  ok,
  type Capability,
  type CapabilityKind,
  type CapabilitySet,
  type Ctx,
  type Result,
} from "@aircreach/air-reel-core";
import type { ProviderContract } from "@aircreach/air-reel-engine";

export class PluginHost {
  private readonly grants = new Map<string, CapabilitySet>();

  grant(providerId: string, kinds: readonly CapabilityKind[]): void {
    this.grants.set(providerId, capSet(...kinds));
  }
  revoke(providerId: string): void {
    this.grants.delete(providerId);
  }
  /** 发放上下文：Provider 声明的能力未被授予则拒绝（沙箱是架构而非补丁）。 */
  contextFor(provider: ProviderContract): Result<Ctx> {
    const granted = this.grants.get(provider.id) ?? capSet();
    const needed = capSet(...provider.capabilities);
    if (!capCovers(granted, needed)) {
      return err({
        kind: "capability",
        message: `Provider ${provider.id} 缺能力: ${capMissing(granted, needed).join(",")}`,
      });
    }
    const credentials = new Map<CapabilityKind, Capability>();
    for (const kind of needed) credentials.set(kind, kind as Capability);
    return ok({ granted, credentials });
  }
}
