// providers-remotion：计划 AST 的 Remotion 解释器（插件环，只依赖契约）。
// 许可：Remotion 自有 source-available 许可证（个人/≤3 人/非营利免费，
// 更大营利组织付费，docs/04 登记）——caps.license.class 显式声明为
// source-available-restricted，permissive-only 协商硬过滤本通道；
// 产出物权利不受工具许可限制，rights 与 license 分维（ADR-012）。
// 环境约定（与 HyperFrames 探针同坑）：TMPDIR 指工作盘（/tmp 仅 512MB），
// Chrome Headless Shell 由 @remotion/renderer 下载到 node_modules/.remotion。
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "@remotion/bundler";
import {
  ensureBrowser,
  makeCancelSignal,
  renderMedia,
  selectComposition,
} from "@remotion/renderer";
import { err, hashBytes, ok, type CoreError, type Result } from "@aircreach/air-reel-core";
import type {
  AutomaticProviderContract,
  CodeSceneInput,
} from "@aircreach/air-reel-engine";

export const REMOTION_PROVIDER_ID = "remotion";
export const REMOTION_VERSION = "4.0.551";

export type RemotionErrorKind = "license" | "browser" | "bundle" | "render" | "cancelled" | "unknown";
export class RemotionRenderError extends Error {
  readonly kind: RemotionErrorKind;
  readonly retryable: boolean;
  constructor(kind: RemotionErrorKind, message: string, retryable: boolean) {
    super(message);
    this.name = "RemotionRenderError";
    this.kind = kind;
    this.retryable = retryable;
  }
}

