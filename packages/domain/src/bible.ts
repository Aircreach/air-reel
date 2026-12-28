// bible：系列圣经（docs/10.3-1，ADR-018）。跨项目版本化意见实体库：
// 角色（含换装版本）/场景/道具/风格，内容寻址、条目指纹、失效范围
// 纯函数判定。领域零 IO：注册表落盘在 platform/store，项目以意见
// `seriesBible{id,version,hash}` 引用钉版，续集复用不被新版偷换。
// 【炫技标注】条目指纹消灭"改一角色全片失效"与"改圣经不知影响谁"
// 两类错误：失效范围 = 引用了指纹变化条目的镜头，可测可审计。
import {
  err,
  hashJson,
  isIdString,
  ok,
  parseAssetHash,
  type AssetHash,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import type { ProjectState } from "./command.js";

/** 参考图组条目（ADR-030）：多角度/用途成组钉版，主图标记供
 * 单参考通道降级选图；组指纹进条目指纹（缓存/失效）。 */
export type ReferenceRole = "character" | "outfit" | "scene" | "prop" | "style" | "camera" | "pose" | "motion";
export interface ReferenceSetEntry {
  readonly hash: AssetHash;
  readonly role: ReferenceRole;
  readonly angle?: string;
  readonly primary: boolean;
}
export type ReferenceSet = readonly ReferenceSetEntry[];
/** 组内哈希序：主图第一，其余声明序；max 截断供 caps 选子集。 */
export function referenceSetHashes(set: ReferenceSet, max?: number): readonly AssetHash[] {
  const ordered = [...set].sort((a, b) => Number(b.primary) - Number(a.primary));
  const hashes = ordered.map((e) => e.hash);
  return max === undefined ? hashes : hashes.slice(0, Math.max(0, max));
}
export interface BibleOutfit {
  readonly id: string;
  readonly name: string;
  /** 换装模板，`{prompt}` 占位同角色模板口径；空串=沿用角色模板。 */
  readonly promptTemplate: string;
  readonly referenceSet: ReferenceSet;
}
export interface BibleCharacter {
  readonly id: string;
  readonly name: string;
  readonly voice?: string;
  readonly rate?: string;
  readonly promptTemplate: string;
  readonly negativePrompt: string;
  readonly referenceSet: ReferenceSet;
  /** 换装版本：独立条目不覆盖定妆（续集换装不丢原形象）。 */
  readonly outfits: readonly BibleOutfit[];
}
export interface BibleLocation {
  readonly id: string;
  readonly name: string;
  readonly promptTemplate: string;
  readonly negativePrompt: string;
  readonly referenceSet: ReferenceSet;
}
export interface BibleProp {
  readonly id: string;
  readonly name: string;
  readonly promptTemplate: string;
  readonly referenceSet: ReferenceSet;
}
export interface BibleStyle {
  /** 风格串：全剧逐字复用（每镜粘贴同一串，防风格漂移）。 */
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly referenceSet: ReferenceSet;
}
export interface SeriesBible {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly characters: readonly BibleCharacter[];
  readonly locations: readonly BibleLocation[];
  readonly props: readonly BibleProp[];
  readonly style: BibleStyle;
}
/** 圣经版本身份：规范编码内容哈希（同内容同哈希，注册表去重判据）。 */
export const bibleHash = (bible: SeriesBible): AssetHash =>
  hashJson(JSON.parse(JSON.stringify(bible)) as JsonValue);

export interface BibleRef {
  readonly bibleId: string;
  readonly version: number;
  readonly hash: AssetHash;
}
/** 项目意见 `seriesBible` 投影：无引用 = null，形状坏报错不静默。 */
export function projectBibleRef(state: ProjectState): Result<BibleRef | null> {
  const raw = state.resolved["seriesBible"];
  if (raw === undefined) return ok(null);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err({ kind: "validation", message: "seriesBible 意见必须是对象" });
  }
  const r = raw as Record<string, JsonValue>;
  if (!isIdString(r["bibleId"]) || typeof r["version"] !== "number" ||
      !Number.isInteger(r["version"]) || (r["version"] as number) <= 0) {
    return err({ kind: "validation", message: "seriesBible 须含合法 bibleId 与正整数 version" });
  }
  const hash = parseAssetHash(r["hash"]);
  if (!hash.ok) return hash;
  return ok({ bibleId: r["bibleId"] as string, version: r["version"] as number, hash: hash.value });
}

