#!/usr/bin/env node
// cli：命令总线客户端 + 组合根（唯一组装具体实现的地方，docs/01）。
// 命令：init / demo / apply / status / replay / render / qa / serve / mcp / tts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  frameRate,
  parseProjectId,
  parseSeed,
  type Result,
} from "@aircreach/air-reel-core";
import {
  commandSchema,
  stateHash,
  type ProjectMeta,
} from "@aircreach/air-reel-domain";
import { defaultLoudnessTarget, judgeAll } from "@aircreach/air-reel-engine";
import {
  AirReelService,
  CommandBus,
  FileStore,
  serveMcpStdio,
  startHttpServer,
  type RenderPort,
} from "@aircreach/air-reel-platform";
import { createEdgeTtsProvider } from "@aircreach/air-reel-providers-edge-tts";
import { runDemo } from "./demo.js";
import { measureProject, renderProject } from "./render.js";

const fail = (message: string): never => {
  console.error(`错误: ${message}`);
  process.exit(1);
};
const unwrap = <T>(r: Result<T>): T => (r.ok ? r.value : fail(r.error.message));
const req = (value: string | undefined, usage: string): string =>
  value === undefined ? fail(usage) : value;

const USAGE =
  "用法: air-reel <init|demo|apply|status|replay|render|qa|serve|mcp|tts> ...\n" +
  "  init   <root> <projectId> <title> [width height]\n" +
  "  demo   <root> <manifest.json>            协商真 TTS 配音 + 分镜建项目\n" +
  "  apply  <root> <projectId> <command.json>\n" +
  "  status <root> <projectId>\n" +
  "  replay <root> <projectId>                日志回放哈希校验\n" +
  "  render <root> <projectId> <output.mp4>\n" +
  "  qa     <root> <projectId> <file.mp4>\n" +
  "  serve  <root> [port]                     HTTP 工具面（默认 127.0.0.1:8730）\n" +
  "  mcp    <root>                            MCP stdio 工具面\n" +
  "  tts    <text> <output.mp3> [voice]       单句配音验证";

/** 组合根：把渲染管线注入 service 的 RenderPort（HTTP/MCP 共用）。 */
function makeService(root: string): { store: FileStore; bus: CommandBus; service: AirReelService } {
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const renderPort: RenderPort = async (projectId, outputName, signal) => {
    const output = join(store.root, "projects", projectId, "renders", outputName);
    await mkdir(join(store.root, "projects", projectId, "renders"), { recursive: true });
    return renderProject(store, bus, projectId, output, { signal });
  };
  return { store, bus, service: new AirReelService(store, bus, { render: renderPort }) };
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

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case "init": {
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const title = req(args[2], USAGE);
      const width = args[3] ? Number(args[3]) : 1280;
      const height = args[4] ? Number(args[4]) : 720;
      const { bus } = makeService(root);
      const state = unwrap(
        await bus.createProject(makeMeta(projectId, title, "air-reel-seed", width, height)),
      );
      console.log(JSON.stringify({ project: state.meta.id, revision: state.revision }));
      return;
    }
    case "demo": {
      const root = req(args[0], USAGE);
      const manifestPath = req(args[1], USAGE);
      const { store, bus } = makeService(root);
      const report = unwrap(await runDemo(store, bus, manifestPath));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    case "apply": {
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const commandPath = req(args[2], USAGE);
      const { bus } = makeService(root);
      const id = unwrap(parseProjectId(projectId));
      const parsed = commandSchema.parse(
        JSON.parse(await readFile(commandPath, "utf8")) as unknown,
      );
      const state = unwrap(await bus.dispatch(id, unwrap(parsed)));
      console.log(JSON.stringify({ revision: state.revision, stateHash: stateHash(state) }));
      return;
    }
    case "status": {
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const { service } = makeService(root);
      const status = unwrap(await service.status(unwrap(parseProjectId(projectId))));
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    case "replay": {
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const { bus } = makeService(root);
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
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const output = req(args[2], USAGE);
      const { store, bus } = makeService(root);
      const started = Date.now();
      const result = unwrap(
        await renderProject(store, bus, unwrap(parseProjectId(projectId)), output),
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
      const root = req(args[0], USAGE);
      const projectId = req(args[1], USAGE);
      const file = req(args[2], USAGE);
      const { bus } = makeService(root);
      const measurements = unwrap(
        await measureProject(
          bus,
          unwrap(parseProjectId(projectId)),
          file,
          defaultLoudnessTarget,
        ),
      );
      const verdicts = judgeAll(measurements);
      console.log(JSON.stringify(verdicts, null, 2));
      if (!verdicts.every((v) => v.pass)) process.exit(1);
      return;
    }
    case "serve": {
      const root = req(args[0], USAGE);
      const port = args[1] ? Number(args[1]) : 8730;
      const { store, service } = makeService(root);
      await store.init();
      const started = await startHttpServer(service, port);
      console.log(
        JSON.stringify({ service: "air-reel", http: `http://127.0.0.1:${started.port}` }),
      );
      await new Promise<never>(() => undefined);
      return;
    }
    case "mcp": {
      const root = req(args[0], USAGE);
      const { store, service } = makeService(root);
      await store.init();
      await serveMcpStdio(service);
      return;
    }
    case "tts": {
      const text = req(args[0], USAGE);
      const output = req(args[1], USAGE);
      const provider = createEdgeTtsProvider(args[2] ? { voice: args[2] } : {});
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
