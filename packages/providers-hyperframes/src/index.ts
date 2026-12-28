// providers-hyperframes：计划 AST 的 HyperFrames 解释器（插件环）。
// 只依赖契约包（engine）与 core，不认识平台实现。
// 环境约定（零期探针踩坑，docs/spike-2026-12-28.md）：
// Chrome 缓存放 /dev/shm 私有目录、TMPDIR 指工作盘，不靠手工 env。
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { err, ok, type Result } from "@aircreach/air-reel-core";
import {
  defaultMapError,
  defineProvider,
  type CodeSceneInput,
  type ProviderContract,
} from "@aircreach/air-reel-engine";
import { access } from "node:fs/promises";

export const hyperframesProvider: ProviderContract = defineProvider({
  id: "hyperframes",
  caps: {
    mediaKinds: ["code-scene"],
    maxWidth: 3840,
    maxHeight: 2160,
    rights: "commercial-confirmed",
    license: { class: "permissive", note: "HyperFrames Apache-2.0（docs/04 登记）" },
  },
  capabilities: ["process", "fs-read", "fs-write"],
  determinism: "deterministic",
  fulfillment: "automatic-api",
  // 成本估计：720p30 单 worker 约 2.3 秒墙钟/秒成片（零期实测），
  // 管线 2 并发下账本实测约 4.5x（二期），估计按 4.2x 计、像素比缩放。
  estimateCost: (request) => {
    const record =
      typeof request === "object" && request !== null && !Array.isArray(request)
        ? (request as Record<string, unknown>)
        : {};
    const durationTicks = typeof record["durationTicks"] === "number" ? record["durationTicks"] : 120000;
    const width = typeof record["width"] === "number" ? record["width"] : 1280;
    const height = typeof record["height"] === "number" ? record["height"] : 720;
    const seconds = durationTicks / 120000;
    const pixelRatio = (width * height) / (1280 * 720);
    return {
      currencyMinor: 0,
      quotaUnits: 0,
      wallClockMs: Math.round(seconds * 4200 * Math.max(0.4, pixelRatio)),
    };
  },
  healthCheck: async () => {
    try {
      await access(resolveBin());
      return { kind: "healthy" as const };
    } catch {
      return { kind: "down" as const, detail: "hyperframes 二进制不可达" };
    }
  },
  mapError: defaultMapError,
});

/** 代码镜头输入形状在 engine 契约（全部解释器共用，双通道可比）。 */
export type SceneRenderInput = CodeSceneInput;

const escapeHtml = (s: string): string =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** 场景 HTML：同一 composition 供预览与导出（铁律 7）。 */
export function sceneHtml(input: SceneRenderInput): string {
  const durationSeconds = (input.durationTicks / 120000).toFixed(6);
  const fps = input.fpsDen === 1 ? String(input.fpsNum) : `${input.fpsNum}/${input.fpsDen}`;
  return `<!doctype html>
<html lang="zh" data-resolution="landscape">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${input.width}, height=${input.height}" />
    <script src="assets/gsap.min.js"></script>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${input.width}px; height: ${input.height}px; overflow: hidden; background: #0b1020; }
      #root { width: 100%; height: 100%; position: relative; font-family: sans-serif; color: #fff; }
      .scene { position: absolute; inset: 0; display: flex; flex-direction: column;
               align-items: center; justify-content: center; gap: ${input.layout.gapPx}px; }
      .title { font-size: ${input.layout.titleFontPx}px; font-weight: 700; letter-spacing: -0.02em; text-align: center;
               padding: 0 ${input.layout.titlePaddingPx}px; line-height: 1.25; }
      .bar { width: 0; height: 8px; background: #6ee7ff; border-radius: 4px; }
      .subtitle { position: absolute; left: ${input.layout.subtitleSidePx}px; right: ${input.layout.subtitleSidePx}px;
                  bottom: ${input.layout.subtitleBottomPx}px; text-align: center;
                  font-size: ${input.layout.subtitleFontPx}px; line-height: 1.35; }
      .subtitle span { background: rgba(0,0,0,.65); padding: 10px 28px; border-radius: 10px; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${durationSeconds}"
         data-width="${input.width}" data-height="${input.height}" data-fps="${fps}">
      <section class="scene clip" data-start="0" data-duration="${durationSeconds}" data-track-index="0">
        <div class="title" id="t1">${escapeHtml(input.title)}</div>
        <div class="bar" id="bar1"></div>
      </section>
      <div class="subtitle clip" data-start="0" data-duration="${durationSeconds}" data-track-index="1">
        <span>${escapeHtml(input.subtitle)}</span></div>
    </div>
    <script>
      window.__timelines = window.__timelines || {};
      const tl = gsap.timeline({ paused: true });
      tl.fromTo("#t1", { opacity: 0, y: 50 }, { opacity: 1, y: 0, duration: 0.8, ease: "power3.out" }, 0.15);
      tl.to("#bar1", { width: ${input.layout.barWidthPx}, duration: Math.max(0.5, ${durationSeconds} - 1.2), ease: "none" }, 0.9);
      window.__timelines["main"] = tl;
    </script>
  </body>
</html>
`;
}

function resolveBin(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = require.resolve("hyperframes/package.json");
  return join(dirname(pkgPath), "bin", "hyperframes.mjs");
}
function resolveGsap(): string {
  const require = createRequire(import.meta.url);
  return require.resolve("gsap/dist/gsap.min.js");
}

export interface RenderSceneOptions {
  readonly workDir: string;
  readonly signal?: AbortSignal;
}

/** 真渲染一个代码镜头，返回 MP4 字节。 */
export async function renderScene(
  input: SceneRenderInput,
  options: RenderSceneOptions,
): Promise<Result<Uint8Array>> {
  const projectDir = join(options.workDir, `scene-${input.sceneId}`);
  const tmpDir = join(options.workDir, "tmp");
  const chromeCache = "/dev/shm/air-reel-hf-cache";
  try {
    await mkdir(join(projectDir, "assets"), { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    await mkdir(chromeCache, { recursive: true });
    await copyFile(resolveGsap(), join(projectDir, "assets", "gsap.min.js"));
    await writeFile(join(projectDir, "index.html"), sceneHtml(input));
    await writeFile(
      join(projectDir, "hyperframes.json"),
      JSON.stringify({ paths: { assets: "assets" }, media: { autoProxy: true } }),
    );
    const output = join(projectDir, "out.mp4");
    const fps = input.fpsDen === 1 ? String(input.fpsNum) : `${input.fpsNum}/${input.fpsDen}`;
    const result = await runProcess(
      process.execPath,
      [resolveBin(), "render", projectDir, "-o", output, "-f", fps, "-w", "1", "--quiet"],
      {
        ...process.env,
        TMPDIR: tmpDir,
        XDG_CACHE_HOME: chromeCache,
        PUPPETEER_CACHE_DIR: chromeCache,
        HYPERFRAMES_CACHE_DIR: chromeCache,
      },
      options.signal,
    );
    if (!result.ok) return result;
    return ok(await readFile(output));
  } catch (e) {
    return err({ kind: "provider", message: e instanceof Error ? e.message : String(e) });
  }
}

function runProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Result<void>> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.stdout.on("data", () => undefined);
    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => resolve(err({ kind: "provider", message: e.message })));
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      resolve(
        code === 0
          ? ok(undefined)
          : err({ kind: "provider", message: `hyperframes 退出码 ${code}: ${stderr.slice(-1000)}` }),
      );
    });
  });
}