/** 条目键：character:<id> / outfit:<charId>/<outfitId> / location:<id> / prop:<id> / style。 */
export type BibleEntryKey = string;
export function bibleEntryFingerprints(
  bible: SeriesBible,
): ReadonlyMap<BibleEntryKey, AssetHash> {
  const out = new Map<BibleEntryKey, AssetHash>();
  const fp = (v: unknown): AssetHash => hashJson(JSON.parse(JSON.stringify(v)) as JsonValue);
  for (const c of bible.characters) {
    // 音色不进画面指纹（改音色不失效画面，ADR-017 口径延续）：
    // 指纹只含形象面，voice/rate 单独成条目供配音失效判定。
    out.set(`character:${c.id}`, fp({
      name: c.name, promptTemplate: c.promptTemplate,
      negativePrompt: c.negativePrompt, referenceSet: c.referenceSet,
    }));
    out.set(`voice:${c.id}`, fp({ voice: c.voice ?? null, rate: c.rate ?? null }));
    for (const o of c.outfits) out.set(`outfit:${c.id}/${o.id}`, fp(o));
  }
  for (const l of bible.locations) out.set(`location:${l.id}`, fp(l));
  for (const p of bible.props) out.set(`prop:${p.id}`, fp(p));
  out.set("style", fp(bible.style));
  return out;
}
/** 两版之间指纹变化的条目（含新增/删除）。 */
export function bibleChangedEntries(
  before: SeriesBible,
  after: SeriesBible,
): readonly BibleEntryKey[] {
  const a = bibleEntryFingerprints(before);
  const b = bibleEntryFingerprints(after);
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k)).sort();
}

// ---- 跨边界解析（工具面/落盘读回，类型不冒充防线）----
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });

export function parseReferenceSet(raw: unknown, where: string, owner: Record<string, unknown>): Result<ReferenceSet> {
  if (owner["referenceAssets"] !== undefined) {
    return bad(`${where}.referenceAssets 已删除（零兼容，ADR-030）：改 referenceSet[{hash,role,angle?,primary}] 参考图组`);
  }
  if (raw === undefined) return ok([]);
  if (!Array.isArray(raw)) return bad(`${where}.referenceSet 必须是参考图组数组`);
  const out: ReferenceSetEntry[] = [];
  for (const [i, item] of raw.entries()) {
    if (!isRecord(item)) return bad(`${where}.referenceSet[${i}] 必须是对象 {hash,role,primary}`);
    const hash = parseAssetHash(item["hash"]);
    if (!hash.ok) return bad(`${where}.referenceSet[${i}].hash 非法素材哈希`);
    if (!["character", "outfit", "scene", "prop", "style", "camera", "pose", "motion"].includes(item["role"] as string)) {
      return bad(`${where}.referenceSet[${i}].role 必须是 character|outfit|scene|prop|style|camera|pose|motion`);
    }
    if (typeof item["primary"] !== "boolean") {
      return bad(`${where}.referenceSet[${i}].primary 必须是布尔（主图标记）`);
    }
    const angle = optStr(item, "angle", `${where}.referenceSet[${i}]`);
    if (!angle.ok) return angle;
    out.push({
      hash: hash.value, role: item["role"] as ReferenceRole,
      ...(angle.value !== undefined ? { angle: angle.value } : {}),
      primary: item["primary"],
    });
  }
  if (out.length > 0 && out.filter((e) => e.primary).length !== 1) {
    return bad(`${where}.referenceSet 非空组必须恰一张 primary 主图（单参考通道降级选图）`);
  }
  if (new Set(out.map((e) => e.hash)).size !== out.length) {
    return bad(`${where}.referenceSet 哈希重复`);
  }
  return ok(out);
}
const reqStr = (r: Record<string, unknown>, key: string, where: string): Result<string> =>
  typeof r[key] === "string" && r[key] !== ""
    ? ok(r[key] as string)
    : bad(`${where}.${key} 必须是非空字符串`);
