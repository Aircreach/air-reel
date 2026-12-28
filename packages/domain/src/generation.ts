// generation：生成请求单、履约状态机、角色一致性、关键帧门（ADR-015）。
// 确定性分级 generative：生成不可复现，结果冻结为内容寻址素材靠哈希
// 引用；请求单是生产状态不是项目真相，不进意见层。领域零 IO、零墙钟：
// 时刻一律调用方注入（毫秒整数）。
// 【炫技标注】判别联合状态机消灭"布尔旗标拼凑终态"（fulfilled 又
// cancelled）；转移函数穷尽匹配，非法转移在类型与运行时双拒绝。
import {
  err,
  hashJson,
  ok,
  parseAssetHash,
  type AssetHash,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import { isAssetRights, type CostVector, type Provenance } from "./asset.js";
import type { ProjectState } from "./command.js";
import { projectMusicTrack } from "./music-clock.js";
import { projectScenes, type Scene } from "./projection.js";

export type GenerationStage = "keyframe" | "visual";
export type GenerationMediaKind = "image" | "generated-video";
export type FulfillmentKind = "automatic-api" | "chat-mediated" | "manual-upload";

/** 角色/风格参考（意见层 `characters` 实体）：参考素材 + 模板 + 负面约束。 */
export interface CharacterProfile {
  readonly id: string;
  readonly name: string;
  readonly referenceAssets: readonly AssetHash[];
  /** 提示词模板，`{prompt}` 为场景提示词占位；无占位则模板前置拼接。 */
  readonly promptTemplate: string;
  readonly negativePrompt: string;
  /** 对白音色/语速（漫剧多音色）；不进角色指纹，改音色不失效画面。 */
  readonly voice?: string;
  readonly rate?: string;
}

const asRecord = (v: JsonValue | undefined): Record<string, JsonValue> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, JsonValue>)
    : null;

/** 角色意见投影：无 characters 意见 = 空表；形状坏直接报错不静默忽略。 */
export function projectCharacters(
  state: ProjectState,
): Result<readonly CharacterProfile[]> {
  const raw = state.resolved["characters"];
  if (raw === undefined) return ok([]);
  if (!Array.isArray(raw)) {
    return err({ kind: "validation", message: "characters 意见必须是数组" });
  }
  const out: CharacterProfile[] = [];
  for (const [i, item] of raw.entries()) {
    const r = asRecord(item as JsonValue);
    if (
      !r || typeof r["id"] !== "string" || r["id"] === "" ||
      typeof r["name"] !== "string" ||
      !Array.isArray(r["referenceAssets"]) ||
      typeof r["promptTemplate"] !== "string" ||
      typeof r["negativePrompt"] !== "string"
    ) {
      return err({ kind: "validation", message: `characters[${i}] 形状不合法` });
    }
    const refs: AssetHash[] = [];
    for (const ref of r["referenceAssets"] as JsonValue[]) {
      const hash = parseAssetHash(ref);
      if (!hash.ok) return hash;
      refs.push(hash.value);
    }
    if (
      (r["voice"] !== undefined && (typeof r["voice"] !== "string" || r["voice"] === "")) ||
      (r["rate"] !== undefined && (typeof r["rate"] !== "string" || r["rate"] === ""))
    ) {
      return err({ kind: "validation", message: `characters[${i}].voice/rate 必须是非空字符串` });
    }
    out.push({
      id: r["id"] as string,
      name: r["name"] as string,
      referenceAssets: refs,
      promptTemplate: r["promptTemplate"] as string,
      negativePrompt: r["negativePrompt"] as string,
      ...(r["voice"] !== undefined ? { voice: r["voice"] as string } : {}),
      ...(r["rate"] !== undefined ? { rate: r["rate"] as string } : {}),
    });
  }
  const ids = new Set(out.map((c) => c.id));
  if (ids.size !== out.length) {
    return err({ kind: "validation", message: "角色 id 重复" });
  }
  return ok(out);
}

export interface ComposedPrompt {
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly referenceAssets: readonly AssetHash[];
  readonly characters: readonly CharacterProfile[];
  /** 角色指纹：任一被引用角色意见变化 → 指纹变化 → 生成动作失效。 */
  readonly characterFingerprint: AssetHash;
}

