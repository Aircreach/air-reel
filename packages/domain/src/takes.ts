// takes：生成候选集 + 连续性 QA 记录（docs/10.3-5/6，ADR-018）。
// 生产状态不进意见层（与履约单同级）：一次请求多次履约聚合为多条
// take，选中一条进时间轴、未选留档全记成本（废片不免费）。
// 连续性检查先人工批记录，视觉模型 reviewer.kind 接口预留不假装。
// 领域零 IO、零墙钟：时刻调用方注入。
import {
  err,
  ok,
  parseAssetHash,
  type AssetHash,
  type Result,
} from "@aircreach/air-reel-core";
import type { CostVector } from "./asset.js";
import {
  parseQualityItemVerdicts,
  qualityNeedsRetake,
  type QualityItemVerdict,
} from "./quality.js";

export interface Take {
  readonly id: string;
  readonly shotId: string;
  readonly requestId: string;
  readonly assetHash: AssetHash;
  readonly mediaKind: "image" | "video";
  readonly cost: CostVector;
  readonly deliveredBy: string;
  readonly deliveredAtMs: number;
}
export interface TakeSet {
  readonly shotId: string;
  readonly takes: readonly Take[];
  readonly selectedTakeId: string | null;
}
export const emptyTakeSet = (shotId: string): TakeSet => ({
  shotId, takes: [], selectedTakeId: null,
});
/** 记一条候选：同 take id 同素材幂等，异素材冲突；首条自动选中。 */
export function recordTake(set: TakeSet, take: Take): Result<TakeSet> {
  if (take.shotId !== set.shotId) {
    return err({ kind: "validation", message: `take ${take.id} 属镜头 ${take.shotId}，不能记入 ${set.shotId} 候选集` });
  }
  const existing = set.takes.find((t) => t.id === take.id);
  if (existing) {
    return existing.assetHash === take.assetHash
      ? ok(set)
      : err({ kind: "conflict", message: `take ${take.id} 已记素材 ${existing.assetHash}，拒绝改记 ${take.assetHash}` });
  }
  return ok({
    shotId: set.shotId,
    takes: [...set.takes, take],
    selectedTakeId: set.selectedTakeId ?? take.id,
  });
}
/** 换选：返回新集 + 是否真的换了（同选幂等无失效）。 */
export function selectTake(
  set: TakeSet,
  takeId: string,
): Result<{ readonly set: TakeSet; readonly changed: boolean }> {
  if (!set.takes.some((t) => t.id === takeId)) {
    return err({ kind: "not-found", message: `镜头 ${set.shotId} 无 take ${takeId}（候选: ${set.takes.map((t) => t.id).join(", ") || "空"}）` });
  }
  return ok({
    set: { ...set, selectedTakeId: takeId },
    changed: set.selectedTakeId !== takeId,
  });
}
export const selectedTake = (set: TakeSet): Take | null =>
  set.takes.find((t) => t.id === set.selectedTakeId) ?? null;

// ---- 连续性 QA ----
export type ContinuityReferenceRole = "character" | "location" | "style" | "prop";
export type ContinuityVerdict = "pending" | "pass" | "drift" | "fail";
export interface ContinuityCheck {
  readonly id: string;
  readonly shotId: string;
  readonly referenceRole: ContinuityReferenceRole;
  /** 圣经参考素材（定妆/场景/风格/道具图）。 */
  readonly referenceAsset: AssetHash;
  /** 被查帧素材（抽帧冻结哈希）。 */
  readonly frameAsset: AssetHash;
  readonly verdict: ContinuityVerdict;
  /** 质感逐项判定（docs/10.8）：必填非空，任一 drift/fail 重抽。 */
  readonly qualityItems: readonly QualityItemVerdict[];
  /** human=人工批；vision-provider=视觉模型通道（接口预留，未接不假装）。 */
  readonly reviewer: { readonly kind: "human" | "vision-provider"; readonly id: string };
  readonly note: string;
  readonly checkedAtMs: number;
}
/** drift/fail 触发重抽建议（走既有生成请求管线，账本记 continuity-qa）。 */
export const continuityNeedsRetake = (check: ContinuityCheck): boolean =>
  check.verdict === "drift" || check.verdict === "fail" ||
  qualityNeedsRetake(check.qualityItems);

