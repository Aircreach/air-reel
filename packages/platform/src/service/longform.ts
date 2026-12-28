// service/longform：长视频业务工具面（docs/10，ADR-018/024/026）
// ——圣经注册表、剧本 IR 校验、镜头提示词编译、takes 候选挑片门、
// 连续性 QA 记录（takeId 绑定+逐项一致性）。
// 写工具幂等 + 前置 revision 与既有口径一致；模型判定全在 domain
// 纯函数，本模块只做 IO 编排（store/账本），不复制业务规则。
import {
  err,
  hashJson,
  ok,
  parseAssetHash,
  parseCommandId,
  parseLayerId,
  parseProposalId,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  bibleHash,
  bibleInvalidation,
  compileShotPrompt,
  continuityDependents,
  continuityNeedsRetake,
  emptyTakeSet,
  flattenScript,
  isAssetRights,
  judgeTakeSelection,
  missingDynamicQualityItems,
  parseQualityItemStrings,
  parseScriptIr,
  parseBeatMap,
  projectMusicClock,
  projectScriptIrOpinion,
  shotActionCues,
  shotStartBeats,
  validateCuesAgainstBeatMap,
  ticksPerBeat,
  validateContinuityVerdictConsistency,
  type AssetRights,
  type Command,
  parseSeriesBible,
  projectScenes,
  recordTake,
  sceneToOpinionJson,
  selectTake,
  selectedTake,
  subjectHeightWarning,
  zeroCost,
  type ContinuityCheck,
  type Layer,
  type PromptDialect,
  type Proposal,
  type ScriptIr,
  type SeriesBible,
  type Take,
} from "@aircreach/air-reel-domain";
import type { ProposeFn, ServiceContext } from "./shared.js";

const asJson = (v: unknown): JsonValue => JSON.parse(JSON.stringify(v)) as JsonValue;

export class LongformModule {
  constructor(private readonly ctx: ServiceContext, private readonly propose: ProposeFn) {}

  /** 圣经解析：内联 bible 对象优先，否则注册表 bibleId(+version)。 */
  private async resolveBible(input: {
    readonly bible?: unknown;
    readonly bibleId?: string;
    readonly bibleVersion?: number;
  }): Promise<Result<SeriesBible | null>> {
    if (input.bible !== undefined) {
      const parsed = parseSeriesBible(input.bible);
      return parsed.ok ? ok(parsed.value) : parsed;
    }
    if (input.bibleId === undefined) return ok(null);
    const all = await this.ctx.store.readBibles();
    if (!all.ok) return all;
    const candidates = all.value.filter((b) => b.id === input.bibleId);
    const found = input.bibleVersion !== undefined
      ? candidates.find((b) => b.version === input.bibleVersion)
      : candidates.sort((a, b) => b.version - a.version)[0];
    return found
      ? ok(found)
      : err({
          kind: "not-found",
          message: `圣经不存在: ${input.bibleId}${input.bibleVersion !== undefined ? ` v${input.bibleVersion}` : ""}（先 bible_put 登记）`,
        });
  }

  async biblePut(
    id: ProjectId,
    bibleRaw: unknown,
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    const bible = parseSeriesBible(bibleRaw);
    if (!bible.ok) return bible;
    return this.ctx.idempotent(
      id, idempotencyKey,
      { tool: "bible_put", bible: asJson(bible.value), expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const put = await this.ctx.store.putBible(bible.value);
        if (!put.ok) return put;
        return ok({
          bibleId: put.value.bible.id,
          version: put.value.bible.version,
          hash: bibleHash(put.value.bible),
          created: put.value.created,
          characters: put.value.bible.characters.map((c) => c.id),
          locations: put.value.bible.locations.map((l) => l.id),
          props: put.value.bible.props.map((p) => p.id),
        });
      },
    );
  }

