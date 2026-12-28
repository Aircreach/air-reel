// takes：生成候选集 + 连续性 QA 记录（docs/10.3-5/6/10.9，
// ADR-018/024）。生产状态不进意见层（与履约单同级）：每镜
// takesPerShot 候选聚合多单结果，挑片选中一条进时间轴、未选
// 留档全记成本（废片不免费）；首条不自动选中，未挑片不进
// 成片。连续性检查先人工批记录（takeId 绑定逐候选判定），
// 视觉模型 reviewer.kind 接口预留不假装。领域零 IO、零墙钟：
// 时刻调用方注入。
import {
  err,
  ok,
  parseAssetHash,
  type AssetHash,
  type Result,
} from "@aircreach/air-reel-core";
import type { CostVector } from "./asset.js";
import {
  DYNAMIC_QUALITY_ITEM_IDS,
  missingDynamicQualityItems,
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
/** 挑片记录（ADR-024）：谁选的、是否带警告（动态项未全 pass
 * 时 reviewer+理由必填），不假装合格。 */
export interface TakeSelection {
  readonly takeId: string;
  readonly reviewer: string;
  readonly reason?: string;
  readonly warning: boolean;
  readonly selectedAtMs: number;
}
export interface TakeSet {
  readonly shotId: string;
  readonly takes: readonly Take[];
  /** 初始 null：首条不自动选中（ADR-024），挑片才有值。 */
  readonly selectedTakeId: string | null;
  readonly selection?: TakeSelection;
}
export const emptyTakeSet = (shotId: string): TakeSet => ({
  shotId, takes: [], selectedTakeId: null,
});
/** 记一条候选：同 take id 同素材幂等，异素材冲突；不自动选中
 * （ADR-024：未挑片镜头 selectedTakeId 保持 null）。 */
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
    ...set,
    takes: [...set.takes, take],
  });
}
/** 换选：返回新集 + 是否真的换了（同选幂等无失效）。selection
 * 记录随选落盘（reviewer/警告/理由/时刻，调用方注入）。挑片门
 * （QA 记录存在性）由 judgeTakeSelection 判定，平台层执法。 */
