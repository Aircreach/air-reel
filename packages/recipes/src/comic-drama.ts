// comic-drama 漫剧配方：角色表（音色/提示词模板/参考）+ 集/幕/镜头/
// 对白剧本 → 每句对白按角色音色配音主时钟 → 镜头生成组（关键帧先批、
// 角色一致性指纹，一镜头多句只履约一次）→ 生成画面+说话人字幕混排 →
// 竖屏多规格 → QA（ADR-017）。
// 配方是组合不是新原语：剧本解析后摊平为生成配方场景（每句一场景、
// 镜头为 generation.groupId），配音协商/履约状态机/关键帧门/账本/
// 渲染全部复用生成配方同一管线；Provider 以端口注入，不认识具体服务。
// 聊天中介无驱动时返回 awaiting-fulfillment/awaiting-approval，
// 外部交付+审批后 generation_resume / comic-resume 继续，不假装自动。
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  err,
  isIdString,
  ok,
  type Result,
} from "@aircreach/air-reel-core";
import { isAssetRights, type AssetRights } from "@aircreach/air-reel-domain";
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

export interface ComicCharacter {
  readonly id: string;
  readonly name: string;
  /** 对白音色（必填：漫剧多音色是角色表的一部分，不靠缺省猜）。 */
  readonly voice: string;
  readonly rate?: string;
  readonly promptTemplate: string;
  readonly negativePrompt: string;
  readonly referenceFiles?: GeneratedCharacter["referenceFiles"];
}
export interface ComicLine {
  /** 说话角色 id，必须在角色表声明（未定义角色说台词解析期拒绝）。 */
  readonly speaker: string;
  readonly text: string;
  /** 字幕文本（省略=台词原文）；说话人前缀由配方统一加。 */
  readonly subtitle?: string;
}
export type ComicShotVisual =
  | {
      readonly kind: "generation";
      readonly prompt: string;
      readonly mediaKind: "image" | "video";
      readonly characterIds: readonly string[];
      readonly keyframe: boolean;
    }
  | {
      readonly kind: "file";
      readonly file: string;
      readonly mediaKind: "image" | "video";
      readonly source: string;
      readonly license: string;
      readonly rights?: AssetRights;
      readonly generator?: string;
      readonly prompt?: string;
    }
  | { readonly kind: "code" };
export interface ComicShot {
  readonly id: string;
  readonly title?: string;
  readonly visual: ComicShotVisual;
  readonly lines: readonly ComicLine[];
}
export interface ComicAct {
  readonly id: string;
  readonly title: string;
  readonly shots: readonly ComicShot[];
}
export interface ComicEpisode {
  readonly id: string;
  readonly title: string;
  readonly acts: readonly ComicAct[];
}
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
  readonly characters: readonly ComicCharacter[];
  readonly episodes: readonly ComicEpisode[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });
const reqStr = (r: Record<string, unknown>, key: string, where: string): Result<string> =>
  typeof r[key] === "string" && r[key] !== ""
    ? ok(r[key] as string)
    : bad(`${where}.${key} 必须是非空字符串`);
const optStr = (
  r: Record<string, unknown>,
  key: string,
  where: string,
): Result<string | undefined> =>
  r[key] === undefined
    ? ok(undefined)
    : typeof r[key] === "string" && r[key] !== ""
      ? ok(r[key] as string)
      : bad(`${where}.${key} 必须是非空字符串`);

/**
 * 漫剧剧本跨边界运行时解析：非法状态当场拒绝并指出位置——未定义角色
 * 说台词/出镜、重复 id（角色/集/幕/镜头）、空集/空幕/空镜头/空对白、
 * 镜头画面规格形状坏、场景总数超单次渲染上限（配音花费前预检）。
 */
