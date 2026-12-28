#!/usr/bin/env node
// cli：命令总线客户端 + 组合根（唯一组装具体实现的地方，docs/01）。
// 命令：init / recipe / apply / status / replay / render / qa / serve /
// studio / mcp / tts / cost
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  err,
  frameRate,
  ok,
  parseProjectId,
  parseSeed,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import {
  bibleHash,
  commandSchema,
  compileShotPrompt,
  flattenScript,
  parseScriptIr,
  parseSeriesBible,
  stateHash,
  validateCanvasDimensions,
  type ProjectMeta,
} from "@aircreach/air-reel-domain";
import { defaultLoudnessTarget, judgeAll } from "@aircreach/air-reel-engine";
import {
  AirReelService,
  CommandBus,
  FileStore,
  serveMcpStdio,
  startHttpServer,
  validateOutputName,
  type RecipePort,
  type RenderPort,
} from "@aircreach/air-reel-platform";
import { createEdgeTtsProvider } from "@aircreach/air-reel-providers-edge-tts";
import {
  continueGeneratedRecipe,
  parseClipScript,
  parseComicDramaScript,
  parseExplainerScript,
  parseGeneratedScript,
  runClipFromFile,
  runClipRecipe,
  runComicDramaFromFile,
  runComicDramaRecipe,
  runExplainerFromFile,
  runExplainerRecipe,
  runGeneratedFromFile,
  type ClipPorts,
  type ExplainerPorts,
  type ExplainerScript,
  type GeneratedPorts,
} from "@aircreach/air-reel-recipes";
import { startStudioServer } from "@aircreach/air-reel-studio";
import { probeDurationSeconds } from "@aircreach/air-reel-providers-ffmpeg";
import { measureProject, renderProject, studioRenderChannels } from "./render.js";

const fail = (message: string): never => {
  console.error(`错误: ${message}`);
  process.exit(1);
};
const unwrap = <T>(r: Result<T>): T => (r.ok ? r.value : fail(r.error.message));
const req = (value: string | undefined, usage: string): string =>
  value === undefined ? fail(usage) : value;

const USAGE =
  "用法: air-reel <init|recipe|gen-recipe|gen-resume|comic-recipe|comic-resume|clip-recipe|bible-put|script-validate|shot-compile|dispatch|status|replay|render|qa|cost|serve|studio|mcp|tts> ...\n" +
  "  init   <root> <projectId> <title> [width height]  画布正偶数整数、≤8K\n" +
  "  recipe <root> <script.json> [outputName]  讲解配方一条命令（脚本→分镜→配音→渲染→QA）\n" +
  "  gen-recipe <root> <script.json> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             生成混排配方（聊天中介挂起待履约；关键帧默认不自批，停待审批）\n" +
  "  gen-resume <root> <projectId> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             外部交付/审批后继续生成闭环\n" +
  "  comic-recipe <root> <script.json> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             漫剧配方（系列圣经+剧本 IR→多音色配音→运镜编译→生成组关键帧先批→竖屏混排→QA）\n" +
  "  comic-resume <root> <projectId> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             漫剧外部交付/审批后继续生成闭环\n" +
  "  clip-recipe <root> <script.json>\n" +
  "             切片配方（长视频导入→tick 选段→每条 variant 裁切/重构图→字幕→QA）\n" +
  "  bible-put <root> <bible.json>             登记系列圣经版本（跨项目注册表）\n" +
  "  script-validate <root> <script.json>       剧本 IR 校验（script 含 bible+episodes 或纯 episodes）\n" +
  "  shot-compile <root> <script.json> <shotId> [camera-first|subject-first]\n" +
  "             镜头规格编译为通道提示词方言\n" +
  "  dispatch <root> <projectId> <command.json>  直落命令（绕提案审批，本地运维用）\n" +
  "  status <root> <projectId>\n" +
  "  cost   <root> <projectId>                 成本报告（账本实际/偏差/预算/区间）\n" +
  "  replay <root> <projectId>                 日志回放哈希校验\n" +
  "  render <root> <projectId> <output.mp4> [--variant <name>] [--provider <id>]\n" +
  "         [--license any|permissive-only] [--rights any|commercial-confirmed]\n" +
  "  qa     <root> <projectId> <file.mp4> [--variant <name>]\n" +
  "  serve  <root> [port]                      HTTP 工具面（默认 127.0.0.1:8730）\n" +
  "  studio <root> [port]                      Studio UI（默认 127.0.0.1:8731）\n" +
  "  mcp    <root>                             MCP stdio 工具面\n" +
  "  tts    <text> <output.mp3> [voice]        单句配音验证";