// ---- 跨边界解析（落盘读回）----
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isCost = (v: unknown): v is CostVector =>
  isRecord(v) &&
  (["currencyMinor", "quotaUnits", "wallClockMs"] as const).every(
    (k) => isInt(v[k]) && (v[k] as number) >= 0,
  );
const bad = (message: string): Result<never> => err({ kind: "validation", message });

export function parseTakeSet(raw: unknown): Result<TakeSet> {
  if (!isRecord(raw) || typeof raw["shotId"] !== "string" || raw["shotId"] === "" ||
      !Array.isArray(raw["takes"])) {
    return bad("takeSet 形状不合法");
  }
  const takes: Take[] = [];
  for (const item of raw["takes"]) {
    if (!isRecord(item) || typeof item["id"] !== "string" || item["id"] === "" ||
        item["shotId"] !== raw["shotId"] || typeof item["requestId"] !== "string" ||
        (item["mediaKind"] !== "image" && item["mediaKind"] !== "video") ||
        !isCost(item["cost"]) || typeof item["deliveredBy"] !== "string" ||
        !isInt(item["deliveredAtMs"])) {
      return bad("take 记录形状不合法");
    }
    const hash = parseAssetHash(item["assetHash"]);
    if (!hash.ok) return bad("take.assetHash 非法");
    takes.push({
      id: item["id"], shotId: raw["shotId"], requestId: item["requestId"],
      assetHash: hash.value, mediaKind: item["mediaKind"], cost: item["cost"],
      deliveredBy: item["deliveredBy"], deliveredAtMs: item["deliveredAtMs"],
    });
  }
  const selected = raw["selectedTakeId"];
  if (selected !== null && typeof selected !== "string") return bad("selectedTakeId 形状不合法");
  if (typeof selected === "string" && !takes.some((t) => t.id === selected)) {
    return bad(`selectedTakeId ${selected} 不在候选集（非法状态不落盘）`);
  }
  if (new Set(takes.map((t) => t.id)).size !== takes.length) return bad("take id 重复");
  return ok({ shotId: raw["shotId"], takes, selectedTakeId: selected });
}

export function parseContinuityCheck(raw: unknown): Result<ContinuityCheck> {
  if (!isRecord(raw) || typeof raw["id"] !== "string" || raw["id"] === "" ||
      typeof raw["shotId"] !== "string" || raw["shotId"] === "" ||
      !["character", "location", "style", "prop"].includes(raw["referenceRole"] as string) ||
      !["pending", "pass", "drift", "fail"].includes(raw["verdict"] as string) ||
      typeof raw["note"] !== "string" || !isInt(raw["checkedAtMs"]) ||
      !isRecord(raw["reviewer"]) ||
      (raw["reviewer"]["kind"] !== "human" && raw["reviewer"]["kind"] !== "vision-provider") ||
      typeof raw["reviewer"]["id"] !== "string" || raw["reviewer"]["id"] === "") {
    return bad("continuityCheck 形状不合法");
  }
  const referenceAsset = parseAssetHash(raw["referenceAsset"]);
  if (!referenceAsset.ok) return bad("continuityCheck.referenceAsset 非法");
  const frameAsset = parseAssetHash(raw["frameAsset"]);
  if (!frameAsset.ok) return bad("continuityCheck.frameAsset 非法");
  const qualityItems = parseQualityItemVerdicts(raw["qualityItems"]);
  if (!qualityItems.ok) return qualityItems;
  return ok({
    id: raw["id"], shotId: raw["shotId"],
    referenceRole: raw["referenceRole"] as ContinuityReferenceRole,
    referenceAsset: referenceAsset.value, frameAsset: frameAsset.value,
    verdict: raw["verdict"] as ContinuityVerdict,
    qualityItems: qualityItems.value,
    reviewer: {
      kind: raw["reviewer"]["kind"] as "human" | "vision-provider",
      id: raw["reviewer"]["id"] as string,
    },
    note: raw["note"], checkedAtMs: raw["checkedAtMs"],
  });
}
