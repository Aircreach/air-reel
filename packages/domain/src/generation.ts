// generation：生成请求单、履约状态机、角色一致性、关键帧双锚门
// （ADR-015/025）、结构化订单/回报（ADR-026）。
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
import {
  parseActionCue,
  parseShotQuality,
  type ActionCue,
  type ShotQuality,
} from "./quality.js";
import type { ProjectState } from "./command.js";
import { parseBeatMap, projectMusicTrack, type BeatMap } from "./music-clock.js";
import {
  DEFAULT_TAKES_PER_SHOT,
  flattenScript,
  parseScriptIr,
  type FlatShot,
  type ScriptIr,
} from "./script-ir.js";
import { projectScenes, type Scene } from "./projection.js";
import {
  parseReferenceSet,
  referenceSetHashes,
  type ReferenceSet,
} from "./bible.js";
import {
  DEFAULT_HANDLE_TICKS,
  isSeedControl,
  parseFailureClass,
  retryDecision,
  type FailureClass,
  type SeedControl,
} from "./mechanisms.js";

export type GenerationStage = "keyframe" | "visual";
export type GenerationMediaKind = "image" | "generated-video";
export type FulfillmentKind = "automatic-api" | "chat-mediated" | "manual-upload";
/** 关键帧锚角色（ADR-025）：每镜首/尾双单，成对审批。 */
export type KeyframeAnchorRole = "first-frame" | "last-frame";
/** 订单参考素材角色：普通参考（角色/风格）或首尾锚帧。 */
export type ReferenceAssetRole = "reference" | "pose" | "motion" | KeyframeAnchorRole;
export interface RoleReferenceAsset {
  readonly hash: AssetHash;
  readonly role: ReferenceAssetRole;
}
/** visual 订单锚模式：双锚插值 / 降级首帧（通道不支持首尾帧）/
 * 无锚（未声明关键帧）。降级必须明示，不假装（ADR-025）。 */
export type AnchorMode = "first-last" | "first-only-degraded" | "none";