interface Composition {
  readonly store: FileStore;
  readonly bus: CommandBus;
  readonly service: AirReelService;
}

/** 组合根：渲染管线注入 RenderPort（HTTP/MCP/Studio 共用）。 */
function makeComposition(root: string): Composition {
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const renderPort: RenderPort = async (projectId, outputName, signal, options) => {
    const output = join(store.root, "projects", projectId, "renders", outputName);
    await mkdir(join(store.root, "projects", projectId, "renders"), { recursive: true });
    return renderProject(store, bus, projectId, output, {
      signal,
      variant: options.variant ?? null,
      ...(options.providerId ? { providerId: options.providerId } : {}),
      ...(options.proposalId ? { proposalId: options.proposalId } : {}),
      ...(options.licenseRequirement
        ? { licenseRequirement: options.licenseRequirement }
        : {}),
      ...(options.rightsRequirement ? { rightsRequirement: options.rightsRequirement } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    });
  };
  const core = { store, bus };
  const recipePort: RecipePort = async (kind, script, options) => {
    // 工具面脚本文件引用限制在 store 根内（contained 校验在配方内）。
    const baseDir = resolve(store.root);
    const author = options.author ?? "air";
    if (kind === "generation-resume") {
      const rawId = (script as Record<string, JsonValue>)["projectId"];
      if (typeof rawId !== "string") {
        return err({ kind: "validation", message: "generation-resume 需要 projectId" });
      }
      const projectId = parseProjectId(rawId);
      if (!projectId.ok) return projectId;
      const report = await continueGeneratedRecipe(
        store, bus,
        makeGeneratedPorts(core, {
          projectId: rawId, title: rawId, seed: "resume", scenes: [],
        }),
        {
          projectId: projectId.value,
          author,
          ...(options.approver ? { approver: options.approver } : {}),
          ...(options.autoApprove !== undefined ? { autoApprove: options.autoApprove } : {}),
          ...(options.outputName ? { outputName: options.outputName } : {}),
        },
      );
      return report.ok ? ok(JSON.parse(JSON.stringify(report.value)) as JsonValue) : report;
    }
    if (kind === "comic-drama") {
      const parsed = parseComicDramaScript(script);
      if (!parsed.ok) return parsed;
      const report = await runComicDramaRecipe(
        store, bus, parsed.value,
        makeGeneratedPorts(core, {
          projectId: parsed.value.projectId, title: parsed.value.title,
          seed: parsed.value.seed, scenes: [],
        }),
        {
          baseDir, author,
          ...(options.approver ? { approver: options.approver } : {}),
          ...(options.autoApprove !== undefined ? { autoApprove: options.autoApprove } : {}),
          ...(options.outputName ? { outputName: options.outputName } : {}),
        },
      );
      return report.ok ? ok(JSON.parse(JSON.stringify(report.value)) as JsonValue) : report;
    }
    const parsed = parseClipScript(script);
    if (!parsed.ok) return parsed;
    const report = await runClipRecipe(store, bus, parsed.value, makeClipPorts(core), {
      baseDir, author,
    });
    return report.ok ? ok(JSON.parse(JSON.stringify(report.value)) as JsonValue) : report;
  };
  return {
    store,
    bus,
    service: new AirReelService(store, bus, { render: renderPort, recipe: recipePort }),
  };
}

/** 配方渲染端口：本管线渲染 + 任务登记（全部配方共用一份）。 */
function makeRecipeRender(composition: Pick<Composition, "store" | "bus">): ExplainerPorts["render"] {
  const { store, bus } = composition;
  return async (projectId, outputName, options) => {
      const output = join(store.root, "projects", projectId, "renders", outputName);
      await mkdir(join(store.root, "projects", projectId, "renders"), { recursive: true });
      const outcome = await renderProject(store, bus, projectId, output, {
        variant: options.variant,
        ...(options.providerId ? { providerId: options.providerId } : {}),
        licenseRequirement: options.licenseRequirement,
        rightsRequirement: options.rightsRequirement,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      });
      // 配方渲染也登记任务：Studio 联系表/QA 与工具面渲染同一呈现。
      // 登记失败上抛，不假装任务已记录。
      const jobs = await store.readJobs(projectId);
      if (!jobs.ok) return jobs;
      {
        const jobId = `recipe-render-${options.variant ?? "base"}-${outputName}`;
        const written = await store.writeJobs(projectId, [
          ...jobs.value.filter((j) => j.id !== jobId),
          outcome.ok
            ? {
                id: jobId,
                kind: "render" as const,
                status: outcome.value.qaPass ? ("succeeded" as const) : ("qa-failed" as const),
                outputPath: outcome.value.outputPath,
                qaPass: outcome.value.qaPass,
                qaVerdicts: outcome.value.qaVerdicts,
                finalHash: outcome.value.finalHash,
                durationTicks: outcome.value.durationTicks,
                executed: outcome.value.executed,
                cached: outcome.value.cached,
                providerId: outcome.value.providerId,
                ...(options.variant ? { variant: options.variant } : {}),
              }
            : {
                id: jobId,
                kind: "render" as const,
                status: "failed" as const,
                detail: outcome.error.message,
                ...(options.variant ? { variant: options.variant } : {}),
              },
        ]);
        if (!written.ok) return written;
      }
      return outcome;
  };
}

/** 配方端口组装：edge-tts 配音 + 本管线渲染（cli 与 studio 共用）。 */
function makeRecipePorts(
  composition: Pick<Composition, "store" | "bus">,
  script: ExplainerScript,
): ExplainerPorts {
  return {
    // 配音端口即契约本身（ADR-016）：脚本音色/语速作 Provider 缺省；
    // 漫剧每句音色经 execute 请求覆盖（角色表音色）。
    narration: createEdgeTtsProvider({
      ...(script.voice ? { voice: script.voice } : {}),
      ...(script.rate ? { rate: script.rate } : {}),
    }),
    render: makeRecipeRender(composition),
    probeDurationSeconds,
  };
}

/** 切片端口：渲染 + 源时长探针（无配音）。 */
function makeClipPorts(composition: Pick<Composition, "store" | "bus">): ClipPorts {
  return { render: makeRecipeRender(composition), probeDurationSeconds };
}

function makeMeta(
  projectId: string,
  title: string,
  seed: string,
  width = 1280,
  height = 720,
): ProjectMeta {
  return {
    id: unwrap(parseProjectId(projectId)),
    title,
    seed: unwrap(parseSeed(seed)),
    canvas: { width, height, frameRate: unwrap(frameRate(30, 1)) },
  };
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["auto-approve"]);

/** 未知 flag 直接拒绝（拼写错误不静默吞掉）；allowed 为本命令合法集。 */
function parseFlags(
  args: readonly string[],
  allowed: readonly string[],
): {
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, string>>;
} {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (!allowed.includes(name)) fail(`未知参数 ${arg}\n${USAGE}`);
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = "true";
        continue;
      }
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) fail(`参数 ${arg} 缺值\n${USAGE}`);
      flags[name] = value as string;
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const checkedOutputName = (raw: string | undefined): string | undefined =>
  raw === undefined ? undefined : unwrap(validateOutputName(raw));