  async bibleGet(
    bibleId: string,
    version?: number,
  ): Promise<Result<JsonValue>> {
    const bible = await this.resolveBible({ bibleId, ...(version !== undefined ? { bibleVersion: version } : {}) });
    if (!bible.ok) return bible;
    if (!bible.value) return err({ kind: "not-found", message: `圣经不存在: ${bibleId}` });
    return ok({ hash: bibleHash(bible.value), bible: asJson(bible.value) });
  }

  async scriptValidate(input: {
    readonly script: unknown;
    readonly bible?: unknown;
    readonly bibleId?: string;
    readonly bibleVersion?: number;
  }): Promise<Result<JsonValue>> {
    const bible = await this.resolveBible(input);
    if (!bible.ok) return bible;
    const script = parseScriptIr(input.script, bible.value ?? undefined);
    if (!script.ok) return script;
    const flat = flattenScript(script.value);
    const beatMapDeclared = script.value.clock.kind === "music" &&
      script.value.clock.beatMap !== undefined;
    return ok({
      verificationShotId: script.value.verificationShotId ?? null,
      takesPerShot: script.value.takesPerShot,
      // 无 beatMap 回退均匀网格标注（ADR-027，不假装音乐先行）。
      beatMap: script.value.clock.kind !== "music"
        ? "not-applicable"
        : beatMapDeclared ? "declared" : "uniform-grid-fallback",
      ...(script.value.clock.kind === "music" && !beatMapDeclared
        ? {
            beatMapWarning:
              "无 beatMap：cue 按均匀网格校验，未对齐乐句/重音/呼吸停顿；音乐先行建议补 clock.beatMap（音乐轨分析派生）",
          }
        : {}),
      episodes: script.value.episodes.length,
      shots: flat.length,
      beats: flat.reduce((n, f) => n + f.shot.beats.length, 0),
      generationShots: flat.filter((f) => f.shot.visual.kind === "generation").length,
      anchoredShots: flat.filter((f) => f.shot.anchors.length > 0).length,
      bible: bible.value
        ? { bibleId: bible.value.id, version: bible.value.version, hash: bibleHash(bible.value) }
        : null,
      shotIds: flat.map((f) => f.shot.id),
    });
  }

  /** 圣经改版失效范围（两版注册表 + 剧本）：改圣经先看影响谁。 */
  async bibleInvalidationReport(input: {
    readonly script: unknown;
    readonly bibleId: string;
    readonly fromVersion: number;
    readonly toVersion: number;
  }): Promise<Result<JsonValue>> {
    const before = await this.resolveBible({ bibleId: input.bibleId, bibleVersion: input.fromVersion });
    if (!before.ok) return before;
    const after = await this.resolveBible({ bibleId: input.bibleId, bibleVersion: input.toVersion });
    if (!after.ok) return after;
    if (!before.value || !after.value) {
      return err({ kind: "not-found", message: `圣经版本不存在: ${input.bibleId}` });
    }
    const script = parseScriptIr(input.script, after.value);
    if (!script.ok) return script;
    return ok(asJson(bibleInvalidation(script.value, before.value, after.value)));
  }

  async shotCompile(input: {
    readonly script: unknown;
    readonly bible?: unknown;
    readonly bibleId?: string;
    readonly bibleVersion?: number;
    readonly shotId: string;
    readonly dialect: PromptDialect;
  }): Promise<Result<JsonValue>> {
    const bible = await this.resolveBible(input);
    if (!bible.ok) return bible;
    if (!bible.value) {
      return err({ kind: "validation", message: "shot_compile 需要圣经（内联 bible 或 bibleId）" });
    }
    const script = parseScriptIr(input.script, bible.value);
    if (!script.ok) return script;
    const flat = flattenScript(script.value).find((f) => f.shot.id === input.shotId);
    if (!flat) return err({ kind: "not-found", message: `镜头不存在: ${input.shotId}` });
    const compiled = compileShotPrompt(flat, bible.value, input.dialect);
    return compiled.ok ? ok(asJson(compiled.value)) : compiled;
  }

  /** 项目意见 scriptIr（配方写入）→ 换选失效范围；无剧本意见则只报本镜。 */
  private async projectScript(id: ProjectId): Promise<Result<ScriptIr | null>> {
    const state = await this.ctx.bus.state(id);
    if (!state.ok) return state;
    return projectScriptIrOpinion(state.value);
  }

