// capability：能力类型与组合代数（并/交/收窄）。发放与执行归 L3 host。
// 【炫技标注】能力凭证品牌化且构造只经 host 发放路径，
// 消灭环境权限（ambient authority）与凭证伪造。
import type { Brand } from "./kernel.js";

export type CapabilityKind =
  | "fs-read"
  | "fs-write"
  | "net"
  | "process"
  | "clock"
  | "random"
  | "model-api";

/** 能力凭证：品牌类型，裸字符串不能冒充。由 L3 host 发放。 */
export type Capability = Brand<CapabilityKind, "Capability">;

/** 能力集合代数。 */
export type CapabilitySet = ReadonlySet<CapabilityKind>;
export const capSet = (...kinds: readonly CapabilityKind[]): CapabilitySet => new Set(kinds);
export const capUnion = (a: CapabilitySet, b: CapabilitySet): CapabilitySet =>
  new Set([...a, ...b]);
export const capIntersect = (a: CapabilitySet, b: CapabilitySet): CapabilitySet =>
  new Set([...a].filter((k) => b.has(k)));
/** 收窄：只保留 allowed 内的能力（最小权限）。 */
export const capNarrow = (a: CapabilitySet, allowed: CapabilitySet): CapabilitySet =>
  capIntersect(a, allowed);
export const capCovers = (granted: CapabilitySet, needed: CapabilitySet): boolean =>
  [...needed].every((k) => granted.has(k));
export const capMissing = (granted: CapabilitySet, needed: CapabilitySet): readonly CapabilityKind[] =>
  [...needed].filter((k) => !granted.has(k));

/**
 * 能力上下文：粗粒度签名 + 品牌化凭证字段（docs/03）。
 * 组合根发放，函数签名声明所需能力种类。
 */
export interface Ctx<Needs extends CapabilityKind = CapabilityKind> {
  readonly granted: CapabilitySet;
  readonly credentials: ReadonlyMap<Needs, Capability>;
}