/** 生成配方端口：无真生成 Provider 注册（聊天中介挂起，适配层履约）。 */
function makeGeneratedPorts(
  composition: Pick<Composition, "store" | "bus">,
  script: ExplainerScript,
): GeneratedPorts {
  return { ...makeRecipePorts(composition, script), generationProviders: [] };
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case "init": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const title = req(positional[2], USAGE);
      const parseDim = (raw: string | undefined, fallback: number): number => {
        if (raw === undefined) return fallback;
        if (!/^\d+$/.test(raw)) fail(`画布尺寸必须是正偶数整数: ${raw}`);
        return Number(raw);
      };
      const width = parseDim(positional[3], 1280);
      const height = parseDim(positional[4], 720);
      unwrap(validateCanvasDimensions(width, height));
      const { bus } = makeComposition(root);
      const state = unwrap(
        await bus.createProject(makeMeta(projectId, title, "air-reel-seed", width, height)),
      );
      console.log(JSON.stringify({ project: state.meta.id, revision: state.revision }));
      return;
    }
    case "recipe": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const scriptPath = req(positional[1], USAGE);
      const outputName = checkedOutputName(positional[2]);
      const composition = makeComposition(root);
      const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
      const script = unwrap(parseExplainerScript(raw));
      const report = unwrap(
        await runExplainerFromFile(
          composition.store,
          composition.bus,
          scriptPath,
          makeRecipePorts(composition, script),
          {
            author: "air",
            ...(outputName ? { outputName } : {}),
            onStage: (stageName, detail) =>
              console.error(`[recipe] ${stageName}: ${detail}`),
          },
        ),
      );
      console.log(JSON.stringify(report, null, 2));
      if (!report.renders.every((r) => r.qaPass)) process.exit(1);
      return;
    }
    case "gen-recipe": {
      const { positional, flags } = parseFlags(args, ["approver", "auto-approve"]);
      const root = req(positional[0], USAGE);
      const scriptPath = req(positional[1], USAGE);
      const outputName = checkedOutputName(positional[2]);
      const composition = makeComposition(root);
      const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
      const script = unwrap(parseGeneratedScript(raw));
      const report = unwrap(
        await runGeneratedFromFile(
          composition.store, composition.bus, scriptPath,
          makeGeneratedPorts(composition, script),
          {
            author: "air",
            // 默认不代批：只有显式 --approver（与作者不同）或 --auto-approve 才代批。
            ...(flags["approver"] ? { approver: flags["approver"] } : {}),
            ...(flags["auto-approve"] ? { autoApprove: true } : {}),
            ...(outputName ? { outputName } : {}),
            onStage: (stageName, detail) =>
              console.error(`[gen-recipe] ${stageName}: ${detail}`),
          },
        ),
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.status === "completed" && !report.renders.every((r) => r.qaPass)) {
        process.exit(1);
      }
      return;
    }
    case "gen-resume": {
      const { positional, flags } = parseFlags(args, ["approver", "auto-approve"]);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const outputName = checkedOutputName(positional[2]);
      const composition = makeComposition(root);
      const report = unwrap(
        await continueGeneratedRecipe(
          composition.store, composition.bus,
          makeGeneratedPorts(composition, {
            projectId, title: projectId, seed: "resume", scenes: [],
          }),
          {
            projectId: unwrap(parseProjectId(projectId)),
            author: "air",
            ...(flags["approver"] ? { approver: flags["approver"] } : {}),
            ...(flags["auto-approve"] ? { autoApprove: true } : {}),
            ...(outputName ? { outputName } : {}),
            onStage: (stageName, detail) =>
              console.error(`[gen-resume] ${stageName}: ${detail}`),
          },
        ),
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.status === "completed" && !report.renders.every((r) => r.qaPass)) {
        process.exit(1);
      }
      return;
    }
    case "comic-recipe": {
      const { positional, flags } = parseFlags(args, ["approver", "auto-approve"]);
      const root = req(positional[0], USAGE);
      const scriptPath = req(positional[1], USAGE);
      const outputName = checkedOutputName(positional[2]);
      const composition = makeComposition(root);
      const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
      const script = unwrap(parseComicDramaScript(raw));
      const report = unwrap(
        await runComicDramaFromFile(
          composition.store, composition.bus, scriptPath,
          makeGeneratedPorts(composition, {
            projectId: script.projectId, title: script.title, seed: script.seed, scenes: [],
          }),
          {
            author: "air",
            ...(flags["approver"] ? { approver: flags["approver"] } : {}),
            ...(flags["auto-approve"] ? { autoApprove: true } : {}),
            ...(outputName ? { outputName } : {}),
            onStage: (stageName, detail) =>
              console.error(`[comic-recipe] ${stageName}: ${detail}`),
          },
        ),
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.result.status === "completed" && !report.result.renders.every((r) => r.qaPass)) {
        process.exit(1);
      }
      return;
    }
    case "comic-resume": {
      const { positional, flags } = parseFlags(args, ["approver", "auto-approve"]);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const outputName = checkedOutputName(positional[2]) ?? "comic-drama.mp4";
      const composition = makeComposition(root);
      const report = unwrap(
        await continueGeneratedRecipe(
          composition.store, composition.bus,
          makeGeneratedPorts(composition, {
            projectId, title: projectId, seed: "resume", scenes: [],
          }),
          {
            projectId: unwrap(parseProjectId(projectId)),
            author: "air",
            ...(flags["approver"] ? { approver: flags["approver"] } : {}),
            ...(flags["auto-approve"] ? { autoApprove: true } : {}),
            outputName,
            onStage: (stageName, detail) =>
              console.error(`[comic-resume] ${stageName}: ${detail}`),
          },
        ),
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.status === "completed" && !report.renders.every((r) => r.qaPass)) {
        process.exit(1);
      }
      return;
    }
    case "clip-recipe": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const scriptPath = req(positional[1], USAGE);
      const composition = makeComposition(root);
      const report = unwrap(
        await runClipFromFile(composition.store, composition.bus, scriptPath,
          makeClipPorts(composition), {
            author: "air",
            onStage: (stageName, detail) =>
              console.error(`[clip-recipe] ${stageName}: ${detail}`),
          }),
      );
      console.log(JSON.stringify(report, null, 2));
      if (!report.clips.every((c) => c.qaPass)) process.exit(1);
      return;
    }

    case "bible-put": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const biblePath = req(positional[1], USAGE);
      const { store } = makeComposition(root);
      await store.init();
      const raw: unknown = JSON.parse(await readFile(biblePath, "utf8")) as unknown;
      const bible = unwrap(parseSeriesBible(raw));
      const put = unwrap(await store.putBible(bible));
      console.log(JSON.stringify({
        bibleId: put.bible.id, version: put.bible.version,
        hash: bibleHash(put.bible), created: put.created,
      }, null, 2));
      return;
    }
    case "script-validate":
    case "shot-compile": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const scriptPath = req(positional[1], USAGE);
      const { store } = makeComposition(root);
      await store.init();
      const raw: unknown = JSON.parse(await readFile(scriptPath, "utf8")) as unknown;
      const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
      const bible = record["bible"] !== undefined
        ? unwrap(parseSeriesBible(record["bible"]))
        : undefined;
      const script = unwrap(parseScriptIr(
        { clock: record["clock"], episodes: record["episodes"], verificationShotId: record["verificationShotId"], takesPerShot: record["takesPerShot"] }, bible,
      ));
      if (command === "script-validate") {
        const flat = flattenScript(script);
        console.log(JSON.stringify({
          episodes: script.episodes.length, shots: flat.length,
          beats: flat.reduce((n, f) => n + f.shot.beats.length, 0),
          bible: bible ? { bibleId: bible.id, version: bible.version, hash: bibleHash(bible) } : null,
          shotIds: flat.map((f) => f.shot.id),
        }, null, 2));
        return;
      }
      if (!bible) fail("shot-compile 需要 script.bible（圣经模板合成）");
      const shotId = req(positional[2], USAGE);
      const dialectRaw = positional[3] ?? "subject-first";
      if (dialectRaw !== "camera-first" && dialectRaw !== "subject-first") {
        fail(`方言必须是 camera-first|subject-first: ${dialectRaw}`);
      }
      const flat = flattenScript(script).find((f) => f.shot.id === shotId);
      if (!flat) fail(`镜头不存在: ${shotId}`);
      const compiled = unwrap(compileShotPrompt(
        flat as NonNullable<typeof flat>, bible as NonNullable<typeof bible>,
        dialectRaw as "camera-first" | "subject-first",
      ));
      console.log(JSON.stringify(compiled, null, 2));
      return;
    }
    case "dispatch": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const commandPath = req(positional[2], USAGE);
      const { bus } = makeComposition(root);
      const id = unwrap(parseProjectId(projectId));
      const parsed = commandSchema.parse(
        JSON.parse(await readFile(commandPath, "utf8")) as unknown,
      );
      const state = unwrap(await bus.dispatch(id, unwrap(parsed)));
      console.log(JSON.stringify({ revision: state.revision, stateHash: stateHash(state) }));
      return;
    }
    case "status": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const { service } = makeComposition(root);
      const status = unwrap(await service.status(unwrap(parseProjectId(projectId))));
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    case "cost": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const { service } = makeComposition(root);
      const report = unwrap(await service.costReport(unwrap(parseProjectId(projectId))));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "replay": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const { bus } = makeComposition(root);
      const id = unwrap(parseProjectId(projectId));
      const first = unwrap(await bus.state(id));
      const second = unwrap(await bus.state(id));
      const hash = stateHash(first);
      console.log(
        JSON.stringify({
          revision: first.revision,
          stateHash: hash,
          replayEqual: hash === stateHash(second),
        }),
      );
      if (hash !== stateHash(second)) process.exit(1);
      return;
    }
    case "render": {
      const { positional, flags } = parseFlags(args, ["variant", "provider", "license", "rights"]);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const output = req(positional[2], USAGE);
      const license = flags["license"] ?? "any";
      const rights = flags["rights"] ?? "any";
      if (license !== "any" && license !== "permissive-only") fail(`--license 不合法: ${license}`);
      if (rights !== "any" && rights !== "commercial-confirmed") fail(`--rights 不合法: ${rights}`);
      const { store, bus } = makeComposition(root);
      const started = Date.now();
      const result = unwrap(
        await renderProject(store, bus, unwrap(parseProjectId(projectId)), output, {
          variant: flags["variant"] ?? null,
          ...(flags["provider"] ? { providerId: flags["provider"] } : {}),
          licenseRequirement: license as "any" | "permissive-only",
          rightsRequirement: rights as "any" | "commercial-confirmed",
          onProgress: (p) => console.error(`[render] ${p.done}/${p.total} ${p.current}`),
        }),
      );
      console.log(
        JSON.stringify(
          {
            output: result.outputPath,
            qa: result.qaPath,
            contactSheet: result.contactSheetPath,
            qaPass: result.qaPass,
            verdicts: result.verdicts,
            executed: result.executed,
            cached: result.cached,
            durationTicks: result.durationTicks,
            providerId: result.providerId,
            sceneProviders: result.sceneProviders,
            variant: result.variant,
            wallClockMs: Date.now() - started,
            finalHash: result.finalHash,
          },
          null,
          2,
        ),
      );
      if (!result.qaPass) process.exit(1);
      return;
    }
    case "qa": {
      const { positional, flags } = parseFlags(args, ["variant"]);
      const root = req(positional[0], USAGE);
      const projectId = req(positional[1], USAGE);
      const file = req(positional[2], USAGE);
      const { bus } = makeComposition(root);
      const measurements = unwrap(
        await measureProject(
          bus,
          unwrap(parseProjectId(projectId)),
          file,
          defaultLoudnessTarget,
          flags["variant"] ?? null,
        ),
      );
      const verdicts = judgeAll(measurements);
      console.log(JSON.stringify(verdicts, null, 2));
      if (!verdicts.every((v) => v.pass)) process.exit(1);
      return;
    }
    case "serve": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const port = positional[1] ? Number(positional[1]) : 8730;
      const { store, service } = makeComposition(root);
      await store.init();
      const started = await startHttpServer(service, port);
      console.log(
        JSON.stringify({ service: "air-reel", http: `http://127.0.0.1:${started.port}` }),
      );
      await new Promise<never>(() => undefined);
      return;
    }
    case "studio": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const port = positional[1] ? Number(positional[1]) : 8731;
      const composition = makeComposition(root);
      await composition.store.init();
      const started = await startStudioServer(
        {
          store: composition.store,
          bus: composition.bus,
          service: composition.service,
          // 通道列表注册表驱动（ADR-016）：组合根注入，studio 只收数据。
          channels: studioRenderChannels,
          runRecipe: (script, onStage) =>
            runExplainerRecipe(
              composition.store,
              composition.bus,
              script,
              makeRecipePorts(composition, script),
              { author: "air", baseDir: resolve(dirname(root)), onStage },
            ),
        },
        port,
      );
      console.log(
        JSON.stringify({
          service: "air-reel-studio",
          http: `http://127.0.0.1:${started.port}`,
        }),
      );
      await new Promise<never>(() => undefined);
      return;
    }
    case "mcp": {
      const { positional } = parseFlags(args, []);
      const root = req(positional[0], USAGE);
      const { store, service } = makeComposition(root);
      await store.init();
      await serveMcpStdio(service);
      return;
    }
    case "tts": {
      const { positional } = parseFlags(args, []);
      const text = req(positional[0], USAGE);
      const output = req(positional[1], USAGE);
      const provider = createEdgeTtsProvider(positional[2] ? { voice: positional[2] } : {});
      const result = unwrap(await provider.execute({ kind: "narration", text }));
      if (result.kind !== "narration") return fail(`配音产出 kind 不匹配: ${result.kind}`);
      await writeFile(output, result.bytes);
      console.log(
        JSON.stringify(
          {
            output,
            bytes: result.bytes.length,
            voice: result.provenance.params?.["voice"],
            rate: result.provenance.params?.["rate"],
            attempts: result.attempts,
            wallClockMs: result.cost.wallClockMs,
            wordBoundaries: result.wordBoundaries,
            rights: provider.caps.rights,
            license: provider.caps.license,
          },
          null,
          2,
        ),
      );
      return;
    }
    default:
      fail(USAGE);
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});

