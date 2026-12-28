// comic-drama 漫剧配方（IR 形，docs/10，ADR-018）：系列圣经 + 剧本 IR
// （集/幕/场/镜/节拍）→ 每句对白按圣经角色音色配音主时钟 → 镜头规格
// 编译提示词 → 生成组（关键帧先批、角色一致性指纹）→ 混排多规格 → QA。
// 旧 characters/episodes.acts.shots.lines 形零兼容删除：角色表进圣经，
// 镜头结构进 IR，配方只做摊平组合，不藏第二份模型。
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  err,
  frameRate,
  ok,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import {
  bibleHash,
  compileShotPrompt,
  parseBeatMap,
  musicShotDurationTicks,
  flattenScript,
  shotActionCues,
  parseScriptIr,
  parseSeriesBible,
  type ScriptIr,
  type SeriesBible,
} from "@aircreach/air-reel-domain";
import { MAX_SCENES_PER_RENDER } from "@aircreach/air-reel-engine";
import type { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import { parseExplainerScript, type ExplainerVariant } from "./explainer.js";
import {
  runGeneratedRecipe,
  type GeneratedCharacter,
  type GeneratedPorts,
  type GeneratedReport,
  type GeneratedScene,
  type GeneratedScript,
  type RunGeneratedOptions,
} from "./generated.js";

export interface ComicDramaScript {
  readonly projectId: string;
  readonly title: string;
  readonly seed: string;
  readonly canvas?: GeneratedScript["canvas"];
  readonly rightsRequirement?: GeneratedScript["rightsRequirement"];
  readonly licenseRequirement?: GeneratedScript["licenseRequirement"];
  readonly providerId?: string;
  readonly generationProviderId?: string;
  readonly variants?: readonly ExplainerVariant[];
  readonly budget?: GeneratedScript["budget"];
  /** 系列圣经（角色含音色/换装、场景、道具、风格；跨集复用钉版）。 */
  readonly bible: SeriesBible;
  /** 角色定妆参考文件（导入登记为素材；圣经内只存哈希引用）。 */
  readonly characterReferenceFiles?: Readonly<
    Record<string, NonNullable<GeneratedCharacter["referenceFiles"]>>
  >;
  /** 剧本 IR：集→幕→场→镜→节拍，主时钟在 script.clock
   * （ADR-019/023：narration 配音定长 | music 节拍定长）。 */
  readonly script: ScriptIr;
  /** 音乐轨文件（music 时钟可选导入；缺省后经 music_track_put 交付）。 */
  readonly musicTrackFile?: NonNullable<GeneratedScript["music"]>["trackFile"];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });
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

/**
 * 漫剧剧本跨边界解析：圣经 + IR 双解析（未定义角色/场景/道具/换装、
 * 锚点边/morph 误用在 domain 解析期拒绝）；漫剧特有口径在此增量校验：
 * 说台词角色必须在圣经声明音色、每镜至少一句对白/旁白（纯动作镜无
 * 配音主时钟，静默镜未支持不假装）、对白总数超渲染上限花费前拒绝。
 */