  async takeList(id: ProjectId, shotId?: string): Promise<Result<JsonValue>> {
    const sets = await this.ctx.store.readTakeSets(id);
    if (!sets.ok) return sets;
    const filtered = shotId ? sets.value.filter((s) => s.shotId === shotId) : sets.value;
    return ok({
      takeSets: filtered.map((s) => ({
        shotId: s.shotId,
        selectedTakeId: s.selectedTakeId,
        selectedAssetHash: selectedTake(s)?.assetHash ?? null,
        selection: s.selection ? { ...s.selection } : null,
        takes: asJson(s.takes),
      })),
    });
  }

  async takeRecord(
    id: ProjectId,
    input: {
      readonly shotId: string;
      readonly takeId: string;
      readonly requestId: string;
      readonly assetHash: string;
      readonly mediaKind: "image" | "video";
      readonly deliveredBy: string;
      readonly quotaUnits?: number;
      readonly currencyMinor?: number;
      readonly wallClockMs?: number;
    },
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    const hash = parseAssetHash(input.assetHash);
    if (!hash.ok) return hash;
    return this.ctx.idempotent(
      id, idempotencyKey, { tool: "take_record", ...input, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const sets = await this.ctx.store.readTakeSets(id);
        if (!sets.ok) return sets;
        const set = sets.value.find((s) => s.shotId === input.shotId) ?? emptyTakeSet(input.shotId);
        const take: Take = {
          id: input.takeId, shotId: input.shotId, requestId: input.requestId,
          assetHash: hash.value, mediaKind: input.mediaKind,
          cost: {
            currencyMinor: input.currencyMinor ?? 0,
            quotaUnits: input.quotaUnits ?? 0,
            wallClockMs: input.wallClockMs ?? 0,
          },
          deliveredBy: input.deliveredBy, deliveredAtMs: this.ctx.now(),
        };
        const recorded = recordTake(set, take);
        if (!recorded.ok) return recorded;
        const written = await this.ctx.store.writeTakeSets(id, [
          ...sets.value.filter((s) => s.shotId !== input.shotId),
          recorded.value,
        ]);
        if (!written.ok) return written;
        // 废片不免费：每条 take 成本进账本（幂等保证不重复记）。
        const ledger = await this.ctx.store.appendLedger(id, {
          id: `take-${input.shotId}-${input.takeId}`,
          actionKind: "generation-take",
          providerId: input.deliveredBy,
          sceneId: input.shotId,
          estimate: take.cost, actual: take.cost,
          estimateSource: "unknown", outcome: "succeeded",
          recordedAtMs: this.ctx.now(),
          detail: `take ${input.takeId} request ${input.requestId}`,
        });
        if (!ledger.ok) return ledger;
        return ok({
          shotId: input.shotId, takeId: input.takeId,
          selectedTakeId: recorded.value.selectedTakeId,
          takeCount: recorded.value.takes.length,
        });
      },
    );
  }