export function parseComicDramaScript(raw: unknown): Result<ComicDramaScript> {
  if (!isRecord(raw)) return bad("script 必须是对象");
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
    if (
      !isRecord(c) ||
      typeof c["width"] !== "number" || typeof c["height"] !== "number" ||
      typeof c["fpsNum"] !== "number" || typeof c["fpsDen"] !== "number"
    ) {
      return bad("script.canvas 形状不合法");
    }
    canvas = { width: c["width"], height: c["height"], fpsNum: c["fpsNum"], fpsDen: c["fpsDen"] };
  }
  // canvas/variants/budget 与讲解配方同一校验口径：借其解析器验数值
  // 形状（不复制第二份校验），只取这三字段。
  const shared = parseExplainerScript({
    projectId: projectId.value,
    title: title.value,
    seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(raw["variants"] !== undefined ? { variants: raw["variants"] } : {}),
    ...(raw["budget"] !== undefined ? { budget: raw["budget"] } : {}),
    scenes: [{ id: "s", title: "t", subtitle: "s", narration: "n" }],
  });
  if (!shared.ok) return shared;

  if (!Array.isArray(raw["characters"]) || raw["characters"].length === 0) {
    return bad("script.characters 必须是非空数组（角色表含音色/模板/参考）");
  }
  const characters: ComicCharacter[] = [];
  for (const [i, item] of raw["characters"].entries()) {
    const where = `characters[${i}]`;
    if (!isRecord(item)) return bad(`${where} 必须是对象`);
    const id = reqStr(item, "id", where);
    if (!id.ok) return id;
    if (!isIdString(id.value)) return bad(`${where}.id 不合法（ID 规则）: ${id.value}`);
    const name = reqStr(item, "name", where);
    if (!name.ok) return name;
    const voice = reqStr(item, "voice", where);
    if (!voice.ok) return bad(`${where}.voice 必填（漫剧每角色声明音色，不靠缺省）`);
    const rate = optStr(item, "rate", where);
    if (!rate.ok) return rate;
    if (typeof item["promptTemplate"] !== "string" || typeof item["negativePrompt"] !== "string") {
      return bad(`${where} 须含 promptTemplate/negativePrompt 字符串`);
    }
    const referenceFiles: NonNullable<GeneratedCharacter["referenceFiles"]>[number][] = [];
    if (item["referenceFiles"] !== undefined) {
      if (!Array.isArray(item["referenceFiles"])) return bad(`${where}.referenceFiles 必须是数组`);
      for (const ref of item["referenceFiles"]) {
        if (
          !isRecord(ref) || typeof ref["file"] !== "string" ||
          typeof ref["source"] !== "string" || typeof ref["license"] !== "string" ||
          (ref["rights"] !== undefined && !isAssetRights(ref["rights"]))
        ) {
          return bad(`${where}.referenceFiles 须含 file/source/license（出处即数据），rights 须为 commercial-confirmed|unconfirmed|unknown`);
        }
        referenceFiles.push({
          file: ref["file"] as string,
          source: ref["source"] as string,
          license: ref["license"] as string,
          ...(ref["rights"] !== undefined ? { rights: ref["rights"] as AssetRights } : {}),
        });
      }
    }
    characters.push({
      id: id.value,
      name: name.value,
      voice: voice.value,
      ...(rate.value !== undefined ? { rate: rate.value } : {}),
      promptTemplate: item["promptTemplate"] as string,
      negativePrompt: item["negativePrompt"] as string,
      ...(referenceFiles.length > 0 ? { referenceFiles } : {}),
    });
  }
  const characterIds = new Set(characters.map((c) => c.id));
  if (characterIds.size !== characters.length) return bad("角色 id 重复");

  if (!Array.isArray(raw["episodes"]) || raw["episodes"].length === 0) {
    return bad("script.episodes 必须是非空数组（集/幕/镜头结构）");
  }
  const episodes: ComicEpisode[] = [];
  const seenEpisode = new Set<string>();
  let lineCount = 0;
  for (const [ei, epRaw] of raw["episodes"].entries()) {
    const epWhere = `episodes[${ei}]`;
    if (!isRecord(epRaw)) return bad(`${epWhere} 必须是对象`);
    const epId = reqStr(epRaw, "id", epWhere);
    if (!epId.ok) return epId;
    if (!isIdString(epId.value)) return bad(`${epWhere}.id 不合法（ID 规则）`);
    if (seenEpisode.has(epId.value)) return bad(`集 id 重复: ${epId.value}`);
    seenEpisode.add(epId.value);
    const epTitle = reqStr(epRaw, "title", epWhere);
    if (!epTitle.ok) return epTitle;
    if (!Array.isArray(epRaw["acts"]) || epRaw["acts"].length === 0) {
      return bad(`${epWhere}.acts 必须是非空数组`);
    }
    const acts: ComicAct[] = [];
    const seenAct = new Set<string>();
    for (const [ai, actRaw] of epRaw["acts"].entries()) {
      const actWhere = `${epWhere}.acts[${ai}]`;
      if (!isRecord(actRaw)) return bad(`${actWhere} 必须是对象`);
      const actId = reqStr(actRaw, "id", actWhere);
      if (!actId.ok) return actId;
      if (!isIdString(actId.value)) return bad(`${actWhere}.id 不合法（ID 规则）`);
      if (seenAct.has(actId.value)) return bad(`幕 id 重复（集 ${epId.value}）: ${actId.value}`);
      seenAct.add(actId.value);
      const actTitle = reqStr(actRaw, "title", actWhere);
      if (!actTitle.ok) return actTitle;
      if (!Array.isArray(actRaw["shots"]) || actRaw["shots"].length === 0) {
        return bad(`${actWhere}.shots 必须是非空数组`);
      }
      const shots: ComicShot[] = [];
      const seenShot = new Set<string>();
      for (const [si, shotRaw] of actRaw["shots"].entries()) {
        const shotWhere = `${actWhere}.shots[${si}]`;
        if (!isRecord(shotRaw)) return bad(`${shotWhere} 必须是对象`);
        const shotId = reqStr(shotRaw, "id", shotWhere);
        if (!shotId.ok) return shotId;
        if (!isIdString(shotId.value)) return bad(`${shotWhere}.id 不合法（ID 规则）`);
        if (seenShot.has(shotId.value)) {
          return bad(`镜头 id 重复（${epId.value}/${actId.value}）: ${shotId.value}`);
        }
        seenShot.add(shotId.value);
        const shotTitle = optStr(shotRaw, "title", shotWhere);
        if (!shotTitle.ok) return shotTitle;
        const visual = parseShotVisual(shotRaw["visual"], shotWhere, characterIds);
        if (!visual.ok) return visual;
        if (!Array.isArray(shotRaw["lines"]) || shotRaw["lines"].length === 0) {
          return bad(`${shotWhere}.lines 必须是非空数组（每镜头至少一句对白）`);
        }
        const lines: ComicLine[] = [];
        for (const [li, lineRaw] of shotRaw["lines"].entries()) {
          const lineWhere = `${shotWhere}.lines[${li}]`;
          if (!isRecord(lineRaw)) return bad(`${lineWhere} 必须是对象`);
          const speaker = reqStr(lineRaw, "speaker", lineWhere);
          if (!speaker.ok) return speaker;
          if (!characterIds.has(speaker.value)) {
            return bad(
              `${lineWhere} 未定义角色说台词: ${speaker.value}` +
                `（角色表: ${[...characterIds].join(", ")}；先在 characters 声明音色/模板）`,
            );
          }
          const text = reqStr(lineRaw, "text", lineWhere);
          if (!text.ok) return text;
          const subtitle = optStr(lineRaw, "subtitle", lineWhere);
          if (!subtitle.ok) return subtitle;
          lines.push({
            speaker: speaker.value,
            text: text.value,
            ...(subtitle.value !== undefined ? { subtitle: subtitle.value } : {}),
          });
          lineCount++;
        }
        shots.push({
          id: shotId.value,
          ...(shotTitle.value !== undefined ? { title: shotTitle.value } : {}),
          visual: visual.value,
          lines,
        });
      }
      acts.push({ id: actId.value, title: actTitle.value, shots });
    }
    episodes.push({ id: epId.value, title: epTitle.value, acts });
  }
  if (lineCount > MAX_SCENES_PER_RENDER) {
    return bad(
      `对白 ${lineCount} 句超单次渲染上限 ${MAX_SCENES_PER_RENDER} 场景` +
        `（每句一场景）；出路：按集拆脚本分段渲染（尚未产生配音花费）`,
    );
  }
  const providerId = optStr(raw, "providerId", "script");
  if (!providerId.ok) return providerId;
  const generationProviderId = optStr(raw, "generationProviderId", "script");
  if (!generationProviderId.ok) return generationProviderId;
  return ok({
    projectId: projectId.value,
    title: title.value,
    seed: seed.value,
    ...(canvas ? { canvas } : {}),
    ...(rights !== undefined ? { rightsRequirement: rights } : {}),
    ...(licenseReq !== undefined ? { licenseRequirement: licenseReq } : {}),
    ...(providerId.value !== undefined ? { providerId: providerId.value } : {}),
    ...(generationProviderId.value !== undefined
      ? { generationProviderId: generationProviderId.value }
      : {}),
    ...(shared.value.variants ? { variants: shared.value.variants } : {}),
    ...(shared.value.budget ? { budget: shared.value.budget } : {}),
    characters,
    episodes,
  });
}