export function parseComicDramaScript(raw: unknown): Result<ComicDramaScript> {
  if (!isRecord(raw)) return bad("script 必须是对象");
  if (raw["characters"] !== undefined) {
    return bad("旧漫剧形已删除（零兼容）：角色表进 script.bible.characters，镜头进 script.episodes IR（docs/10）");
  }
  const projectId = reqStr(raw, "projectId", "script");
  if (!projectId.ok) return projectId;
  const title = reqStr(raw, "title", "script");
  if (!title.ok) return title;
  const seed = reqStr(raw, "seed", "script");
  if (!seed.ok) return seed;
  const rights = raw["rightsRequirement"];
  if (rights !== undefined && rights !== "any" && rights !== "commercial-confirmed") {
    return bad("script.rightsRequirement 不合法");
  }
  const licenseReq = raw["licenseRequirement"];
  if (licenseReq !== undefined && licenseReq !== "any" && licenseReq !== "permissive-only") {
    return bad("script.licenseRequirement 不合法");
  }
  let canvas: ComicDramaScript["canvas"];
  if (raw["canvas"] !== undefined) {
    const c = raw["canvas"];
    if (!isRecord(c) || typeof c["width"] !== "number" || typeof c["height"] !== "number" ||
        typeof c["fpsNum"] !== "number" || typeof c["fpsDen"] !== "number") {
      return bad("script.canvas 形状不合法");
    }
    canvas = { width: c["width"], height: c["height"], fpsNum: c["fpsNum"], fpsDen: c["fpsDen"] };
  }
  const shared = parseExplainerScript({
    projectId: projectId.value, title: title.value, seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(raw["variants"] !== undefined ? { variants: raw["variants"] } : {}),
    ...(raw["budget"] !== undefined ? { budget: raw["budget"] } : {}),
    scenes: [{ id: "s", title: "t", subtitle: "s", narration: "n" }],
  });
  if (!shared.ok) return shared;

  if (!isRecord(raw["bible"])) return bad("script.bible 必须是系列圣经对象（docs/10）");
  const bible = parseSeriesBible(raw["bible"]);
  if (!bible.ok) return bible;
  const characterReferenceFiles: Record<string, NonNullable<GeneratedCharacter["referenceFiles"]>[number][]> = {};
  const rawCharacters = (raw["bible"]["characters"] as Record<string, unknown>[]) ?? [];
  for (const item of rawCharacters) {
    if (item["referenceFiles"] === undefined) continue;
    if (!Array.isArray(item["referenceFiles"])) {
      return bad(`bible.characters.${String(item["id"])}.referenceFiles 必须是数组`);
    }
    const files: NonNullable<GeneratedCharacter["referenceFiles"]>[number][] = [];
    for (const ref of item["referenceFiles"]) {
      if (!isRecord(ref) || typeof ref["file"] !== "string" ||
          typeof ref["source"] !== "string" || typeof ref["license"] !== "string") {
        return bad("referenceFiles 须含 file/source/license（出处即数据）");
      }
      files.push({
        file: ref["file"], source: ref["source"], license: ref["license"],
        ...(ref["rights"] === "commercial-confirmed" || ref["rights"] === "unconfirmed" || ref["rights"] === "unknown"
          ? { rights: ref["rights"] }
          : {}),
      });
    }
    characterReferenceFiles[item["id"] as string] = files;
  }

  const script = parseScriptIr(
    {
      clock: raw["clock"], episodes: raw["episodes"],
      ...(raw["verificationShotId"] !== undefined
        ? { verificationShotId: raw["verificationShotId"] }
        : {}),
      ...(raw["takesPerShot"] !== undefined
        ? { takesPerShot: raw["takesPerShot"] }
        : {}),
    },
    bible.value,
  );
  if (!script.ok) return script;
  const clock = script.value.clock;
  let musicTrackFile: ComicDramaScript["musicTrackFile"];
  if (raw["musicTrackFile"] !== undefined) {
    if (clock.kind !== "music") {
      return bad("script.musicTrackFile 只许 clock.kind=music（配音主时钟无音乐轨）");
    }
    const t = raw["musicTrackFile"];
    if (!isRecord(t) || typeof t["file"] !== "string" || t["file"] === "" ||
        typeof t["source"] !== "string" || t["source"] === "" ||
        typeof t["license"] !== "string" || t["license"] === "") {
      return bad("script.musicTrackFile 须含 file/source/license（出处即数据）");
    }
    let trackBeatMap: NonNullable<ComicDramaScript["musicTrackFile"]>["beatMap"];
    if (t["beatMap"] !== undefined) {
      const parsed = parseBeatMap(t["beatMap"], "script.musicTrackFile.beatMap");
      if (!parsed.ok) return parsed;
      trackBeatMap = parsed.value;
    }
    musicTrackFile = {
      file: t["file"], source: t["source"], license: t["license"],
      ...(t["rights"] === "commercial-confirmed" || t["rights"] === "unconfirmed" || t["rights"] === "unknown"
        ? { rights: t["rights"] } : {}),
      ...(typeof t["offsetTicks"] === "number" ? { offsetTicks: t["offsetTicks"] } : {}),
      ...(typeof t["gainPermille"] === "number" ? { gainPermille: t["gainPermille"] } : {}),
      ...(trackBeatMap ? { beatMap: trackBeatMap } : {}),
    };
  }
  if (clock.kind === "music") {
    const canvasSpec = canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 };
    const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
    if (!rate.ok) return rate;
    const duration = musicShotDurationTicks(clock, rate.value);
    if (!duration.ok) return duration;
  }

  const byId = new Map(bible.value.characters.map((c) => [c.id, c]));
  let lineCount = 0;
  for (const flat of flattenScript(script.value)) {
    const spoken = flat.shot.beats.filter((b) => b.kind !== "action");
    if (clock.kind === "music" && spoken.length > 0) {
      return bad(`镜头 ${flat.shot.id} 音乐主时钟下不得有对白/旁白节拍（无配音通道；改 action 节拍或换 narration 时钟）`);
    }
    if (clock.kind === "narration" && spoken.length === 0) {
      return bad(`镜头 ${flat.shot.id} 无对白/旁白节拍：纯动作静默镜无配音主时钟（舞蹈/无对白片用 clock.kind=music 节拍主时钟，ADR-019）`);
    }
    for (const beat of flat.shot.beats) {
      if (beat.kind === "dialogue") {
        lineCount++;
        if (!byId.get(beat.speaker)?.voice) {
          return bad(`角色 ${beat.speaker} 说台词但圣经未声明 voice（漫剧每角色声明音色，不靠缺省）`);
        }
      } else if (beat.kind === "narration") {
        lineCount++;
      }
    }
  }
  if (lineCount > MAX_SCENES_PER_RENDER) {
    return bad(
      `对白/旁白 ${lineCount} 句超单次渲染上限 ${MAX_SCENES_PER_RENDER} 场景（每句一场景）；出路：按集拆脚本分段渲染（尚未产生配音花费）`,
    );
  }
  const providerId = optStr(raw, "providerId", "script");
  if (!providerId.ok) return providerId;
  const generationProviderId = optStr(raw, "generationProviderId", "script");
  if (!generationProviderId.ok) return generationProviderId;
  return ok({
    projectId: projectId.value, title: title.value, seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(rights !== undefined ? { rightsRequirement: rights } : {}),
    ...(licenseReq !== undefined ? { licenseRequirement: licenseReq } : {}),
    ...(providerId.value !== undefined ? { providerId: providerId.value } : {}),
    ...(generationProviderId.value !== undefined
      ? { generationProviderId: generationProviderId.value } : {}),
    ...(shared.value.variants ? { variants: shared.value.variants } : {}),
    ...(shared.value.budget ? { budget: shared.value.budget } : {}),
    bible: bible.value,
    ...(musicTrackFile ? { musicTrackFile } : {}),
    ...(Object.keys(characterReferenceFiles).length > 0 ? { characterReferenceFiles } : {}),
    script: script.value,
  });
}