/** 场景生成提示词合成：角色模板/负面约束/参考素材自动携带（纯函数）。 */
export function composeGenerationPrompt(
  scene: Scene,
  characters: readonly CharacterProfile[],
): Result<ComposedPrompt> {
  const spec = scene.generation;
  if (!spec) {
    return err({ kind: "validation", message: `场景 ${scene.id} 没有 generation 规格` });
  }
  const used: CharacterProfile[] = [];
  for (const id of spec.characterIds) {
    const found = characters.find((c) => c.id === id);
    if (!found) {
      return err({ kind: "not-found", message: `角色不存在: ${id}（场景 ${scene.id} 引用）` });
    }
    used.push(found);
  }
  let prompt = spec.prompt;
  for (const character of used) {
    prompt = character.promptTemplate.includes("{prompt}")
      ? character.promptTemplate.replaceAll("{prompt}", prompt)
      : `${character.promptTemplate} ${prompt}`.trim();
  }
  const negativePrompt = used
    .map((c) => c.negativePrompt)
    .filter((s) => s !== "")
    .join(", ");
  const referenceAssets = [...new Set(used.flatMap((c) => c.referenceAssets))];
  const characterFingerprint = hashJson({
    characters: used.map((c) => ({
      id: c.id,
      name: c.name,
      referenceAssets: [...c.referenceAssets],
      promptTemplate: c.promptTemplate,
      negativePrompt: c.negativePrompt,
    })),
  });
  return ok({ prompt, negativePrompt, referenceAssets, characters: used, characterFingerprint });
}

/** 提示词哈希：关键帧审批绑定它，提示词/角色变化即旧审批失效。 */
export const generationPromptHash = (composed: ComposedPrompt): AssetHash =>
  hashJson({
    prompt: composed.prompt,
    negativePrompt: composed.negativePrompt,
    referenceAssets: [...composed.referenceAssets],
    characterFingerprint: composed.characterFingerprint,
  });

/**
 * 生成组划分：同 groupId 场景共享一次履约（无 groupId 自成一组）。
 * 组内规格不一致（prompt/kind/characterIds/keyframe 不同）当场拒绝——
 * 同组两份规格会让"共享哪次履约"不可判定，非法状态不进履约管线。
 * 返回组首场景 id → 成员场景（保持场景序）。
 */
export function generationGroups(
  scenes: readonly Scene[],
): Result<ReadonlyMap<string, readonly Scene[]>> {
  const groups = new Map<string, Scene[]>();
  for (const scene of scenes) {
    if (!scene.generation) continue;
    const key = scene.generation.groupId ?? scene.id;
    const members = groups.get(key) ?? [];
    const leader = members[0];
    if (leader?.generation) {
      const a = leader.generation;
      const b = scene.generation;
      if (
        a.prompt !== b.prompt || a.kind !== b.kind || a.keyframe !== b.keyframe ||
        a.characterIds.join("\n") !== b.characterIds.join("\n")
      ) {
        return err({
          kind: "validation",
          message:
            `生成组 ${key} 规格不一致：场景 ${leader.id} 与 ${scene.id} 的 ` +
            `prompt/kind/characterIds/keyframe 必须相同（同组共享一次履约）`,
        });
      }
    }
    members.push(scene);
    groups.set(key, members);
  }
  return ok(groups);
}

/** 场景所属生成组总时长（请求单时长口径：一镜头多句生成整段）。 */
export function generationGroupDurationTicks(
  scenes: readonly Scene[],
  scene: Scene,
): Result<number> {
  const groups = generationGroups(scenes);
  if (!groups.ok) return groups;
  const key = scene.generation?.groupId ?? scene.id;
  const members = groups.value.get(key) ?? [scene];
  return ok(members.reduce((sum, s) => sum + s.durationTicks, 0));
}

/**
 * 生成动作缓存键：只含该场景生成输入（合成提示词/角色指纹/组时长/画布/
 * Provider/关键帧）。改角色意见只改引用它的场景键——增量失效范围判据；
 * 改组内任一句时长改组时长，同组键全变、组外不动。
 */