function parseShotVisual(
  raw: unknown,
  where: string,
  characterIds: ReadonlySet<string>,
): Result<ComicShotVisual> {
  if (raw === undefined) return ok({ kind: "code" });
  if (!isRecord(raw)) return bad(`${where}.visual 必须是对象`);
  switch (raw["kind"]) {
    case "code":
      return ok({ kind: "code" });
    case "generation": {
      const prompt = reqStr(raw, "prompt", `${where}.visual`);
      if (!prompt.ok) return prompt;
      if (raw["mediaKind"] !== "image" && raw["mediaKind"] !== "video") {
        return bad(`${where}.visual.mediaKind 必须是 image|video`);
      }
      if (
        !Array.isArray(raw["characterIds"]) ||
        !raw["characterIds"].every((c) => typeof c === "string" && c !== "")
      ) {
        return bad(`${where}.visual.characterIds 必须是字符串数组`);
      }
      for (const id of raw["characterIds"] as string[]) {
        if (!characterIds.has(id)) {
          return bad(`${where}.visual 引用未定义角色: ${id}（先在 characters 声明）`);
        }
      }
      if (typeof raw["keyframe"] !== "boolean") {
        return bad(`${where}.visual.keyframe 必须是布尔（关键帧先批开关）`);
      }
      return ok({
        kind: "generation",
        prompt: prompt.value,
        mediaKind: raw["mediaKind"],
        characterIds: [...(raw["characterIds"] as string[])],
        keyframe: raw["keyframe"],
      });
    }
    case "file": {
      const file = reqStr(raw, "file", `${where}.visual`);
      const source = reqStr(raw, "source", `${where}.visual`);
      const license = reqStr(raw, "license", `${where}.visual`);
      if (!file.ok || !source.ok || !license.ok) {
        return bad(`${where}.visual 必须含 file/source/license（出处即数据，铁律 9）`);
      }
      if (raw["mediaKind"] !== "image" && raw["mediaKind"] !== "video") {
        return bad(`${where}.visual.mediaKind 必须是 image|video`);
      }
      if (raw["rights"] !== undefined && !isAssetRights(raw["rights"])) {
        return bad(`${where}.visual.rights 不合法（须为 commercial-confirmed|unconfirmed|unknown）`);
      }
      const generator = optStr(raw, "generator", `${where}.visual`);
      if (!generator.ok) return generator;
      const prompt = optStr(raw, "prompt", `${where}.visual`);
      if (!prompt.ok) return prompt;
      return ok({
        kind: "file",
        file: file.value,
        mediaKind: raw["mediaKind"],
        source: source.value,
        license: license.value,
        ...(raw["rights"] !== undefined ? { rights: raw["rights"] as AssetRights } : {}),
        ...(generator.value !== undefined ? { generator: generator.value } : {}),
        ...(prompt.value !== undefined ? { prompt: prompt.value } : {}),
      });
    }
    default:
      return bad(`${where}.visual.kind 必须是 generation|file|code`);
  }
}

