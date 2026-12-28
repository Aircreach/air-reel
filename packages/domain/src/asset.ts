// asset：内容寻址模型、出处/许可/成本记录。禁止路径作为身份、引用解析 IO。
// 铁律 9：素材无出处/许可/生成参数，不许进成片——内核校验，不是 UI 提示。
import {
  err,
  ok,
  parseAssetHash,
  type AssetHash,
  type Result,
  type Schema,
} from "@aircreach/air-reel-core";
import { sEnum, sInt, sMap, sObject, sOptional, sRecord, sString } from "./schema-impl.js";

/** 成本多维向量：货币/配额/墙钟分开记，平台不预设汇率（docs/08）。 */
export interface CostVector {
  readonly currencyMinor: number;
  readonly quotaUnits: number;
  readonly wallClockMs: number;
}
export const zeroCost: CostVector = { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 };
export const addCost = (a: CostVector, b: CostVector): CostVector => ({
  currencyMinor: a.currencyMinor + b.currencyMinor,
  quotaUnits: a.quotaUnits + b.quotaUnits,
  wallClockMs: a.wallClockMs + b.wallClockMs,
});

/**
 * 素材产出权利状态（结构化，必填不许缺省猜测）：
 * - commercial-confirmed：权利已确认可商用；
 * - unconfirmed：来源已知但商用权利未获明示（如非官方端点配音）；
 * - unknown：本地导入/占位/程序生成，权利未声明。
 * 与 license 自由文本分维：license 是声明原文，rights 是机制判定依据，
 * 渲染权利门只认 rights，不解析 license 文本。
 */
export type AssetRights = "commercial-confirmed" | "unconfirmed" | "unknown";
export const ASSET_RIGHTS: readonly AssetRights[] = [
  "commercial-confirmed",
  "unconfirmed",
  "unknown",
];
export const isAssetRights = (value: unknown): value is AssetRights =>
  typeof value === "string" && (ASSET_RIGHTS as readonly string[]).includes(value);

export interface Provenance {
  readonly source: string;
  readonly license: string;
  readonly rights: AssetRights;
  readonly generator?: string;
  readonly prompt?: string;
  readonly seed?: string;
  /** 生成参数（音色/语速/模型版本等字符串键值），出处可复现的组成部分。 */
  readonly params?: Readonly<Record<string, string>>;
  readonly cost: CostVector;
}

export interface Asset {
  readonly hash: AssetHash;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly provenance: Provenance;
}

export function validateAsset(asset: Asset): Result<Asset> {
  const { source, license, rights, cost } = asset.provenance;
  if (source.trim() === "" || license.trim() === "") {
    return err({ kind: "validation", message: `素材 ${asset.hash} 缺出处或许可，禁止进成片` });
  }
  if (!isAssetRights(rights)) {
    return err({
      kind: "validation",
      message: `素材 ${asset.hash} rights 不合法: ${String(rights)}（须为 ${ASSET_RIGHTS.join("|")}）`,
    });
  }
  if (!Number.isInteger(asset.byteLength) || asset.byteLength <= 0) {
    return err({ kind: "validation", message: `素材 ${asset.hash} byteLength 必须是正整数` });
  }
  for (const dim of ["currencyMinor", "quotaUnits", "wallClockMs"] as const) {
    if (!Number.isInteger(cost[dim]) || cost[dim] < 0) {
      return err({
        kind: "validation",
        message: `素材 ${asset.hash} cost.${dim} 必须是非负整数: ${String(cost[dim])}`,
      });
    }
  }
  return ok(asset);
}

export const assetSchema: Schema<Asset> = sMap(
  sObject({
    hash: sString,
    mediaType: sString,
    byteLength: sInt,
    provenance: sObject({
      source: sString,
      license: sString,
      rights: sEnum(ASSET_RIGHTS),
      generator: sOptional(sString),
      prompt: sOptional(sString),
      seed: sOptional(sString),
      params: sOptional(sRecord(sString)),
      cost: sObject({ currencyMinor: sInt, quotaUnits: sInt, wallClockMs: sInt }),
    }),
  }),
  (raw) => {
    const hash = parseAssetHash(raw.hash);
    if (!hash.ok) return hash;
    const provenance: Provenance = {
      source: raw.provenance.source,
      license: raw.provenance.license,
      rights: raw.provenance.rights,
      cost: raw.provenance.cost,
      ...(raw.provenance.generator !== undefined ? { generator: raw.provenance.generator } : {}),
      ...(raw.provenance.prompt !== undefined ? { prompt: raw.provenance.prompt } : {}),
      ...(raw.provenance.seed !== undefined ? { seed: raw.provenance.seed } : {}),
      ...(raw.provenance.params !== undefined ? { params: raw.provenance.params } : {}),
    };
    return validateAsset({ hash: hash.value, mediaType: raw.mediaType, byteLength: raw.byteLength, provenance });
  },
);