export interface ComicDialogueStats {
  readonly episodes: number;
  readonly acts: number;
  readonly scenes: number;
  readonly shots: number;
  readonly lines: number;
  readonly generationShots: number;
  readonly bible: { readonly bibleId: string; readonly version: number; readonly hash: string };
  readonly speakers: readonly {
    readonly id: string;
    readonly name: string;
    readonly voice: string;
    readonly lines: number;
  }[];
}

/**
 * IR 摊平为生成配方场景（纯函数）：每句对白/旁白一场景（配音主时钟、
 * 说话人字幕），镜头为生成组（shot.id 全剧唯一即组 id）；生成提示词
 * 由 ShotSpec 编译（运镜/景别/圣经模板合成，subject-first 方言）。
 */
export function flattenComicDramaScript(script: ComicDramaScript): Result<{
  readonly generated: GeneratedScript;
  readonly dialogue: ComicDialogueStats;
}> {
  const byId = new Map(script.bible.characters.map((c) => [c.id, c]));
  const scenes: GeneratedScene[] = [];
  const lineCounts = new Map<string, number>();
  let acts = 0;
  let sceneCount = 0;
  let generationShots = 0;
  for (const episode of script.script.episodes) {
    for (const act of episode.acts) {
      acts++;
      sceneCount += act.scenes.length;
    }
  }
  for (const flat of flattenScript(script.script)) {
    const { shot } = flat;
    if (shot.visual.kind === "generation") generationShots++;
    let compiledPrompt: string | undefined;
    if (shot.visual.kind === "generation") {
      const compiled = compileShotPrompt(flat, script.bible, "subject-first");
      if (!compiled.ok) return compiled;
      compiledPrompt = compiled.value.prompt;
    }
    if (script.script.clock.kind === "music") {
      // 节拍主时钟：一镜一场景，时长 BPM 网格，字幕只烧声明字幕。
      const canvasSpec = script.canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 };
      const rate = frameRate(canvasSpec.fpsNum, canvasSpec.fpsDen);
      if (!rate.ok) return rate;
      const duration = musicShotDurationTicks(script.script.clock, rate.value, shot.durationBeats);
      if (!duration.ok) return duration;
      scenes.push({
        id: shot.id,
        title: shot.title ?? `${flat.episodeId} · ${flat.sceneId}`,
        subtitle: shot.beats.map((b) => b.subtitle ?? "").filter(Boolean).join(" "),
        narration: "",
        durationTicks: duration.value,
        // 动作节拍表随场景进生成配方 IR 入口复验（不丢编排真相）。
        actionCues: shotActionCues(shot),
        ...(shot.rescue ? { timeRemap: shot.rescue } : {}),
        ...(shot.durationBeats !== undefined ? { durationBeats: shot.durationBeats } : {}),
        ...(shot.segment ? { segment: shot.segment } : {}),
        ...(shot.visual.kind === "generation"
          ? {
              generation: {
                prompt: compiledPrompt as string,
                kind: shot.visual.mediaKind,
                characterIds: shot.cast.map((c) => c.characterId),
                keyframe: shot.visual.keyframe,
                groupId: shot.id,
              },
            }
          : shot.visual.kind === "file"
            ? {
                visual: {
                  file: shot.visual.file, kind: shot.visual.mediaKind,
                  source: shot.visual.source, license: shot.visual.license,
                  ...(shot.visual.rights ? { rights: shot.visual.rights } : {}),
                  ...(shot.visual.generator ? { generator: shot.visual.generator } : {}),
                  ...(shot.visual.prompt ? { prompt: shot.visual.prompt } : {}),
                },
              }
            : {}),
      });
      continue;
    }
    let index = 0;
    for (const beat of shot.beats) {
      if (beat.kind === "action") continue;
      index++;
      const speaker = beat.kind === "dialogue" ? byId.get(beat.speaker) : undefined;
      if (beat.kind === "dialogue" && speaker) {
        lineCounts.set(speaker.id, (lineCounts.get(speaker.id) ?? 0) + 1);
      }
      scenes.push({
        id: `${shot.id}.${index}`,
        title: shot.title ?? `${flat.episodeId} · ${flat.sceneId}`,
        subtitle: speaker
          ? `${speaker.name}：${beat.subtitle ?? beat.text}`
          : (beat.subtitle ?? beat.text),
        narration: beat.text,
        ...(speaker
          ? {
              speaker: {
                id: speaker.id, name: speaker.name,
                ...(speaker.voice ? { voice: speaker.voice } : {}),
                ...(speaker.rate ? { rate: speaker.rate } : {}),
              },
            }
          : {}),
        ...(shot.visual.kind === "generation"
          ? {
              generation: {
                prompt: compiledPrompt as string,
                kind: shot.visual.mediaKind,
                characterIds: shot.cast.map((c) => c.characterId),
                keyframe: shot.visual.keyframe,
                groupId: shot.id,
              },
            }
          : shot.visual.kind === "file"
            ? {
                visual: {
                  file: shot.visual.file, kind: shot.visual.mediaKind,
                  source: shot.visual.source, license: shot.visual.license,
                  ...(shot.visual.rights ? { rights: shot.visual.rights } : {}),
                  ...(shot.visual.generator ? { generator: shot.visual.generator } : {}),
                  ...(shot.visual.prompt ? { prompt: shot.visual.prompt } : {}),
                },
              }
            : {}),
      });
    }
  }
  const hash = bibleHash(script.bible);
  return ok({
    generated: {
      projectId: script.projectId, title: script.title, seed: script.seed,
      canvas: script.canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 },
      ...(script.rightsRequirement ? { rightsRequirement: script.rightsRequirement } : {}),
      ...(script.licenseRequirement ? { licenseRequirement: script.licenseRequirement } : {}),
      ...(script.providerId ? { providerId: script.providerId } : {}),
      ...(script.generationProviderId ? { generationProviderId: script.generationProviderId } : {}),
      ...(script.variants ? { variants: script.variants } : {}),
      ...(script.budget ? { budget: script.budget } : {}),
      ...(script.script.verificationShotId !== undefined
        ? { verificationShotId: script.script.verificationShotId }
        : {}),
      takesPerShot: script.script.takesPerShot,
      characters: script.bible.characters.map((c) => ({
        id: c.id, name: c.name,
        ...(c.voice ? { voice: c.voice } : {}),
        ...(c.rate ? { rate: c.rate } : {}),
        // 提示词已由 ShotSpec 编译合成圣经模板；角色意见模板置空防二次
        // 拼接，负面约束与参考仍经角色意见携带（指纹/权利门同管线）。
        promptTemplate: "",
        negativePrompt: c.negativePrompt,
        ...(script.characterReferenceFiles?.[c.id]
          ? { referenceFiles: script.characterReferenceFiles[c.id] }
          : {}),
      })),
      scenes,
      ...(script.script.clock.kind === "music"
        ? {
            music: {
              clock: script.script.clock,
              ...(script.musicTrackFile ? { trackFile: script.musicTrackFile } : {}),
            },
          }
        : {}),
      extraOpinions: {
        scriptIr: JSON.parse(JSON.stringify(script.script)) as JsonValue,
        seriesBible: { bibleId: script.bible.id, version: script.bible.version, hash },
      },
    },
    dialogue: {
      episodes: script.script.episodes.length,
      acts, scenes: sceneCount,
      shots: flattenScript(script.script).length,
      lines: scenes.length,
      generationShots,
      bible: { bibleId: script.bible.id, version: script.bible.version, hash },
      speakers: script.bible.characters
        .filter((c) => c.voice)
        .map((c) => ({
          id: c.id, name: c.name, voice: c.voice as string,
          lines: lineCounts.get(c.id) ?? 0,
        })),
    },
  });
}

export interface ComicDramaReport {
  readonly dialogue: ComicDialogueStats;
  readonly result: GeneratedReport;
}

export async function runComicDramaRecipe(
  store: FileStore,
  bus: CommandBus,
  script: ComicDramaScript,
  ports: GeneratedPorts,
  options: RunGeneratedOptions = {},
): Promise<Result<ComicDramaReport>> {
  const put = await store.putBible(script.bible);
  if (!put.ok) return put;
  const flattened = flattenComicDramaScript(script);
  if (!flattened.ok) return flattened;
  const result = await runGeneratedRecipe(store, bus, flattened.value.generated, ports, {
    outputName: "comic-drama.mp4",
    ...options,
  });
  return result.ok ? ok({ dialogue: flattened.value.dialogue, result: result.value }) : result;
}

export async function runComicDramaFromFile(
  store: FileStore,
  bus: CommandBus,
  scriptPath: string,
  ports: GeneratedPorts,
  options: RunGeneratedOptions = {},
): Promise<Result<ComicDramaReport>> {
  const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
  const script = parseComicDramaScript(raw);
  if (!script.ok) return script;
  return runComicDramaRecipe(store, bus, script.value, ports, {
    baseDir: dirname(resolve(scriptPath)),
    ...options,
  });
}