  async takeSelect(
    id: ProjectId,
    shotId: string,
    takeId: string,
    idempotencyKey: string,
    expectedRevision: number,
    author = "local-user",
    reviewer?: string,
    warningReason?: string,
  ): Promise<Result<JsonValue>> {
    return this.ctx.idempotent(
      id, idempotencyKey,
      {
        tool: "take_select", shotId, takeId, expectedRevision, author,
        reviewer: reviewer ?? null, warningReason: warningReason ?? null,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const sets = await this.ctx.store.readTakeSets(id);
        if (!sets.ok) return sets;
        const set = sets.value.find((s) => s.shotId === shotId);
        if (!set) return err({ kind: "not-found", message: `镜头 ${shotId} 无候选集（visual 交付自动记 take，或 take_record 补记）` });
        // 挑片门（ADR-024）：须有该 take 的 QA 记录（动态项覆盖）；
        // 动态项未全 pass 带警告选，reviewer+理由必填落 selection。
        const checks = await this.ctx.store.readContinuityChecks(id);
        if (!checks.ok) return checks;
        const judged = judgeTakeSelection(checks.value, shotId, takeId);
        if (!judged.ok) return judged;
        const selectionReviewer = reviewer ?? author;
        if (judged.value.warning &&
            (warningReason === undefined || warningReason.trim() === "")) {
          return err({
            kind: "validation",
            message:
              `take ${takeId} 最新 QA ${judged.value.check.id} 动态项未全 pass，带警告选须给 ` +
              `warningReason 理由（reviewer=${selectionReviewer} 将落 selection 记录，ADR-024）`,
          });
        }
        const selected = selectTake(set, takeId, {
          takeId,
          reviewer: selectionReviewer,
          ...(warningReason !== undefined ? { reason: warningReason } : {}),
          warning: judged.value.warning,
          selectedAtMs: this.ctx.now(),
        });
        if (!selected.ok) return selected;
        const written = await this.ctx.store.writeTakeSets(id, [
          ...sets.value.filter((s) => s.shotId !== shotId),
          selected.value.set,
        ]);
        if (!written.ok) return written;
        const script = await this.projectScript(id);
        if (!script.ok) return script;
        let invalidated: readonly string[] = [shotId];
        if (selected.value.changed && script.value) {
          const dependents = continuityDependents(script.value, shotId);
          if (!dependents.ok) return dependents;
          invalidated = dependents.value;
        }
        // 选中进时间轴经提案门（铁律 8）：匹配场景（组 id=shotId 或
        // 场景 id=shotId）visualAsset 换为选中 take，审批应用后生效。
        let proposal: JsonValue = null;
        const chosen = selectedTake(selected.value.set);
        const state = await this.ctx.bus.state(id);
        if (!state.ok) return state;
        const scenes = projectScenes(state.value);
        if (selected.value.changed && chosen && scenes.ok) {
          const matches = scenes.value.filter(
            (scene) => scene.id === shotId || scene.generation?.groupId === shotId,
          );
          if (matches.length > 0) {
            const nextScenes = scenes.value.map((scene) =>
              matches.includes(scene)
                ? { ...scene, visualAsset: chosen.assetHash, visualKind: chosen.mediaKind }
                : scene,
            );
            const suffix = hashJson({ project: id, key: idempotencyKey }).slice(0, 12);
            const proposalId = parseProposalId(`prop-take-${suffix}`);
            if (!proposalId.ok) return proposalId;
            const commandId = parseCommandId(`take-${suffix}-cmd-1`);
            if (!commandId.ok) return commandId;
            const layerId = parseLayerId(`take-${suffix}-layer-1`);
            if (!layerId.ok) return layerId;
            const layer: Layer = {
              id: layerId.value,
              strength: Math.max(0, ...state.value.layers.map((l) => l.strength)) + 10,
              scope: "generation", author, locksScope: false,
              opinions: { scenes: nextScenes.map(sceneToOpinionJson) },
            };
            const takeProposal: Proposal<"proposed"> = {
              id: proposalId.value, baseRevision: expectedRevision, author,
              commands: [{
                id: commandId.value, expectedRevision, author,
                reason: `take 换选：镜头 ${shotId} 选中 ${takeId} 素材 ${chosen.assetHash}`,
                scope: "generation", reversibility: "reversible",
                body: { kind: "add-layer", layer },
              }],
              acceptedCommandIds: [], status: "proposed",
            };
            const proposed = await this.propose(
              id, takeProposal, `${idempotencyKey}:proposal`, expectedRevision,
            );
            if (!proposed.ok) return proposed;
            proposal = proposed.value;
          }
        }
        return ok({
          shotId, selectedTakeId: takeId,
          warning: judged.value.warning,
          qaCheckId: judged.value.check.id,
          selection: { ...selected.value.set.selection },
          changed: selected.value.changed,
          invalidatedShots: selected.value.changed ? [...invalidated] : [],
          proposal,
        });
      },
    );
  }