export function generationActionKeys(
  state: ProjectState,
  providerId: string,
): Result<ReadonlyMap<string, AssetHash>> {
  const scenes = projectScenes(state);
  if (!scenes.ok) return scenes;
  const characters = projectCharacters(state);
  if (!characters.ok) return characters;
  const groups = generationGroups(scenes.value);
  if (!groups.ok) return groups;
  const keys = new Map<string, AssetHash>();
  for (const scene of scenes.value) {
    if (!scene.generation) continue;
    const composed = composeGenerationPrompt(scene, characters.value);
    if (!composed.ok) return composed;
    const groupKey = scene.generation.groupId ?? scene.id;
    const groupDuration = (groups.value.get(groupKey) ?? [scene])
      .reduce((sum, s) => sum + s.durationTicks, 0);
    keys.set(
      scene.id,
      hashJson({
        sceneId: scene.id,
        groupId: scene.generation.groupId ?? null,
        promptHash: generationPromptHash(composed.value),
        kind: scene.generation.kind,
        durationTicks: groupDuration,
        canvas: { width: state.meta.canvas.width, height: state.meta.canvas.height },
        providerId,
        keyframeAsset: scene.keyframeAsset ?? null,
        seed: state.meta.seed,
      }),
    );
  }
  return ok(keys);
}

/** 场景实际引用素材的一条引用（渲染权利门/QA 出处项的判定集来源）。 */
export interface AssetReference {
  readonly hash: AssetHash;
  readonly sceneId: string;
  readonly role: "visual" | "narration" | "keyframe" | "character-reference" | "music";
}

/**
 * 收集场景实际引用素材集：visualAsset / narrationAsset / keyframeAsset
 * + 被引用角色的参考素材。登记表里有但场景没引用的素材不进判定集
 * （不误杀），场景引用但未登记的素材在此如实出现、由渲染门拒绝。
 * 角色引用不存在直接报错，不静默跳过。
 */
