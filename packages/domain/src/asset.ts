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
import { sInt, sMap, sObject, sOptional, sRecord, sString } from "./schema-impl.js";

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

export interface Provenance {
  readonly source: string;
  readonly license: string;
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
  if (!asset.provenance.source || !asset.provenance.license) {
    return err({ kind: "validation", message: `素材 ${asset.hash} 缺出处或许可，禁止进成片` });
  }
  if (asset.byteLength < 0 || !Number.isInteger(asset.byteLength)) {
    return err({ kind: "validation", message: `素材 ${asset.hash} byteLength 不合法` });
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
      cost: raw.provenance.cost,
      ...(raw.provenance.generator !== undefined ? { generator: raw.provenance.generator } : {}),
      ...(raw.provenance.prompt !== undefined ? { prompt: raw.provenance.prompt } : {}),
      ...(raw.provenance.seed !== undefined ? { seed: raw.provenance.seed } : {}),
      ...(raw.provenance.params !== undefined ? { params: raw.provenance.params } : {}),
    };
    return validateAsset({ hash: hash.value, mediaType: raw.mediaType, byteLength: raw.byteLength, provenance });
  },
);