export function classifyRemotionError(error: unknown): RemotionRenderError {
  if (error instanceof RemotionRenderError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (/license|licensing/.test(lower)) return new RemotionRenderError("license", message, false);
  if (/browser|chrome|chromium|download/.test(lower)) {
    return new RemotionRenderError("browser", message, true);
  }
  if (/webpack|bundle|compile|module not found/.test(lower)) {
    return new RemotionRenderError("bundle", message, false);
  }
  if (/cancel/.test(lower)) return new RemotionRenderError("cancelled", message, false);
  return new RemotionRenderError("render", message, true);
}

const compositionEntry = (): string =>
  join(dirname(fileURLToPath(import.meta.url)), "..", "composition", "entry.tsx");

export const remotionProvider: AutomaticProviderContract = {
  id: REMOTION_PROVIDER_ID,
  version: `remotion-${REMOTION_VERSION}`,
  caps: {
    mediaKinds: ["code-scene"],
    maxWidth: 3840,
    maxHeight: 2160,
    // 产出物权利不受工具许可限制（ADR-012 分维）。
    rights: "commercial-confirmed",
    firstLastFrame: false,
    maxReferenceImages: 0,
    seedControl: "enforced",
    frameInterpolation: false, maxConcurrency: 1,
    license: {
      class: "source-available-restricted",
      note: "Remotion 自有许可证：个人/≤3 人/非营利免费，更大营利组织付费（docs/04）",
    },
  },
  capabilities: ["process", "fs-read", "fs-write", "net"],
  determinism: "deterministic",
  fulfillment: "automatic-api",
  // 成本估计：二期双通道实测稳态约 3.4 秒墙钟/秒成片（720p30）；
  // 首次渲染另含 bundle/浏览器启动，账本偏差如实呈现。
  estimateCost: (request) => {
    const durationTicks = request.durationTicks ?? 120000;
    const width = request.width ?? 1280;
    const height = request.height ?? 720;
    const seconds = durationTicks / 120000;
    const pixelRatio = (width * height) / (1280 * 720);
    return {
      currencyMinor: 0,
      quotaUnits: 0,
      wallClockMs: Math.round(seconds * 3400 * Math.max(0.4, pixelRatio)),
    };
  },
  healthCheck: async () => {
    // 浅探活：composition 入口可达即健康；浏览器首次渲染时下载，
    // 不在协商期烧时间/流量（与 edge-tts 浅探活同一纪律）。
    try {
      await access(compositionEntry());
      return { kind: "healthy" as const };
    } catch {
      return { kind: "down" as const, detail: "remotion composition 入口不可达" };
    }
  },
  mapError: (error: unknown): CoreError => {
    const classified = classifyRemotionError(error);
    return { kind: "provider", message: `remotion[${classified.kind}] ${classified.message}` };
  },
  // 唯一执行口（ADR-016）：只处理 code-scene 变体，异 kind 明确拒绝。
  // bundle 缓存跨 job 共享：缺省落在 workDir 上两级（组合根 workDir
  // 布局 work/<project>/<variant>/<job>，与旧组合根注入位置一致），
  // 可用 AIR_REEL_REMOTION_BUNDLE_DIR 覆盖；已有 Chrome 可执行文件
  // 经 AIR_REEL_CHROME_EXECUTABLE 注入（旧组合根 env 约定移入包内）。
  execute: async (request) => {
    if (request.kind !== "code-scene") {
      return err({
        kind: "validation",
        message: `remotion 只支持 code-scene 执行请求，收到 ${request.kind}`,
      });
    }
    const started = Date.now();
    const rendered = await renderCodeScene(request.input, {
      workDir: request.workDir,
      bundleDir:
        process.env["AIR_REEL_REMOTION_BUNDLE_DIR"] ??
        join(request.workDir, "..", "..", "_remotion-bundle"),
      ...(process.env["AIR_REEL_CHROME_EXECUTABLE"]
        ? { browserExecutable: process.env["AIR_REEL_CHROME_EXECUTABLE"] }
        : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
    if (!rendered.ok) return rendered;
    return ok({
      kind: "code-scene" as const,
      bytes: rendered.value,
      mediaType: "video/mp4",
      cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: Math.max(0, Date.now() - started) },
    });
  },
};

/** props 映射：CodeSceneInput → composition props（键集由契约测试锁定）。 */
export function sceneProps(input: CodeSceneInput): Record<string, unknown> {
  return {
    sceneId: input.sceneId,
    title: input.title,
    subtitle: input.subtitle,
    durationTicks: input.durationTicks,
    width: input.width,
    height: input.height,
    fpsNum: input.fpsNum,
    fpsDen: input.fpsDen,
    layout: { ...input.layout },
  };
}

interface CodeSceneRenderOptions {
  readonly workDir: string;
  /** bundle 缓存目录（composition 静态，跨镜头/项目复用）；缺省 workDir 下。 */
  readonly bundleDir?: string;
  /**
   * 已有 Chrome Headless Shell 可执行文件；给定时跳过下载。
   * 缺省由 @remotion/renderer 下载到 node_modules/.remotion。
   */
  readonly browserExecutable?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { readonly done: number; readonly total: number }) => void;
}

// bundle 串行化：管线并发渲染多镜头时，同一 bundleDir 只许一个打包者。
const bundleLocks = new Map<string, Promise<string>>();
async function ensureBundle(bundleDir: string): Promise<string> {
  const existing = bundleLocks.get(bundleDir);
  if (existing) return existing;
  const promise = ensureBundleInner(bundleDir).finally(() => {
    bundleLocks.delete(bundleDir);
  });
  bundleLocks.set(bundleDir, promise);
  return promise;
}

async function ensureBundleInner(bundleDir: string): Promise<string> {
  const entry = compositionEntry();
  const codeScene = join(dirname(entry), "CodeScene.tsx");
  const sourceHash = hashBytes(
    new Uint8Array([
      ...(await readFile(entry)),
      ...(await readFile(codeScene)),
    ]),
  );
  const marker = join(bundleDir, ".air-reel-bundle-hash");
  try {
    const existing = await readFile(marker, "utf8");
    if (existing.trim() === sourceHash) {
      await access(join(bundleDir, "index.html"));
      return bundleDir;
    }
  } catch {
    // 无缓存或已失效，重新打包
  }
  await mkdir(bundleDir, { recursive: true });
  const serveUrl = await bundle({ entryPoint: entry, outDir: bundleDir });
  await writeFile(marker, sourceHash);
  return serveUrl;
}

// TMPDIR 串行锁：@remotion/bundler/renderer 无 TMPDIR 注入选项
// （envVariables 只进 composition，不影响子进程/Chrome 临时目录），
// 库只认 process.env.TMPDIR——故改全局 env 的整段用串行锁保护，
// 并行镜头在此排队而非互相覆盖 TMPDIR。锁内恢复原值。
let tmpdirChain: Promise<void> = Promise.resolve();
function withTmpdirLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tmpdirChain.then(fn, fn);
  tmpdirChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 真渲染一个代码镜头，返回 MP4 字节（无声，配音 mux 在管线统一处理）。 */
async function renderCodeScene(
  input: CodeSceneInput,
  options: CodeSceneRenderOptions,
): Promise<Result<Uint8Array>> {
  return withTmpdirLock(() => renderCodeSceneLocked(input, options));
}

async function renderCodeSceneLocked(
  input: CodeSceneInput,
  options: CodeSceneRenderOptions,
): Promise<Result<Uint8Array>> {
  const tmpDir = join(options.workDir, "tmp");
  const bundleDir = options.bundleDir ?? join(options.workDir, "remotion-bundle");
  const output = join(options.workDir, `remotion-${input.sceneId}.mp4`);
  const previousTmp = process.env["TMPDIR"];
  try {
    await mkdir(tmpDir, { recursive: true });
    await mkdir(options.workDir, { recursive: true });
    // bundler/renderer 子进程与 Chrome 临时文件走工作盘，不挤 /tmp。
    process.env["TMPDIR"] = tmpDir;
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "remotion 渲染已取消" });
    }
    if (!options.browserExecutable) await ensureBrowser();
    const serveUrl = await ensureBundle(bundleDir);
    const inputProps = sceneProps(input);
    const { cancelSignal, cancel } = makeCancelSignal();
    const onAbort = (): void => cancel();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const composition = await selectComposition({
        serveUrl,
        id: "code-scene",
        inputProps,
        cancelSignal,
        chromiumOptions: { gl: "angle" },
        ...(options.browserExecutable
          ? { browserExecutable: options.browserExecutable }
          : {}),
      });
      await renderMedia({
        composition,
        serveUrl,
        codec: "h264",
        outputLocation: output,
        inputProps,
        crf: 18,
        pixelFormat: "yuv420p",
        concurrency: 1,
        cancelSignal,
        chromiumOptions: { gl: "angle" },
        ...(options.browserExecutable
          ? { browserExecutable: options.browserExecutable }
          : {}),
        logLevel: "error",
        onProgress: ({ renderedFrames }) => {
          options.onProgress?.({ done: renderedFrames, total: composition.durationInFrames });
        },
      });
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "remotion 渲染已取消" });
    }
    return ok(await readFile(output));
  } catch (e) {
    if (options.signal?.aborted) {
      return err({ kind: "capability", message: "remotion 渲染已取消" });
    }
    const classified = classifyRemotionError(e);
    return err({
      kind: "provider",
      message: `remotion[${classified.kind}] ${classified.message}`,
    });
  } finally {
    if (previousTmp === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previousTmp;
  }
}