export function selectTake(
  set: TakeSet,
  takeId: string,
  selection: TakeSelection,
): Result<{ readonly set: TakeSet; readonly changed: boolean }> {
  if (!set.takes.some((t) => t.id === takeId)) {
    return err({ kind: "not-found", message: `镜头 ${set.shotId} 无 take ${takeId}（候选: ${set.takes.map((t) => t.id).join(", ") || "空"}）` });
  }
  if (selection.takeId !== takeId) {
    return err({ kind: "validation", message: `selection.takeId ${selection.takeId} 与选中 take ${takeId} 不一致` });
  }
  if (selection.reviewer.trim() === "") {
    return err({ kind: "validation", message: "selection.reviewer 必须是非空白挑片者标识" });
  }
  if (selection.warning && (selection.reason === undefined || selection.reason.trim() === "")) {
    return err({ kind: "validation", message: "带警告选（动态项未全 pass）必须记录理由（ADR-024）" });
  }
  return ok({
    set: { ...set, selectedTakeId: takeId, selection },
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
  /** 被查候选 take（挑片门/验证镜放行按 take 判定，ADR-024）；
   * 缺省为镜头级检查（不满足挑片门）。 */
  readonly takeId?: string;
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

/** 动态项全 pass（验证镜放行/无警告挑片口径）：覆盖齐全且逐项 pass。 */
export const dynamicQualityAllPass = (
  items: readonly QualityItemVerdict[],
): boolean =>
  missingDynamicQualityItems(items).length === 0 &&
  DYNAMIC_QUALITY_ITEM_IDS.every(
    (id) => items.find((i) => i.item === id)?.verdict === "pass",
  );

/** 某 take 的最新 QA 记录（checkedAtMs 最大，同刻取后记）。 */
export function latestTakeCheck(
  checks: readonly ContinuityCheck[],
  shotId: string,
  takeId: string,
): ContinuityCheck | null {
  let latest: ContinuityCheck | null = null;
  for (const check of checks) {
    if (check.shotId !== shotId || check.takeId !== takeId) continue;
    if (!latest || check.checkedAtMs >= latest.checkedAtMs) latest = check;
  }
  return latest;
}

/**
 * 挑片门判定（ADR-024）：无该 take 的 QA 记录（动态项覆盖）
 * 拒绝；最新 QA 动态项全 pass 无警告可选；未全 pass（含全
 * fail/pending/drift）带警告可选（reviewer+理由由调用方收）。
 */
export function judgeTakeSelection(
  checks: readonly ContinuityCheck[],
  shotId: string,
  takeId: string,
): Result<{ readonly warning: boolean; readonly check: ContinuityCheck }> {
  const check = latestTakeCheck(checks, shotId, takeId);
  if (!check) {
    return err({
      kind: "conflict",
      message:
        `take ${takeId}（镜头 ${shotId}）无 QA 记录：先 continuity_record 带 takeId=${takeId} ` +
        `逐项判定（动态五项覆盖）再 take_select，不凭感觉挑片`,
    });
  }
  const missing = missingDynamicQualityItems(check.qualityItems);
  if (missing.length > 0) {
    return err({
      kind: "conflict",
      message: `take ${takeId} 最新 QA ${check.id} qualityItems 缺动态项: ${missing.join(", ")}，补齐判定再挑片`,
    });
  }
  return ok({ warning: !dynamicQualityAllPass(check.qualityItems), check });
}

/**
 * 验证镜放行判定（ADR-024）：验证镜已挑片且选中 take 最新 QA
 * 总判定 pass + 动态项全 pass。带警告选不放行整批。
 */
export function verificationPassed(
  set: TakeSet | null,
  checks: readonly ContinuityCheck[],
): boolean {
  if (!set?.selectedTakeId) return false;
  const check = latestTakeCheck(checks, set.shotId, set.selectedTakeId);
  return check !== null && check.verdict === "pass" &&
    dynamicQualityAllPass(check.qualityItems);
}

/**
 * QA 总判定与逐项 verdict 一致性（ADR-026）：pass 与任一
 * drift/fail/pending 逐项矛盾；drift/fail 总判定与逐项全
 * pass 矛盾。pending 总判定不约束逐项（判定未完成）。
 */
export function validateContinuityVerdictConsistency(
  verdict: ContinuityVerdict,
  items: readonly QualityItemVerdict[],
): Result<void> {
  if (verdict === "pass") {
    const badItems = items.filter((i) => i.verdict !== "pass");
    if (badItems.length > 0) {
      return err({
        kind: "validation",
        message:
          `QA 总判定 pass 与逐项矛盾：${badItems.map((i) => `${i.item}:${i.verdict}`).join(", ")} ` +
          `未 pass（总判定须与逐项一致，ADR-026）`,
      });
    }
  }
  if ((verdict === "drift" || verdict === "fail") &&
      items.every((i) => i.verdict === "pass")) {
    return err({
      kind: "validation",
      message: `QA 总判定 ${verdict} 与逐项全 pass 矛盾：漂移/失败须定位到逐项（ADR-026）`,
    });
  }
  return ok(undefined);
}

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
  let selection: TakeSelection | undefined;
  if (raw["selection"] !== undefined) {
    const sel = raw["selection"];
    if (!isRecord(sel) || typeof sel["takeId"] !== "string" ||
        typeof sel["reviewer"] !== "string" || sel["reviewer"].trim() === "" ||
        typeof sel["warning"] !== "boolean" || !isInt(sel["selectedAtMs"]) ||
        (sel["reason"] !== undefined &&
          (typeof sel["reason"] !== "string" || sel["reason"].trim() === "")) ||
        (sel["warning"] === true && sel["reason"] === undefined)) {
      return bad("takeSet.selection 形状不合法（带警告选须有 reviewer+理由，ADR-024）");
    }
    if (sel["takeId"] !== selected) {
      return bad("takeSet.selection.takeId 与 selectedTakeId 不一致（非法状态不落盘）");
    }
    selection = {
      takeId: sel["takeId"], reviewer: sel["reviewer"],
      ...(sel["reason"] !== undefined ? { reason: sel["reason"] as string } : {}),
      warning: sel["warning"], selectedAtMs: sel["selectedAtMs"],
    };
  } else if (selected !== null) {
    return bad("takeSet 已选中但无 selection 记录（挑片须留痕，旧形作废重建）");
  }
  return ok({
    shotId: raw["shotId"], takes, selectedTakeId: selected,
    ...(selection ? { selection } : {}),
  });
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
  if (raw["takeId"] !== undefined &&
      (typeof raw["takeId"] !== "string" || raw["takeId"] === "")) {
    return bad("continuityCheck.takeId 必须是非空字符串");
  }
  const consistent = validateContinuityVerdictConsistency(
    raw["verdict"] as ContinuityVerdict, qualityItems.value,
  );
  if (!consistent.ok) return consistent;
  return ok({
    id: raw["id"], shotId: raw["shotId"],
    ...(raw["takeId"] !== undefined ? { takeId: raw["takeId"] as string } : {}),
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