export interface ComicDialogueStats {
  readonly episodes: number;
  readonly acts: number;
  readonly shots: number;
  readonly lines: number;
  readonly generationShots: number;
  readonly speakers: readonly {
    readonly id: string;
    readonly name: string;
    readonly voice: string;
    readonly lines: number;
  }[];
}

/**
 * 剧本摊平为生成配方脚本（纯函数）：每句对白一场景（配音主时钟、
 * 说话人字幕），镜头为生成组（同组共享一次履约）；竖屏为缺省画布。
 */
export function flattenComicDramaScript(script: ComicDramaScript): {
  readonly generated: GeneratedScript;
  readonly dialogue: ComicDialogueStats;
} {
  const byId = new Map(script.characters.map((c) => [c.id, c]));
  const scenes: GeneratedScene[] = [];
  const lineCounts = new Map<string, number>();
  let acts = 0;
  let shots = 0;
  let generationShots = 0;
  for (const episode of script.episodes) {
    for (const act of episode.acts) {
      acts++;
      for (const shot of act.shots) {
        shots++;
        if (shot.visual.kind === "generation") generationShots++;
        const groupId = `${episode.id}.${act.id}.${shot.id}`;
        for (const [index, line] of shot.lines.entries()) {
          const character = byId.get(line.speaker) as ComicCharacter;
          lineCounts.set(line.speaker, (lineCounts.get(line.speaker) ?? 0) + 1);
          scenes.push({
            id: `${groupId}.${index + 1}`,
            title: shot.title ?? `${episode.title} · ${act.title}`,
            subtitle: `${character.name}：${line.subtitle ?? line.text}`,
            narration: line.text,
            speaker: {
              id: character.id,
              name: character.name,
              voice: character.voice,
              ...(character.rate ? { rate: character.rate } : {}),
            },
            ...(shot.visual.kind === "generation"
              ? {
                  generation: {
                    prompt: shot.visual.prompt,
                    kind: shot.visual.mediaKind,
                    characterIds: [...shot.visual.characterIds],
                    keyframe: shot.visual.keyframe,
                    groupId,
                  },
                }
              : shot.visual.kind === "file"
                ? {
                    visual: {
                      file: shot.visual.file,
                      kind: shot.visual.mediaKind,
                      source: shot.visual.source,
                      license: shot.visual.license,
                      ...(shot.visual.rights ? { rights: shot.visual.rights } : {}),
                      ...(shot.visual.generator ? { generator: shot.visual.generator } : {}),
                      ...(shot.visual.prompt ? { prompt: shot.visual.prompt } : {}),
                    },
                  }
                : {}),
          });
        }
      }
    }
  }
  return {
    generated: {
      projectId: script.projectId,
      title: script.title,
      seed: script.seed,
      // 漫剧竖屏为缺省规格（多规格经 variants 派生）。
      canvas: script.canvas ?? { width: 720, height: 1280, fpsNum: 30, fpsDen: 1 },
      ...(script.rightsRequirement ? { rightsRequirement: script.rightsRequirement } : {}),
      ...(script.licenseRequirement ? { licenseRequirement: script.licenseRequirement } : {}),
      ...(script.providerId ? { providerId: script.providerId } : {}),
      ...(script.generationProviderId
        ? { generationProviderId: script.generationProviderId }
        : {}),
      ...(script.variants ? { variants: script.variants } : {}),
      ...(script.budget ? { budget: script.budget } : {}),
      characters: script.characters.map((c) => ({
        id: c.id,
        name: c.name,
        voice: c.voice,
        ...(c.rate ? { rate: c.rate } : {}),
        promptTemplate: c.promptTemplate,
        negativePrompt: c.negativePrompt,
        ...(c.referenceFiles ? { referenceFiles: c.referenceFiles } : {}),
      })),
      scenes,
    },
    dialogue: {
      episodes: script.episodes.length,
      acts,
      shots,
      lines: scenes.length,
      generationShots,
      speakers: script.characters.map((c) => ({
        id: c.id,
        name: c.name,
        voice: c.voice,
        lines: lineCounts.get(c.id) ?? 0,
      })),
    },
  };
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
  const { generated, dialogue } = flattenComicDramaScript(script);
  const result = await runGeneratedRecipe(store, bus, generated, ports, {
    outputName: "comic-drama.mp4",
    ...options,
  });
  return result.ok ? ok({ dialogue, result: result.value }) : result;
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
