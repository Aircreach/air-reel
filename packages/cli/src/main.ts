#!/usr/bin/env node
// cli：命令总线客户端 + 组合根（唯一组装具体实现的地方，docs/01）。
// 命令：init / recipe / apply / status / replay / render / qa / serve /
// studio / mcp / tts / cost
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  frameRate,
  ok,
  parseProjectId,
  parseSeed,
  type Result,
} from "@aircreach/air-reel-core";
import {
  commandSchema,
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
  type RenderPort,
} from "@aircreach/air-reel-platform";
import {
  createEdgeTtsProvider,
  edgeTtsProvenance,
} from "@aircreach/air-reel-providers-edge-tts";
import {
  continueGeneratedRecipe,
  parseExplainerScript,
  parseGeneratedScript,
  runExplainerFromFile,
  runExplainerRecipe,
  runGeneratedFromFile,
  type ExplainerPorts,
  type ExplainerScript,
  type GeneratedPorts,
} from "@aircreach/air-reel-recipes";
import { startStudioServer } from "@aircreach/air-reel-studio";
import { probeDurationSeconds } from "./ffmpeg.js";
import { measureProject, renderProject } from "./render.js";

const fail = (message: string): never => {
  console.error(`错误: ${message}`);
  process.exit(1);
};
const unwrap = <T>(r: Result<T>): T => (r.ok ? r.value : fail(r.error.message));
const req = (value: string | undefined, usage: string): string =>
  value === undefined ? fail(usage) : value;

const USAGE =
  "用法: air-reel <init|recipe|gen-recipe|gen-resume|dispatch|status|replay|render|qa|cost|serve|studio|mcp|tts> ...\n" +
  "  init   <root> <projectId> <title> [width height]  画布正偶数整数、≤8K\n" +
  "  recipe <root> <script.json> [outputName]  讲解配方一条命令（脚本→分镜→配音→渲染→QA）\n" +
  "  gen-recipe <root> <script.json> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             生成混排配方（聊天中介挂起待履约；关键帧默认不自批，停待审批）\n" +
  "  gen-resume <root> <projectId> [outputName] [--approver <name>] [--auto-approve]\n" +
  "             外部交付/审批后继续生成闭环\n" +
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
  return { store, bus, service: new AirReelService(store, bus, { render: renderPort }) };
}

/** 配方端口组装：edge-tts 配音 + 本管线渲染（cli 与 studio 共用）。 */
function makeRecipePorts(
  composition: Composition,
  script: ExplainerScript,
): ExplainerPorts {
  const { store, bus } = composition;
  const edgeTts = createEdgeTtsProvider({
    ...(script.voice ? { voice: script.voice } : {}),
    ...(script.rate ? { rate: script.rate } : {}),
  });
  return {
    narration: {
      contract: edgeTts.contract,
      synthesize: async (text) => {
        const result = await edgeTts.synthesize({ text });
        if (!result.ok) return result;
        return ok({
          audio: result.value.audio,
          mediaType: result.value.mediaType,
          wordBoundaries: result.value.boundaries.map((b) => ({
            text: b.text, offsetTicks: b.offsetTicks, durationTicks: b.durationTicks,
          })),
          attempts: result.value.attempts,
          cost: result.value.cost,
          provenance: edgeTtsProvenance(result.value, text),
        });
      },
    },
    render: async (projectId, outputName, options) => {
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
    },
    probeDurationSeconds,
  };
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
  composition: Composition,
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
      const result = unwrap(await provider.synthesize({ text }));
      await writeFile(output, result.audio);
      console.log(
        JSON.stringify(
          {
            output,
            bytes: result.audio.length,
            voice: result.voice,
            rate: result.rate,
            attempts: result.attempts,
            wallClockMs: result.wallClockMs,
            wordBoundaries: result.boundaries,
            rights: provider.contract.caps.rights,
            license: provider.contract.caps.license,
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