  /** 本镜 QA 风险标注（景别警告带）：剧本意见可查时派生，不落盘。 */
  private async shotWarnings(id: ProjectId, shotId: string): Promise<Result<readonly string[]>> {
    const script = await this.projectScript(id);
    if (!script.ok) return script;
    const flat = script.value
      ? flattenScript(script.value).find((f) => f.shot.id === shotId)
      : undefined;
    const warning = flat?.shot.quality ? subjectHeightWarning(flat.shot.quality) : null;
    return ok(warning ? [warning] : []);
  }

  async continuityList(id: ProjectId, shotId?: string): Promise<Result<JsonValue>> {
    const checks = await this.ctx.store.readContinuityChecks(id);
    if (!checks.ok) return checks;
    const filtered = shotId ? checks.value.filter((c) => c.shotId === shotId) : checks.value;
    const annotated = [];
    for (const check of filtered) {
      const warnings = await this.shotWarnings(id, check.shotId);
      if (!warnings.ok) return warnings;
      annotated.push({ ...check, warnings: warnings.value });
    }
    return ok({
      checks: asJson(annotated),
      needsRetake: filtered.filter(continuityNeedsRetake).map((c) => c.shotId),
    });
  }

  async continuityRecord(
    id: ProjectId,
    input: {
      readonly checkId: string;
      readonly shotId: string;
      /** 被查候选 take（挑片门/验证镜判定键，ADR-024）。 */
      readonly takeId?: string;
      readonly referenceRole: ContinuityCheck["referenceRole"];
      readonly referenceAsset: string;
      readonly frameAsset: string;
      readonly verdict: ContinuityCheck["verdict"];
      /** 质感逐项判定字符串形 "item:verdict"（docs/10.8）。 */
      readonly qualityItems: readonly string[];
      readonly reviewerKind: "human" | "vision-provider";
      readonly reviewerId: string;
      readonly note: string;
    },
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    const referenceAsset = parseAssetHash(input.referenceAsset);
    if (!referenceAsset.ok) return referenceAsset;
    const frameAsset = parseAssetHash(input.frameAsset);
    if (!frameAsset.ok) return frameAsset;
    const qualityItems = parseQualityItemStrings(input.qualityItems);
    if (!qualityItems.ok) return qualityItems;
    return this.ctx.idempotent(
      id, idempotencyKey, { tool: "continuity_record", ...input, expectedRevision },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        // 动态五项覆盖（docs/11.2）：生成镜 QA 必须覆盖全部动态项，
        // 缺项拒绝——不能只查静态项交差。剧本意见查不到本镜时按
        // 生成镜口径（连续性 QA 本为生成内容而设，不给绕过口）。
        const script = await this.projectScript(id);
        if (!script.ok) return script;
        const flat = script.value
          ? flattenScript(script.value).find((f) => f.shot.id === input.shotId)
          : undefined;
        if (!flat || flat.shot.visual.kind === "generation") {
          const missing = missingDynamicQualityItems(qualityItems.value);
          if (missing.length > 0) {
            return err({
              kind: "validation",
              message: `生成镜 ${input.shotId} continuity QA qualityItems 缺动态项: ${missing.join(", ")}（动态五项须全覆盖，docs/11.2）`,
            });
          }
        }
        // QA 逐项一致性（ADR-026）：总判定与逐项 verdict 矛盾拒绝。
        const consistent = validateContinuityVerdictConsistency(
          input.verdict, qualityItems.value,
        );
        if (!consistent.ok) return consistent;
        if (input.takeId !== undefined) {
          const sets = await this.ctx.store.readTakeSets(id);
          if (!sets.ok) return sets;
          const set = sets.value.find((s) => s.shotId === input.shotId);
          if (!set?.takes.some((t) => t.id === input.takeId)) {
            return err({
              kind: "not-found",
              message: `镜头 ${input.shotId} 无 take ${input.takeId}（QA takeId 须绑定真实候选，ADR-024）`,
            });
          }
        }
        const warnings = await this.shotWarnings(id, input.shotId);
        if (!warnings.ok) return warnings;
        const checks = await this.ctx.store.readContinuityChecks(id);
        if (!checks.ok) return checks;
        if (checks.value.some((c) => c.id === input.checkId)) {
          return err({ kind: "conflict", message: `连续性检查 ${input.checkId} 已记录（记录不可改写，新检查用新 id）` });
        }
        const check: ContinuityCheck = {
          id: input.checkId, shotId: input.shotId,
          ...(input.takeId !== undefined ? { takeId: input.takeId } : {}),
          referenceRole: input.referenceRole,
          referenceAsset: referenceAsset.value, frameAsset: frameAsset.value,
          verdict: input.verdict, qualityItems: qualityItems.value,
          reviewer: { kind: input.reviewerKind, id: input.reviewerId },
          note: input.note, checkedAtMs: this.ctx.now(),
        };
        const written = await this.ctx.store.writeContinuityChecks(id, [...checks.value, check]);
        if (!written.ok) return written;
        if (continuityNeedsRetake(check)) {
          const ledger = await this.ctx.store.appendLedger(id, {
            id: `continuity-${input.checkId}`,
            actionKind: "continuity-qa",
            providerId: input.reviewerId,
            sceneId: input.shotId,
            estimate: zeroCost, actual: zeroCost,
            estimateSource: "unknown", outcome: "failed",
            recordedAtMs: this.ctx.now(),
            detail: `${input.verdict}: ${input.note}（触发重抽，走 generation_request）`,
          });
          if (!ledger.ok) return ledger;
        }
        return ok({
          checkId: input.checkId, shotId: input.shotId,
          takeId: input.takeId ?? null, verdict: input.verdict,
          needsRetake: continuityNeedsRetake(check),
          warnings: warnings.value,
        });
      },
    );
  }
  /**
   * 音乐轨交付（ADR-019/027）：字节登记为素材（出处/权利必填）+
   * musicTrack 意见层落项目。BPM 须与项目主时钟一致；带 beatMap
   * 时校验 bpm 一致且脚本 cues 与乐句/重音/呼吸对齐，不对齐
   * 拒绝交付（音乐先行，编舞与轨结构不脱节）。换轨新层覆盖旧
   * 意见，concat 载荷含轨哈希故只失效 concat+qa。
   */
  async musicTrackPut(
    id: ProjectId,
    input: {
      readonly bytesBase64: string;
      readonly mediaType: string;
      readonly source: string;
      readonly license: string;
      readonly rights: AssetRights;
      readonly bpm: number;
      readonly offsetTicks?: number;
      readonly gainPermille?: number;
      readonly deliveredBy: string;
      /** 音乐结构分析（乐句/重音/呼吸拍）；声明时校验 cue 对齐。 */
      readonly beatMap?: unknown;
    },
    idempotencyKey: string,
    expectedRevision: number,
  ): Promise<Result<JsonValue>> {
    if (!isAssetRights(input.rights)) {
      return err({ kind: "validation", message: `rights 不合法: ${String(input.rights)}` });
    }
    const perBeat = ticksPerBeat(input.bpm);
    if (!perBeat.ok) return perBeat;
    const offsetTicks = input.offsetTicks ?? 0;
    const gainPermille = input.gainPermille ?? 1000;
    if (!Number.isInteger(offsetTicks) || offsetTicks < 0 ||
        !Number.isInteger(gainPermille) || gainPermille < 0 || gainPermille > 1000) {
      return err({ kind: "validation", message: "offsetTicks 非负整数、gainPermille 0..1000 整数" });
    }
    const bytes = Buffer.from(input.bytesBase64, "base64");
    if (bytes.length === 0) {
      return err({ kind: "validation", message: "bytesBase64 解码为空（音乐轨字节必填）" });
    }
    let beatMap: ReturnType<typeof parseBeatMap> | null = null;
    if (input.beatMap !== undefined) {
      beatMap = parseBeatMap(input.beatMap, "music_track_put.beatMap");
      if (!beatMap.ok) return beatMap;
      if (beatMap.value.bpm !== input.bpm) {
        return err({
          kind: "validation",
          message: `beatMap.bpm=${beatMap.value.bpm} 与轨 bpm=${input.bpm} 不一致`,
        });
      }
    }
    return this.ctx.idempotent(
      id, idempotencyKey,
      {
        tool: "music_track_put", byteLength: bytes.length,
        mediaType: input.mediaType, source: input.source, license: input.license,
        rights: input.rights, bpm: input.bpm, offsetTicks, gainPermille,
        deliveredBy: input.deliveredBy,
        beatMap: beatMap?.ok ? asJson(beatMap.value) : null,
        expectedRevision,
      },
      async () => {
        const revision = await this.ctx.checkRevision(id, expectedRevision);
        if (!revision.ok) return revision;
        const state = await this.ctx.bus.state(id);
        if (!state.ok) return state;
        const clock = projectMusicClock(state.value);
        if (!clock.ok) return clock;
        if (!clock.value) {
          return err({
            kind: "conflict",
            message: "项目未声明音乐主时钟（musicClock 意见缺失），音乐轨无处对齐；先以 clock.kind=music 跑配方",
          });
        }
        if (clock.value.bpm !== input.bpm) {
          return err({
            kind: "conflict",
            message: `音乐轨 BPM ${input.bpm} 与主时钟 ${clock.value.bpm} 不一致，拒绝交付`,
          });
        }
        if (beatMap?.ok) {
          const script = projectScriptIrOpinion(state.value);
          if (!script.ok) return script;
          if (script.value && script.value.clock.kind === "music") {
            const startBeats = shotStartBeats(script.value);
            for (const flat of flattenScript(script.value)) {
              const aligned = validateCuesAgainstBeatMap(
                beatMap.value, startBeats[flat.index] as number,
                shotActionCues(flat.shot), `镜头 ${flat.shot.id}`,
              );
              if (!aligned.ok) return aligned;
            }
          }
        }
        const hash = await this.ctx.store.putBlob(bytes);
        if (!hash.ok) return hash;
        const registered = await this.ctx.bus.registerAsset(id, {
          hash: hash.value, mediaType: input.mediaType, byteLength: bytes.length,
          provenance: {
            source: input.source, license: input.license, rights: input.rights,
            generator: input.deliveredBy,
            cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
          },
        });
        if (!registered.ok) return registered;
        const layerId = parseLayerId(`music-track-${expectedRevision}`);
        if (!layerId.ok) return layerId;
        const layer: Layer = {
          id: layerId.value,
          strength: Math.max(0, ...state.value.layers.map((l) => l.strength)) + 10,
          scope: "music", author: input.deliveredBy, locksScope: false,
          opinions: {
            musicTrack: {
              assetHash: hash.value, bpm: input.bpm, offsetTicks, gainPermille,
              ...(beatMap?.ok ? { beatMap: asJson(beatMap.value) } : {}),
            },
          },
        };
        const commandId = parseCommandId(`cmd-music-track-${expectedRevision}`);
        if (!commandId.ok) return commandId;
        const command: Command = {
          id: commandId.value, expectedRevision, author: input.deliveredBy,
          reason: "音乐轨交付（ADR-019）", scope: "music",
          reversibility: "reversible", body: { kind: "add-layer", layer },
        };
        const next = await this.ctx.bus.dispatch(id, command);
        if (!next.ok) return next;
        const ledger = await this.ctx.store.appendLedger(id, {
          id: `music-track-${hash.value.slice(0, 16)}`,
          actionKind: "music-track", providerId: input.deliveredBy,
          estimate: zeroCost,
          actual: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
          estimateSource: "unknown", outcome: "succeeded",
          recordedAtMs: this.ctx.now(),
        });
        if (!ledger.ok) return ledger;
        return ok({
          assetHash: hash.value, bpm: input.bpm, offsetTicks, gainPermille,
          beatMap: beatMap?.ok ? asJson(beatMap.value) : null,
          revision: next.value.revision,
        });
      },
    );
  }
}