const optStr = (r: Record<string, unknown>, key: string, where: string): Result<string | undefined> =>
  r[key] === undefined
    ? ok(undefined)
    : typeof r[key] === "string" && r[key] !== ""
      ? ok(r[key] as string)
      : bad(`${where}.${key} 必须是非空字符串`);
const tplStr = (r: Record<string, unknown>, key: string, where: string): Result<string> =>
  typeof r[key] === "string" ? ok(r[key] as string) : bad(`${where}.${key} 必须是字符串（可为空）`);

export function parseSeriesBible(raw: unknown): Result<SeriesBible> {
  if (!isRecord(raw)) return bad("bible 必须是对象");
  const id = reqStr(raw, "id", "bible");
  if (!id.ok) return id;
  if (!isIdString(id.value)) return bad(`bible.id 不合法（ID 规则）: ${id.value}`);
  if (typeof raw["version"] !== "number" || !Number.isInteger(raw["version"]) || raw["version"] <= 0) {
    return bad("bible.version 必须是正整数（版本递增、旧版保留可引用）");
  }
  const title = reqStr(raw, "title", "bible");
  if (!title.ok) return title;

  if (!Array.isArray(raw["characters"]) || raw["characters"].length === 0) {
    return bad("bible.characters 必须是非空数组");
  }
  const characters: BibleCharacter[] = [];
  for (const [i, item] of raw["characters"].entries()) {
    const where = `bible.characters[${i}]`;
    if (!isRecord(item)) return bad(`${where} 必须是对象`);
    const cid = reqStr(item, "id", where);
    if (!cid.ok) return cid;
    if (!isIdString(cid.value)) return bad(`${where}.id 不合法（ID 规则）`);
    const name = reqStr(item, "name", where);
    if (!name.ok) return name;
    const voice = optStr(item, "voice", where);
    if (!voice.ok) return voice;
    const rate = optStr(item, "rate", where);
    if (!rate.ok) return rate;
    const promptTemplate = tplStr(item, "promptTemplate", where);
    if (!promptTemplate.ok) return promptTemplate;
    const negativePrompt = tplStr(item, "negativePrompt", where);
    if (!negativePrompt.ok) return negativePrompt;
    const refs = parseReferenceSet(item["referenceSet"], where, item);
    if (!refs.ok) return refs;
    const outfits: BibleOutfit[] = [];
    if (item["outfits"] !== undefined) {
      if (!Array.isArray(item["outfits"])) return bad(`${where}.outfits 必须是数组`);
      for (const [j, oRaw] of item["outfits"].entries()) {
        const oWhere = `${where}.outfits[${j}]`;
        if (!isRecord(oRaw)) return bad(`${oWhere} 必须是对象`);
        const oid = reqStr(oRaw, "id", oWhere);
        if (!oid.ok) return oid;
        if (!isIdString(oid.value)) return bad(`${oWhere}.id 不合法（ID 规则）`);
        const oName = reqStr(oRaw, "name", oWhere);
        if (!oName.ok) return oName;
        const oTpl = tplStr(oRaw, "promptTemplate", oWhere);
        if (!oTpl.ok) return oTpl;
        const oRefs = parseReferenceSet(oRaw["referenceSet"], oWhere, oRaw);
        if (!oRefs.ok) return oRefs;
        outfits.push({ id: oid.value, name: oName.value, promptTemplate: oTpl.value, referenceSet: oRefs.value });
      }
      const oids = new Set(outfits.map((o) => o.id));
      if (oids.size !== outfits.length) return bad(`${where} 换装 id 重复`);
    }
    characters.push({
      id: cid.value, name: name.value,
      ...(voice.value !== undefined ? { voice: voice.value } : {}),
      ...(rate.value !== undefined ? { rate: rate.value } : {}),
      promptTemplate: promptTemplate.value, negativePrompt: negativePrompt.value,
      referenceSet: refs.value, outfits,
    });
  }
  if (new Set(characters.map((c) => c.id)).size !== characters.length) {
    return bad("bible 角色 id 重复");
  }

  const parseNamed = <T>(
    key: "locations" | "props",
    build: (item: Record<string, unknown>, where: string) => Result<T>,
  ): Result<readonly T[]> => {
    if (raw[key] === undefined) return ok([]);
    if (!Array.isArray(raw[key])) return bad(`bible.${key} 必须是数组`);
    const out: T[] = [];
    for (const [i, item] of (raw[key] as unknown[]).entries()) {
      if (!isRecord(item)) return bad(`bible.${key}[${i}] 必须是对象`);
      const built = build(item, `bible.${key}[${i}]`);
      if (!built.ok) return built;
      out.push(built.value);
    }
    return ok(out);
  };
  const locations = parseNamed<BibleLocation>("locations", (item, where) => {
    const lid = reqStr(item, "id", where);
    if (!lid.ok) return lid;
    if (!isIdString(lid.value)) return bad(`${where}.id 不合法（ID 规则）`);
    const name = reqStr(item, "name", where);
    if (!name.ok) return name;
    const promptTemplate = tplStr(item, "promptTemplate", where);
    if (!promptTemplate.ok) return promptTemplate;
    const negativePrompt = tplStr(item, "negativePrompt", where);
    if (!negativePrompt.ok) return negativePrompt;
    const refs = parseReferenceSet(item["referenceSet"], where, item);
    if (!refs.ok) return refs;
    return ok({ id: lid.value, name: name.value, promptTemplate: promptTemplate.value, negativePrompt: negativePrompt.value, referenceSet: refs.value });
  });
  if (!locations.ok) return locations;
  if (new Set(locations.value.map((l) => l.id)).size !== locations.value.length) {
    return bad("bible 场景 id 重复");
  }
  const props = parseNamed<BibleProp>("props", (item, where) => {
    const pid = reqStr(item, "id", where);
    if (!pid.ok) return pid;
    if (!isIdString(pid.value)) return bad(`${where}.id 不合法（ID 规则）`);
    const name = reqStr(item, "name", where);
    if (!name.ok) return name;
    const promptTemplate = tplStr(item, "promptTemplate", where);
    if (!promptTemplate.ok) return promptTemplate;
    const refs = parseReferenceSet(item["referenceSet"], where, item);
    if (!refs.ok) return refs;
    return ok({ id: pid.value, name: name.value, promptTemplate: promptTemplate.value, referenceSet: refs.value });
  });
  if (!props.ok) return props;
  if (new Set(props.value.map((p) => p.id)).size !== props.value.length) {
    return bad("bible 道具 id 重复");
  }

  if (!isRecord(raw["style"])) return bad("bible.style 必须是对象（风格串全剧复用）");
  const stylePrompt = tplStr(raw["style"], "prompt", "bible.style");
  if (!stylePrompt.ok) return stylePrompt;
  const styleNegative = tplStr(raw["style"], "negativePrompt", "bible.style");
  if (!styleNegative.ok) return styleNegative;
  const styleRefs = parseReferenceSet(raw["style"]["referenceSet"], "bible.style", raw["style"]);
  if (!styleRefs.ok) return styleRefs;

  return ok({
    id: id.value, version: raw["version"], title: title.value,
    characters, locations: locations.value, props: props.value,
    style: { prompt: stylePrompt.value, negativePrompt: styleNegative.value, referenceSet: styleRefs.value },
  });
}