export function collectReferencedAssets(
  state: ProjectState,
  scenes: readonly Scene[],
): Result<readonly AssetReference[]> {
  const characters = projectCharacters(state);
  if (!characters.ok) return characters;
  const byId = new Map(characters.value.map((c) => [c.id, c]));
  const out: AssetReference[] = [];
  const seen = new Set<string>();
  const push = (hash: AssetHash, sceneId: string, role: AssetReference["role"]): void => {
    const key = `${sceneId}:${role}:${hash}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ hash, sceneId, role });
  };
  for (const scene of scenes) {
    if (scene.visualAsset) push(scene.visualAsset, scene.id, "visual");
    if (scene.narrationAsset) push(scene.narrationAsset, scene.id, "narration");
    if (scene.keyframeAsset) push(scene.keyframeAsset, scene.id, "keyframe");
    for (const characterId of scene.generation?.characterIds ?? []) {
      const character = byId.get(characterId);
      if (!character) {
        return err({
          kind: "not-found",
          message: `角色不存在: ${characterId}（场景 ${scene.id} 引用）`,
        });
      }
      for (const ref of character.referenceAssets) {
        push(ref, scene.id, "character-reference");
      }
    }
  }
  const musicTrack = projectMusicTrack(state);
  if (!musicTrack.ok) return musicTrack;
  if (musicTrack.value) push(musicTrack.value.assetHash, "(music-track)", "music");
  return ok(out);
}

/** 已审批关键帧意见（`keyframes` 意见，经提案审批+应用后才出现）。 */
export interface ApprovedKeyframe {
  readonly sceneId: string;
  readonly assetHash: AssetHash;
  readonly requestId: string;
  readonly promptHash: AssetHash;
}
export function projectKeyframes(
  state: ProjectState,
): Result<ReadonlyMap<string, ApprovedKeyframe>> {
  const raw = state.resolved["keyframes"];
  if (raw === undefined) return ok(new Map());
  const record = asRecord(raw);
  if (!record) return err({ kind: "validation", message: "keyframes 意见必须是对象" });
  const out = new Map<string, ApprovedKeyframe>();
  for (const [sceneId, item] of Object.entries(record)) {
    const r = asRecord(item);
    if (!r || typeof r["requestId"] !== "string") {
      return err({ kind: "validation", message: `keyframes.${sceneId} 形状不合法` });
    }
    const assetHash = parseAssetHash(r["assetHash"]);
    if (!assetHash.ok) return assetHash;
    const promptHash = parseAssetHash(r["promptHash"]);
    if (!promptHash.ok) return promptHash;
    out.set(sceneId, {
      sceneId,
      assetHash: assetHash.value,
      requestId: r["requestId"] as string,
      promptHash: promptHash.value,
    });
  }
  return ok(out);
}

/**
 * 关键帧门：scene.generation.keyframe=true 时，visual 请求必须有与
 * 当前合成提示词哈希匹配的已审批关键帧。未批/提示词已变 → 冲突拒绝
 * 并给出路，不静默放行。
 */
export function checkKeyframeGate(
  state: ProjectState,
  scene: Scene,
  composed: ComposedPrompt,
): Result<ApprovedKeyframe | null> {
  if (!scene.generation?.keyframe) return ok(null);
  const keyframes = projectKeyframes(state);
  if (!keyframes.ok) return keyframes;
  // 生成组共享关键帧审批：组内任一成员名下的已批关键帧（提示词哈希
  // 匹配）即放行全组——审批绑的是提示词，不是某一句对白。
  let approved = keyframes.value.get(scene.id);
  if (!approved && scene.generation.groupId) {
    const scenes = projectScenes(state);
    if (!scenes.ok) return scenes;
    const groups = generationGroups(scenes.value);
    if (!groups.ok) return groups;
    for (const member of groups.value.get(scene.generation.groupId) ?? []) {
      const candidate = keyframes.value.get(member.id);
      if (candidate && candidate.promptHash === generationPromptHash(composed)) {
        approved = candidate;
        break;
      }
    }
  }
  if (!approved) {
    return err({
      kind: "conflict",
      message:
        `场景 ${scene.id} 关键帧未审批：先 generation_request(stage=keyframe) 履约，` +
        `再 keyframe_propose → approve → apply 后才放行生成请求`,
    });
  }
  if (approved.promptHash !== generationPromptHash(composed)) {
    return err({
      kind: "conflict",
      message:
        `场景 ${scene.id} 提示词/角色已变化，旧关键帧审批失效：` +
        `重新请求关键帧并审批，或改回原提示词`,
    });
  }
  return ok(approved);
}

// ---- 请求单与履约状态机 ----
export interface GenerationRequest {
  readonly id: string;
  readonly sceneId: string;
  readonly stage: GenerationStage;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly promptHash: AssetHash;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly referenceAssets: readonly AssetHash[];
  readonly characterIds: readonly string[];
  readonly characterFingerprint: AssetHash;
  /** 已审批关键帧（visual 阶段携带，生成以它为首帧参考）。 */
  readonly keyframeAsset?: AssetHash;
  /** 种子尽力而为：生成 Provider 可忽略，结果靠哈希冻结。 */
  readonly seed: string;
  readonly providerId: string;
  readonly fulfillment: FulfillmentKind;
  readonly estimate: CostVector;
  readonly baseRevision: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface GenerationDelivery {
  readonly assetHash: AssetHash;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly provenance: Provenance;
  readonly deliveredBy: string;
  readonly deliveredAtMs: number;
  readonly idempotencyKey: string;
}

export type FulfillmentRecord =
  | { readonly status: "requested"; readonly request: GenerationRequest }
  | {
      readonly status: "fulfilled";
      readonly request: GenerationRequest;
      readonly delivery: GenerationDelivery;
    }
  | {
      readonly status: "rejected";
      readonly request: GenerationRequest;
      readonly reason: string;
      readonly rejectedBy: string;
      readonly rejectedAtMs: number;
    }
  | {
      readonly status: "expired";
      readonly request: GenerationRequest;
      readonly expiredAtMs: number;
    }
  | {
      readonly status: "cancelled";
      readonly request: GenerationRequest;
      readonly reason: string;
      readonly cancelledBy: string;
      readonly cancelledAtMs: number;
    };
export type FulfillmentStatus = FulfillmentRecord["status"];

const illegal = (record: FulfillmentRecord, action: string): Result<never> =>
  err({
    kind: "conflict",
    message: `履约单 ${record.request.id} 状态 ${record.status} 不可${action}（终态不可再转移）`,
  });

export function fulfillRecord(
  record: FulfillmentRecord,
  delivery: GenerationDelivery,
): Result<FulfillmentRecord> {
  if (record.status === "fulfilled") {
    // 幂等交付：同键同素材返回原记录；异素材冲突，不重复记账由调用方凭此判定。
    if (
      record.delivery.idempotencyKey === delivery.idempotencyKey &&
      record.delivery.assetHash === delivery.assetHash
    ) {
      return ok(record);
    }
    return err({
      kind: "conflict",
      message: `履约单 ${record.request.id} 已交付素材 ${record.delivery.assetHash}，拒绝重复交付不同素材`,
    });
  }
  if (record.status !== "requested") return illegal(record, "交付");
  if (delivery.deliveredAtMs > record.request.expiresAtMs) {
    return err({
      kind: "conflict",
      message: `履约单 ${record.request.id} 已过期（expiresAtMs=${record.request.expiresAtMs}），交付被拒绝；请重新发请求单`,
    });
  }
  return ok({ status: "fulfilled", request: record.request, delivery });
}

export function rejectRecord(
  record: FulfillmentRecord,
  reason: string,
  rejectedBy: string,
  rejectedAtMs: number,
): Result<FulfillmentRecord> {
  if (record.status !== "requested") return illegal(record, "拒绝");
  return ok({ status: "rejected", request: record.request, reason, rejectedBy, rejectedAtMs });
}

export function cancelRecord(
  record: FulfillmentRecord,
  reason: string,
  cancelledBy: string,
  cancelledAtMs: number,
): Result<FulfillmentRecord> {
  if (record.status !== "requested") return illegal(record, "取消");
  return ok({ status: "cancelled", request: record.request, reason, cancelledBy, cancelledAtMs });
}

/** 超时转移：未到期原样返回（幂等扫过期），已终态原样返回。 */
export function expireRecord(record: FulfillmentRecord, nowMs: number): FulfillmentRecord {
  if (record.status === "requested" && nowMs > record.request.expiresAtMs) {
    return { status: "expired", request: record.request, expiredAtMs: nowMs };
  }
  return record;
}

// ---- 跨边界解析（落盘 fulfillments.json 读回校验）----
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v);
const isCost = (v: unknown): v is CostVector => {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (["currencyMinor", "quotaUnits", "wallClockMs"] as const).every(
    (k) => isInt(r[k]) && (r[k] as number) >= 0,
  );
};

function parseRequest(raw: unknown): Result<GenerationRequest> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "生成请求单必须是对象" });
  }
  const r = raw as Record<string, unknown>;
  const bad = (f: string): Result<GenerationRequest> =>
    err({ kind: "validation", message: `生成请求单字段不合法: ${f}` });
  for (const f of ["id", "sceneId", "prompt", "seed", "providerId"] as const) {
    if (typeof r[f] !== "string" || r[f] === "") return bad(f);
  }
  if (r["stage"] !== "keyframe" && r["stage"] !== "visual") return bad("stage");
  if (r["mediaKind"] !== "image" && r["mediaKind"] !== "generated-video") return bad("mediaKind");
  if (!["automatic-api", "chat-mediated", "manual-upload"].includes(r["fulfillment"] as string)) {
    return bad("fulfillment");
  }
  if (typeof r["negativePrompt"] !== "string") return bad("negativePrompt");
  for (const f of ["durationTicks", "width", "height", "baseRevision", "createdAtMs", "expiresAtMs"] as const) {
    if (!isInt(r[f])) return bad(f);
  }
  if (!Array.isArray(r["referenceAssets"]) || !Array.isArray(r["characterIds"])) {
    return bad("referenceAssets/characterIds");
  }
  const refs: AssetHash[] = [];
  for (const ref of r["referenceAssets"] as unknown[]) {
    const hash = parseAssetHash(ref);
    if (!hash.ok) return hash;
    refs.push(hash.value);
  }
  if (!(r["characterIds"] as unknown[]).every((c) => typeof c === "string")) {
    return bad("characterIds");
  }
  const promptHash = parseAssetHash(r["promptHash"]);
  if (!promptHash.ok) return promptHash;
  const fingerprint = parseAssetHash(r["characterFingerprint"]);
  if (!fingerprint.ok) return fingerprint;
  if (!isCost(r["estimate"])) return bad("estimate");
  let keyframeAsset: AssetHash | undefined;
  if (r["keyframeAsset"] !== undefined) {
    const hash = parseAssetHash(r["keyframeAsset"]);
    if (!hash.ok) return hash;
    keyframeAsset = hash.value;
  }
  return ok({
    id: r["id"] as string,
    sceneId: r["sceneId"] as string,
    stage: r["stage"] as GenerationStage,
    mediaKind: r["mediaKind"] as GenerationMediaKind,
    prompt: r["prompt"] as string,
    negativePrompt: r["negativePrompt"] as string,
    promptHash: promptHash.value,
    durationTicks: r["durationTicks"] as number,
    width: r["width"] as number,
    height: r["height"] as number,
    referenceAssets: refs,
    characterIds: [...(r["characterIds"] as string[])],
    characterFingerprint: fingerprint.value,
    ...(keyframeAsset ? { keyframeAsset } : {}),
    seed: r["seed"] as string,
    providerId: r["providerId"] as string,
    fulfillment: r["fulfillment"] as FulfillmentKind,
    estimate: r["estimate"] as CostVector,
    baseRevision: r["baseRevision"] as number,
    createdAtMs: r["createdAtMs"] as number,
    expiresAtMs: r["expiresAtMs"] as number,
  });
}

export function parseFulfillmentRecord(raw: unknown): Result<FulfillmentRecord> {
  if (typeof raw !== "object" || raw === null) {
    return err({ kind: "validation", message: "履约记录必须是对象" });
  }
  const r = raw as Record<string, unknown>;
  const request = parseRequest(r["request"]);
  if (!request.ok) return request;
  const bad = (f: string): Result<FulfillmentRecord> =>
    err({ kind: "validation", message: `履约记录字段不合法: ${f}` });
  switch (r["status"]) {
    case "requested":
      return ok({ status: "requested", request: request.value });
    case "expired":
      return isInt(r["expiredAtMs"])
        ? ok({ status: "expired", request: request.value, expiredAtMs: r["expiredAtMs"] })
        : bad("expiredAtMs");
    case "rejected":
      return typeof r["reason"] === "string" && typeof r["rejectedBy"] === "string" &&
          isInt(r["rejectedAtMs"])
        ? ok({
            status: "rejected", request: request.value, reason: r["reason"],
            rejectedBy: r["rejectedBy"], rejectedAtMs: r["rejectedAtMs"],
          })
        : bad("rejected");
    case "cancelled":
      return typeof r["reason"] === "string" && typeof r["cancelledBy"] === "string" &&
          isInt(r["cancelledAtMs"])
        ? ok({
            status: "cancelled", request: request.value, reason: r["reason"],
            cancelledBy: r["cancelledBy"], cancelledAtMs: r["cancelledAtMs"],
          })
        : bad("cancelled");
    case "fulfilled": {
      const d = r["delivery"] as Record<string, unknown> | undefined;
      if (
        !d || typeof d["mediaType"] !== "string" || !isInt(d["byteLength"]) ||
        typeof d["deliveredBy"] !== "string" || !isInt(d["deliveredAtMs"]) ||
        typeof d["idempotencyKey"] !== "string" ||
        typeof d["provenance"] !== "object" || d["provenance"] === null
      ) {
        return bad("delivery");
      }
      const assetHash = parseAssetHash(d["assetHash"]);
      if (!assetHash.ok) return assetHash;
      const provenance = d["provenance"] as Provenance;
      if (
        typeof provenance.source !== "string" || provenance.source.trim() === "" ||
        typeof provenance.license !== "string" || provenance.license.trim() === "" ||
        !isAssetRights(provenance.rights) || !isCost(provenance.cost)
      ) {
        return bad("delivery.provenance");
      }
      return ok({
        status: "fulfilled",
        request: request.value,
        delivery: {
          assetHash: assetHash.value,
          mediaType: d["mediaType"] as string,
          byteLength: d["byteLength"] as number,
          provenance,
          deliveredBy: d["deliveredBy"] as string,
          deliveredAtMs: d["deliveredAtMs"] as number,
          idempotencyKey: d["idempotencyKey"] as string,
        },
      });
    }
    default:
      return bad("status");
  }
}