/** 角色/风格参考（意见层 `characters` 实体）：参考素材 + 模板 + 负面约束。 */
export interface CharacterProfile {
  readonly id: string;
  readonly name: string;
  readonly referenceSet: ReferenceSet;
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
      !Array.isArray(r["referenceSet"]) ||
      typeof r["promptTemplate"] !== "string" ||
      typeof r["negativePrompt"] !== "string"
    ) {
      return err({ kind: "validation", message: `characters[${i}] 形状不合法` });
    }
    const parsedRefs = parseReferenceSet(r["referenceSet"], `characters[${i}]`, r);
    if (!parsedRefs.ok) return parsedRefs;
    const refs = parsedRefs.value;
    if (
      (r["voice"] !== undefined && (typeof r["voice"] !== "string" || r["voice"] === "")) ||
      (r["rate"] !== undefined && (typeof r["rate"] !== "string" || r["rate"] === ""))
    ) {
      return err({ kind: "validation", message: `characters[${i}].voice/rate 必须是非空字符串` });
    }
    out.push({
      id: r["id"] as string,
      name: r["name"] as string,
      referenceSet: refs,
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
  const referenceAssets = [...new Set(used.flatMap((c) => referenceSetHashes(c.referenceSet)))];
  const characterFingerprint = hashJson({
    characters: used.map((c) => ({
      id: c.id,
      name: c.name,
      referenceSet: c.referenceSet.map((e) => ({ ...e })),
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
        lastKeyframeAsset: scene.lastKeyframeAsset ?? null,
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
  readonly role: "visual" | "narration" | "keyframe" | "last-keyframe" | "character-reference" | "music";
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
    if (scene.lastKeyframeAsset) push(scene.lastKeyframeAsset, scene.id, "last-keyframe");
    for (const characterId of scene.generation?.characterIds ?? []) {
      const character = byId.get(characterId);
      if (!character) {
        return err({
          kind: "not-found",
          message: `角色不存在: ${characterId}（场景 ${scene.id} 引用）`,
        });
      }
      for (const ref of referenceSetHashes(character.referenceSet)) {
        push(ref, scene.id, "character-reference");
      }
    }
  }
  const musicTrack = projectMusicTrack(state);
  if (!musicTrack.ok) return musicTrack;
  if (musicTrack.value) push(musicTrack.value.assetHash, "(music-track)", "music");
  return ok(out);
}

/** 已审批关键帧锚（首/尾之一）：素材+来源单+绑定提示词哈希。 */
export interface ApprovedKeyframeAnchor {
  readonly assetHash: AssetHash;
  readonly requestId: string;
  readonly promptHash: AssetHash;
}
/** 已审批关键帧双锚（`keyframes` 意见，ADR-025）：首尾成对，
 * 经提案审批+应用后才出现；单张旧形解析期拒绝。 */
export interface ApprovedKeyframePair {
  readonly sceneId: string;
  readonly first: ApprovedKeyframeAnchor;
  readonly last: ApprovedKeyframeAnchor;
}
export function projectKeyframes(
  state: ProjectState,
): Result<ReadonlyMap<string, ApprovedKeyframePair>> {
  const raw = state.resolved["keyframes"];
  if (raw === undefined) return ok(new Map());
  const record = asRecord(raw);
  if (!record) return err({ kind: "validation", message: "keyframes 意见必须是对象" });
  const parseAnchor = (
    item: JsonValue | undefined, where: string,
  ): Result<ApprovedKeyframeAnchor> => {
    const r = asRecord(item);
    if (!r || typeof r["requestId"] !== "string" || r["requestId"] === "") {
      return err({
        kind: "validation",
        message: `${where} 形状不合法（首尾双锚 {first,last}，单张关键帧旧形已删除，ADR-025）`,
      });
    }
    const assetHash = parseAssetHash(r["assetHash"]);
    if (!assetHash.ok) return assetHash;
    const promptHash = parseAssetHash(r["promptHash"]);
    if (!promptHash.ok) return promptHash;
    return ok({
      assetHash: assetHash.value,
      requestId: r["requestId"] as string,
      promptHash: promptHash.value,
    });
  };
  const out = new Map<string, ApprovedKeyframePair>();
  for (const [sceneId, item] of Object.entries(record)) {
    const r = asRecord(item);
    if (!r) {
      return err({ kind: "validation", message: `keyframes.${sceneId} 形状不合法` });
    }
    const first = parseAnchor(r["first"], `keyframes.${sceneId}.first`);
    if (!first.ok) return first;
    const last = parseAnchor(r["last"], `keyframes.${sceneId}.last`);
    if (!last.ok) return last;
    out.set(sceneId, { sceneId, first: first.value, last: last.value });
  }
  return ok(out);
}

/**
 * 关键帧双锚门（ADR-025）：scene.generation.keyframe=true 时，
 * visual 请求必须有首尾双锚齐全、且与当前合成提示词哈希匹配的
 * 已审批关键帧对。未批/缺锚/提示词已变 → 冲突拒绝并给出路。
 */
export function checkKeyframeGate(
  state: ProjectState,
  scene: Scene,
  composed: ComposedPrompt,
): Result<ApprovedKeyframePair | null> {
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
      if (candidate &&
          candidate.first.promptHash === generationPromptHash(composed) &&
          candidate.last.promptHash === generationPromptHash(composed)) {
        approved = candidate;
        break;
      }
    }
  }
  if (!approved) {
    return err({
      kind: "conflict",
      message:
        `场景 ${scene.id} 关键帧双锚未审批：先 generation_request(stage=keyframe, ` +
        `anchorRole=first-frame 与 last-frame 双单) 履约，再 keyframe_propose 双单成对 ` +
        `→ approve → apply 后才放行生成请求`,
    });
  }
  if (approved.first.promptHash !== generationPromptHash(composed) ||
      approved.last.promptHash !== generationPromptHash(composed)) {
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
  /** 镜头 id（生成组 id 或场景 id）：takes/QA/验证镜判定键。 */
  readonly shotId: string;
  readonly stage: GenerationStage;
  /** visual 候选位（0 起，< takesPerShot）；keyframe 为 null。 */
  readonly candidateIndex: number | null;
  /** keyframe 双单锚角色；visual 为 null。 */
  readonly anchorRole: KeyframeAnchorRole | null;
  /** 本单是否为验证镜 visual（ADR-024 放行判定）。 */
  readonly verification: boolean;
  readonly mediaKind: GenerationMediaKind;
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly promptHash: AssetHash;
  /** 结构化订单（ADR-026）：动作节拍表（无 cues 为空表）。 */
  readonly cues: readonly ActionCue[];
  /** 结构化订单：质感规格（剧本意见查不到本镜时 null，不编造）。 */
  readonly quality: ShotQuality | null;
  /** 结构化订单：音乐 beat map（ADR-027；null=无 beatMap 回退
   * 均匀网格，未对齐乐句/重音，明示不假装）。 */
  readonly beatMap: BeatMap | null;
  /** 结构化订单：项目预算快照（无预算意见时 null）。 */
  readonly budget: CostVector | null;
  /** 结构化订单：发单幂等键（与工具面 idempotencyKey 同值）。 */
  readonly idempotencyKey: string;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  /** 角色化参考素材：普通参考 + 首尾锚（降级时尾锚不在此表，
   * 哈希仍在 anchors 留痕）。 */
  readonly referenceAssets: readonly RoleReferenceAsset[];
  readonly characterIds: readonly string[];
  readonly characterFingerprint: AssetHash;
  /** 已审批首尾双锚哈希（visual 且 keyframe=true 时非 null）。 */
  readonly anchors: {
    readonly first: AssetHash;
    readonly last: AssetHash;
  } | null;
  readonly anchorMode: AnchorMode;
  /** 降级/能力未声明说明（anchorMode 非 first-last 或聊天中介
   * 未声明能力时明示；无降级为 null）。 */
  readonly degradationNote: string | null;
  /** 请求种子声明（ADR-030）：seedControl=none 时仅留痕不承诺。 */
  readonly seed: string;
  readonly seedControl: SeedControl;
  /** handle 余量 tick（ADR-030）：生成时长含前后余量供救场裁剪。 */
  readonly handleTicks: { readonly before: number; readonly after: number };
  readonly providerId: string;
  readonly fulfillment: FulfillmentKind;
  readonly estimate: CostVector;
  readonly baseRevision: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  /** 串行生成队列（ADR-031）：仅 chat-mediated 入队；其余通道恒
   * 0/null。attempts=已失败重试次数，nextAttemptAtMs=退避到期，
   * claimedBy 非 null=已被适配层领取正在生成（全局至多一单）。 */
  readonly queueAttempts: number;
  readonly queueNextAttemptAtMs: number;
  readonly queueClaimedBy: string | null;
  readonly queueClaimedAtMs: number | null;
  readonly queueLastFailure: FailureClass | null;
}

export interface GenerationDelivery {
  readonly assetHash: AssetHash;
  readonly mediaType: string;
  readonly byteLength: number;
  /** 结构化回报（ADR-026）：实际使用提示词（润色后用词，
   * provenance.prompt 同值；订单提示词以 promptHash 留痕）。 */
  readonly actualPrompt: string;
  /** 回报：是否实际使用尾帧锚（降级/未用如实 false）。 */
  readonly firstLastFrameUsed: boolean;
  /** 实际种子（ADR-030）：通道无 seed 明示 null，不编造复现。 */
  readonly actualSeed: string | null;
  /** 自由文本创作说明/自检叙述（不进模型判定）。 */
  readonly note?: string;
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
      readonly failure: FailureClass;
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
  failure: FailureClass,
  rejectedBy: string,
  rejectedAtMs: number,
): Result<FulfillmentRecord> {
  if (record.status !== "requested") return illegal(record, "拒绝");
  return ok({ status: "rejected", request: record.request, failure, reason, rejectedBy, rejectedAtMs });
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
    err({ kind: "validation", message: `生成请求单字段不合法: ${f}（结构化订单形，旧单作废重建，ADR-026）` });
  for (const f of ["id", "sceneId", "shotId", "prompt", "seed", "providerId", "idempotencyKey"] as const) {
    if (typeof r[f] !== "string" || r[f] === "") return bad(f);
  }
  if (r["stage"] !== "keyframe" && r["stage"] !== "visual") return bad("stage");
  if (r["mediaKind"] !== "image" && r["mediaKind"] !== "generated-video") return bad("mediaKind");
  if (!["automatic-api", "chat-mediated", "manual-upload"].includes(r["fulfillment"] as string)) {
    return bad("fulfillment");
  }
  if (typeof r["negativePrompt"] !== "string") return bad("negativePrompt");
  if (typeof r["verification"] !== "boolean") return bad("verification");
  // candidateIndex/anchorRole 与 stage 互斥口径（非法组合不可表示）。
  if (r["stage"] === "visual") {
    if (!isInt(r["candidateIndex"]) || (r["candidateIndex"] as number) < 0) {
      return bad("candidateIndex（visual 须为非负整数候选位）");
    }
    if (r["anchorRole"] !== null) return bad("anchorRole（visual 必须为 null）");
  } else {
    if (r["candidateIndex"] !== null) return bad("candidateIndex（keyframe 必须为 null）");
    if (r["anchorRole"] !== "first-frame" && r["anchorRole"] !== "last-frame") {
      return bad("anchorRole（keyframe 须为 first-frame|last-frame 双单之一）");
    }
    if (r["verification"] !== false) return bad("verification（keyframe 不为验证镜单）");
  }
  for (const f of ["durationTicks", "width", "height", "baseRevision", "createdAtMs", "expiresAtMs"] as const) {
    if (!isInt(r[f])) return bad(f);
  }
  if (!Array.isArray(r["cues"])) return bad("cues（动作节拍表数组）");
  const cues: ActionCue[] = [];
  for (const [i, rawCue] of (r["cues"] as unknown[]).entries()) {
    const cue = parseActionCue(rawCue, `request.cues[${i}]`);
    if (!cue.ok) return cue;
    cues.push(cue.value);
  }
  let quality: ShotQuality | null = null;
  if (r["quality"] !== null) {
    const parsedQuality = parseShotQuality(r["quality"], "request");
    if (!parsedQuality.ok) return parsedQuality;
    quality = parsedQuality.value;
  }
  let beatMap: BeatMap | null = null;
  if (r["beatMap"] !== null) {
    const parsedBeatMap = parseBeatMap(r["beatMap"], "request.beatMap");
    if (!parsedBeatMap.ok) return parsedBeatMap;
    beatMap = parsedBeatMap.value;
  }
  if (r["budget"] !== null && !isCost(r["budget"])) return bad("budget");
  if (!Array.isArray(r["referenceAssets"]) || !Array.isArray(r["characterIds"])) {
    return bad("referenceAssets/characterIds");
  }
  const refs: RoleReferenceAsset[] = [];
  for (const ref of r["referenceAssets"] as unknown[]) {
    if (typeof ref !== "object" || ref === null) return bad("referenceAssets（角色化 {hash,role}）");
    const entry = ref as Record<string, unknown>;
    const hash = parseAssetHash(entry["hash"]);
    if (!hash.ok) return bad("referenceAssets.hash");
    if (!["reference", "pose", "motion", "first-frame", "last-frame"].includes(entry["role"] as string)) {
      return bad("referenceAssets.role");
    }
    refs.push({ hash: hash.value, role: entry["role"] as ReferenceAssetRole });
  }
  if (!(r["characterIds"] as unknown[]).every((c) => typeof c === "string")) {
    return bad("characterIds");
  }
  const promptHash = parseAssetHash(r["promptHash"]);
  if (!promptHash.ok) return promptHash;
  const fingerprint = parseAssetHash(r["characterFingerprint"]);
  if (!fingerprint.ok) return fingerprint;
  if (!isCost(r["estimate"])) return bad("estimate");
  let anchors: GenerationRequest["anchors"] = null;
  if (r["anchors"] !== null) {
    if (typeof r["anchors"] !== "object" || r["anchors"] === null) return bad("anchors");
    const a = r["anchors"] as Record<string, unknown>;
    const first = parseAssetHash(a["first"]);
    if (!first.ok) return bad("anchors.first");
    const last = parseAssetHash(a["last"]);
    if (!last.ok) return bad("anchors.last");
    anchors = { first: first.value, last: last.value };
  }
  if (!["first-last", "first-only-degraded", "none"].includes(r["anchorMode"] as string)) {
    return bad("anchorMode");
  }
  if ((anchors === null) !== (r["anchorMode"] === "none")) {
    return bad("anchors/anchorMode 不一致（有双锚 anchorMode 不得为 none，无锚必须为 none）");
  }
  if (r["degradationNote"] !== null &&
      (typeof r["degradationNote"] !== "string" || r["degradationNote"] === "")) {
    return bad("degradationNote");
  }
  if (!isSeedControl(r["seedControl"])) return bad("seedControl（none|declared|enforced，ADR-030）");
  const handle = r["handleTicks"] as Record<string, unknown> | null;
  if (!handle || typeof handle !== "object" || !isInt(handle["before"]) || !isInt(handle["after"]) ||
      (handle["before"] as number) < 0 || (handle["after"] as number) < 0) {
    return bad("handleTicks{before,after}（救场余量，ADR-030）");
  }
  if (!isInt(r["queueAttempts"]) || (r["queueAttempts"] as number) < 0 ||
      !isInt(r["queueNextAttemptAtMs"]) || (r["queueNextAttemptAtMs"] as number) < 0 ||
      (r["queueClaimedBy"] !== null && (typeof r["queueClaimedBy"] !== "string" || r["queueClaimedBy"] === "")) ||
      (r["queueClaimedAtMs"] !== null && !isInt(r["queueClaimedAtMs"])) ||
      ((r["queueClaimedBy"] === null) !== (r["queueClaimedAtMs"] === null))) {
    return bad("queue*（串行队列字段，ADR-031；旧单作废重建）");
  }
  let queueLastFailure: FailureClass | null = null;
  if (r["queueLastFailure"] !== null) {
    const f = parseFailureClass(r["queueLastFailure"], "request.queueLastFailure");
    if (!f.ok) return f;
    queueLastFailure = f.value;
  }
  if (r["fulfillment"] !== "chat-mediated" &&
      ((r["queueAttempts"] as number) !== 0 || r["queueClaimedBy"] !== null || queueLastFailure !== null)) {
    return bad("queue*（非聊天中介通道不入串行队列）");
  }
  if (r["anchorMode"] === "first-only-degraded" && r["degradationNote"] === null) {
    return bad("degradationNote（降级必须明示说明，不假装）");
  }
  return ok({
    id: r["id"] as string,
    sceneId: r["sceneId"] as string,
    shotId: r["shotId"] as string,
    stage: r["stage"] as GenerationStage,
    candidateIndex: r["candidateIndex"] as number | null,
    anchorRole: r["anchorRole"] as KeyframeAnchorRole | null,
    verification: r["verification"] as boolean,
    mediaKind: r["mediaKind"] as GenerationMediaKind,
    prompt: r["prompt"] as string,
    negativePrompt: r["negativePrompt"] as string,
    promptHash: promptHash.value,
    cues,
    quality,
    beatMap,
    budget: r["budget"] as CostVector | null,
    idempotencyKey: r["idempotencyKey"] as string,
    durationTicks: r["durationTicks"] as number,
    width: r["width"] as number,
    height: r["height"] as number,
    referenceAssets: refs,
    characterIds: [...(r["characterIds"] as string[])],
    characterFingerprint: fingerprint.value,
    anchors,
    anchorMode: r["anchorMode"] as AnchorMode,
    degradationNote: r["degradationNote"] as string | null,
    seed: r["seed"] as string,
    seedControl: r["seedControl"] as SeedControl,
    handleTicks: { before: handle["before"] as number, after: handle["after"] as number },
    providerId: r["providerId"] as string,
    fulfillment: r["fulfillment"] as FulfillmentKind,
    estimate: r["estimate"] as CostVector,
    baseRevision: r["baseRevision"] as number,
    createdAtMs: r["createdAtMs"] as number,
    expiresAtMs: r["expiresAtMs"] as number,
    queueAttempts: r["queueAttempts"] as number,
    queueNextAttemptAtMs: r["queueNextAttemptAtMs"] as number,
    queueClaimedBy: r["queueClaimedBy"] as string | null,
    queueClaimedAtMs: r["queueClaimedAtMs"] as number | null,
    queueLastFailure,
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
    case "rejected": {
      const failure = parseFailureClass(r["failure"], "rejected.failure");
      if (!failure.ok) return failure;
      return typeof r["reason"] === "string" && typeof r["rejectedBy"] === "string" &&
          isInt(r["rejectedAtMs"])
        ? ok({
            status: "rejected", request: request.value, failure: failure.value,
            reason: r["reason"],
            rejectedBy: r["rejectedBy"], rejectedAtMs: r["rejectedAtMs"],
          })
        : bad("rejected");
    }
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
        typeof d["actualPrompt"] !== "string" || d["actualPrompt"] === "" ||
        typeof d["firstLastFrameUsed"] !== "boolean" ||
        (d["actualSeed"] !== null && typeof d["actualSeed"] !== "string") ||
        (d["note"] !== undefined && typeof d["note"] !== "string") ||
        typeof d["deliveredBy"] !== "string" || !isInt(d["deliveredAtMs"]) ||
        typeof d["idempotencyKey"] !== "string" ||
        typeof d["provenance"] !== "object" || d["provenance"] === null
      ) {
        return bad("delivery（结构化回报形，旧交付作废重建，ADR-026）");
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
          actualPrompt: d["actualPrompt"] as string,
          firstLastFrameUsed: d["firstLastFrameUsed"] as boolean,
          actualSeed: d["actualSeed"] as string | null,
          ...(d["note"] !== undefined ? { note: d["note"] as string } : {}),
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

// ---- 生成计划意见（ADR-024）：验证镜/takesPerShot 随项目落盘，
// resume/渲染门/发单门凭此判定，不靠配方内存。scriptIr 意见为
// 镜头结构真相（cues/quality/姿态），订单结构化字段由此派生。
export interface GenerationPlan {
  readonly verificationShotId?: string;
  readonly takesPerShot: number;
}
export function projectGenerationPlan(
  state: ProjectState,
): Result<GenerationPlan> {
  const raw = state.resolved["generationPlan"];
  if (raw === undefined) {
    // 无计划意见的旧/手工项目：默认候选数、无验证镜（不编造）。
    return ok({ takesPerShot: DEFAULT_TAKES_PER_SHOT });
  }
  const r = asRecord(raw);
  if (!r || !isInt(r["takesPerShot"]) ||
      (r["takesPerShot"] as number) < 1 || (r["takesPerShot"] as number) > 10 ||
      (r["verificationShotId"] !== undefined &&
        (typeof r["verificationShotId"] !== "string" || r["verificationShotId"] === ""))) {
    return err({ kind: "validation", message: "generationPlan 意见形状不合法" });
  }
  return ok({
    ...(r["verificationShotId"] !== undefined
      ? { verificationShotId: r["verificationShotId"] as string }
      : {}),
    takesPerShot: r["takesPerShot"] as number,
  });
}
/** 项目意见 scriptIr → ScriptIr（无意见 null；形状坏报错不忽略）。 */
export function projectScriptIrOpinion(
  state: ProjectState,
): Result<ScriptIr | null> {
  const raw = state.resolved["scriptIr"];
  if (raw === undefined) return ok(null);
  const parsed = parseScriptIr(raw);
  return parsed.ok ? ok(parsed.value) : parsed;
}
/** 按 shotId 查扁平镜头（订单 cues/quality/姿态派生源）。 */
export function findFlatShot(
  script: ScriptIr | null,
  shotId: string,
): FlatShot | null {
  if (!script) return null;
  return flattenScript(script).find((f) => f.shot.id === shotId) ?? null;
}

// ---- 串行生成队列（ADR-031）：聊天中介一次只发一个 ----
// 【炫技标注】队列状态全由请求单字段派生（无第二份队列真相落盘），
// 消灭「队列表与履约单不一致」；FIFO 队头阻塞使退避不被后来单插队
// 绕过配额节奏。适配层协议：claim_next 领取队头→生成→deliver 或
// report_failure；未领取不得生成，领取后至多一单 in-flight。
export type GenerationQueueState = "in-flight" | "backing-off" | "dispatchable" | "queued";
export interface GenerationQueueEntry {
  readonly record: FulfillmentRecord;
  readonly position: number;
  readonly state: GenerationQueueState;
  readonly waitMs: number;
}
export function generationQueue(
  records: readonly FulfillmentRecord[],
  nowMs: number,
  maxConcurrency = 1,
): readonly GenerationQueueEntry[] {
  const pending = records
    .filter((r) => r.status === "requested" && r.request.fulfillment === "chat-mediated")
    .sort((a, b) => a.request.createdAtMs - b.request.createdAtMs ||
      a.request.id.localeCompare(b.request.id));
  const inFlightCount = pending.filter((r) => r.request.queueClaimedBy !== null).length;
  const inFlight = inFlightCount >= Math.max(1, maxConcurrency);
  return pending.map((record, position) => {
    if (record.request.queueClaimedBy !== null) {
      return { record, position, state: "in-flight" as const, waitMs: 0 };
    }
    if (inFlight || position >= Math.max(1, maxConcurrency)) {
      return { record, position, state: "queued" as const, waitMs: 0 };
    }
    const waitMs = Math.max(0, record.request.queueNextAttemptAtMs - nowMs);
    return {
      record, position,
      state: waitMs > 0 ? "backing-off" as const : "dispatchable" as const,
      waitMs,
    };
  });
}
/** 领取队头（唯一可发单）；空队 claimed=null，忙/退避冲突拒绝。 */
export function claimNextGeneration(
  records: readonly FulfillmentRecord[],
  claimedBy: string,
  nowMs: number,
): Result<{ readonly records: readonly FulfillmentRecord[]; readonly claimed: FulfillmentRecord | null }> {
  const queue = generationQueue(records, nowMs);
  const head = queue[0];
  if (!head) return ok({ records, claimed: null });
  if (head.state === "in-flight") {
    return err({ kind: "conflict", message: `生成队列忙：单 ${head.record.request.id} 已被 ${head.record.request.queueClaimedBy} 领取，一次只发一个，等其交付/报失败后再 claim_next` });
  }
  if (head.state === "backing-off") {
    return err({ kind: "conflict", message: `生成队列退避中：队头单 ${head.record.request.id} 第 ${head.record.request.queueAttempts} 次失败后退避，还需等 ${head.waitMs}ms（503 不立即重试）` });
  }
  const claimed: FulfillmentRecord = {
    status: "requested",
    request: { ...head.record.request, queueClaimedBy: claimedBy, queueClaimedAtMs: nowMs },
  };
  return ok({
    records: records.map((r) => (r.request.id === claimed.request.id ? claimed : r)),
    claimed,
  });
}
/**
 * 回报生成失败：transport/quota 按重试策略退避回队头（attempts+1、
 * nextAttemptAtMs=now+指数退避、释放领取）；超上限或不可重试类
 * （policy/quality/continuity/unknown）转 rejected 终态上报人。
 */
export function reportGenerationFailure(
  record: FulfillmentRecord,
  failure: FailureClass,
  reportedBy: string,
  nowMs: number,
): Result<{ readonly record: FulfillmentRecord; readonly action: string; readonly delayMs: number }> {
  if (record.status !== "requested") return illegal(record, "回报失败");
  if (record.request.fulfillment !== "chat-mediated") {
    return err({ kind: "validation", message: `单 ${record.request.id} 非聊天中介，不入串行队列，用 fulfillment_reject` });
  }
  const decision = retryDecision(failure, record.request.queueAttempts);
  if (decision.action === "retry-backoff" || decision.action === "wait-quota") {
    const delayMs = decision.delayMs > 0
      ? decision.delayMs
      : 5000 * 2 ** record.request.queueAttempts;
    return ok({
      record: {
        status: "requested",
        request: {
          ...record.request,
          queueAttempts: record.request.queueAttempts + 1,
          queueNextAttemptAtMs: nowMs + delayMs,
          queueClaimedBy: null,
          queueClaimedAtMs: null,
          queueLastFailure: failure,
        },
      },
      action: decision.action,
      delayMs,
    });
  }
  const rejected = rejectRecord(record, failure.detail, failure, reportedBy, nowMs);
  if (!rejected.ok) return rejected;
  return ok({ record: rejected.value, action: decision.action, delayMs: 0 });
}
