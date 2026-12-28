// providers-ffmpeg：visual-scene 视觉镜头 Provider + FFmpeg 收尾/测量
// 工具函数（探针/响度/拼接归一化，组合根编排时同包取用，ADR-016）。
// 子进程调用系统 FFmpeg：本机构建 --enable-gpl 为 GPL v2+ 二进制，
// caps.license.class 如实声明 copyleft，permissive-only 协商可硬过滤
// 本通道；子进程调用不传染本仓许可证、不随仓分发二进制（docs/04）。
// 产出物权利与工具许可分维（ADR-012）：视觉镜头产出是用户素材的
// 转码/混排，权利归素材本身并由渲染硬门逐项查素材 rights，FFmpeg
// 本身不限制产出用途，故 caps.rights=commercial-confirmed——商用门
// 查的是素材，不是把转码工具误报为权利未明示通道。
// 响度：loudnorm 两遍（先测后归一化），QA 以 LUFS/真峰值判定（engine/qa）。
import { spawn } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@aircreach/air-reel-core";
import {
  defaultMapError,
  remapSetptsExpression,
  type AutomaticProviderContract,
  type LoudnessTarget,
  type VisualSceneInput,
} from "@aircreach/air-reel-engine";

export type { VisualSceneInput };

export const FFMPEG_PROVIDER_ID = "ffmpeg";

/**
 * visual-scene 契约（唯一执行口 execute 判别联合，ADR-016）。
 * version 含系统 FFmpeg 版本口径（docs/04 登记本机 9.1）：实际探针
 * 指纹 ffmpegVersion() 另进动作缓存键，系统升级即失效旧缓存；
 * 登记版本变化时 bump 本字段。
 */
export const ffmpegProvider: AutomaticProviderContract = {
  id: FFMPEG_PROVIDER_ID,
  version: "ffmpeg-9.1-visual2",
  caps: {
    mediaKinds: ["visual-scene"],
    maxWidth: 7680,
    maxHeight: 4320,
    rights: "commercial-confirmed",
    firstLastFrame: false,
    maxReferenceImages: 0,
    maxConcurrency: 2,
    seedControl: "enforced",
    frameInterpolation: true,
    license: {
      class: "copyleft",
      note: "系统 FFmpeg 本机构建 --enable-gpl（GPL v2+，docs/04 登记）；子进程调用、不随仓分发，permissive-only 可过滤",
    },
  },
  capabilities: ["process", "fs-read", "fs-write"],
  determinism: "deterministic",
  fulfillment: "automatic-api",
  // 成本估计：libx264 medium 转码约 0.6 秒墙钟/秒成片（720p 口径），
  // 像素比缩放；账本实际墙钟如实记偏差。
  estimateCost: (request) => {
    const durationTicks = request.durationTicks ?? 120000;
    const width = request.width ?? 1280;
    const height = request.height ?? 720;
    const seconds = durationTicks / 120000;
    const pixelRatio = (width * height) / (1280 * 720);
    return {
      currencyMinor: 0,
      quotaUnits: 0,
      wallClockMs: Math.round(seconds * 600 * Math.max(0.4, pixelRatio)),
    };
  },
  healthCheck: async () => {
    const version = await ffmpegVersion();
    return version.ok
      ? { kind: "healthy" as const }
      : { kind: "down" as const, detail: `系统 FFmpeg 不可达: ${version.error.message}` };
  },
  mapError: defaultMapError,
  // 唯一执行口（ADR-016）：只处理 visual-scene 变体，异 kind 明确拒绝。
  execute: async (request) => {
    if (request.kind !== "visual-scene") {
      return err({
        kind: "validation",
        message: `ffmpeg 只支持 visual-scene 执行请求，收到 ${request.kind}`,
      });
    }
    const started = Date.now();
    const rendered = await renderVisualScene(request.input);
    if (!rendered.ok) return rendered;
    return ok({
      kind: "visual-scene" as const,
      bytes: rendered.value,
      mediaType: "video/mp4",
      cost: {
        currencyMinor: 0,
        quotaUnits: 0,
        wallClockMs: Math.max(0, Date.now() - started),
      },
    });
  },
};

export interface SubprocessOptions {
  readonly signal?: AbortSignal;
  /** 超时毫秒：到时杀进程组并 err。缺省按命令（ffmpeg 10 分钟）。 */
  readonly timeoutMs?: number;
  /** SIGTERM 后宽限毫秒，逾期 SIGKILL 进程组。缺省 5 秒。 */
  readonly killGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}
export interface SubprocessOutput {
  readonly stdout: string;
  readonly stderr: string;
}
export const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;
export const FFPROBE_TIMEOUT_MS = 30 * 1000;

/**
 * 子进程统一运行器：已 abort 立即拒绝不启动；超时参数化；
 * detached 进程组，取消/超时对负 pid 发 SIGTERM，宽限后 SIGKILL，
 * 孙进程不残留。stdout/stderr 尾部截断防内存膨胀。
 */
export function runSubprocess(
  command: string,
  args: readonly string[],
  options: SubprocessOptions = {},
): Promise<Result<SubprocessOutput>> {
  const timeoutMs = options.timeoutMs ?? FFMPEG_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? 5000;
  if (options.signal?.aborted) {
    return Promise.resolve(
      err({ kind: "capability", message: `${command} 已取消（未启动）` }),
    );
  }
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      ...(options.env ? { env: options.env } : {}),
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let failure: { kind: "capability" | "provider"; message: string } | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // 进程已退出
        }
      }
    };
    const terminate = (reason: { kind: "capability" | "provider"; message: string }): void => {
      if (failure || settled) return;
      failure = reason;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), killGraceMs);
    };
    const onAbort = (): void =>
      terminate({ kind: "capability", message: `${command} 已取消` });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(
        () =>
          terminate({
            kind: "provider",
            message: `${command} 超时（${timeoutMs}ms）已终止: ${stderr.slice(-600)}`,
          }),
        timeoutMs,
      );
    }
    child.stdout.on("data", (c: Buffer) => {
      stdout = (stdout + c.toString()).slice(-1_000_000);
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-16000);
    });
    const settle = (result: Result<SubprocessOutput>): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    child.on("error", (e) =>
      settle(failure ? err(failure) : err({ kind: "provider", message: e.message })),
    );
    child.on("close", (code) => {
      if (failure) return settle(err(failure));
      settle(
        code === 0
          ? ok({ stdout, stderr })
          : err({
              kind: "provider",
              message: `${command} 退出码 ${code}: ${stderr.slice(-1200)}`,
            }),
      );
    });
  });
}

export async function runFfmpeg(
  args: readonly string[],
  signal?: AbortSignal,
  options: Omit<SubprocessOptions, "signal"> = {},
): Promise<Result<string>> {
  const result = await runSubprocess("ffmpeg", ["-hide_banner", "-y", ...args], {
    ...options,
    ...(signal ? { signal } : {}),
    timeoutMs: options.timeoutMs ?? FFMPEG_TIMEOUT_MS,
  });
  return result.ok ? ok(result.value.stderr) : result;
}

let ffmpegVersionCache: Promise<Result<string>> | null = null;
/** FFmpeg 版本指纹（探针一次缓存）：进动作缓存键，升级即失效。 */
export function ffmpegVersion(): Promise<Result<string>> {
  ffmpegVersionCache ??= (async () => {
    const result = await runSubprocess("ffmpeg", ["-version"], {
      timeoutMs: FFPROBE_TIMEOUT_MS,
    });
    if (!result.ok) return result;
    const parsed = parseFfmpegVersion(result.value.stdout);
    return parsed
      ? ok(parsed)
      : err({ kind: "provider", message: "ffmpeg -version 输出不可解析" });
  })();
  return ffmpegVersionCache;
}
export function parseFfmpegVersion(output: string): string | null {
  const first = output.split("\n")[0]?.trim() ?? "";
  const match = /^ffmpeg version (\S+)/.exec(first);
  return match ? `ffmpeg-${match[1]}` : null;
}

export interface ProbeResult {
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
}
async function ffprobeJson(
  args: readonly string[],
  signal?: AbortSignal,
): Promise<Result<unknown>> {
  const out = await runSubprocess("ffprobe", ["-v", "error", ...args], {
    timeoutMs: FFPROBE_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  if (!out.ok) return out;
  try {
    return ok(JSON.parse(out.value.stdout) as unknown);
  } catch (e) {
    return err({ kind: "provider", message: `ffprobe 输出解析失败: ${String(e)}` });
  }
}
export async function probe(file: string, signal?: AbortSignal): Promise<Result<ProbeResult>> {
  const parsed = await ffprobeJson([
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-show_entries", "format=duration",
    "-of", "json", file,
  ], signal);
  if (!parsed.ok) return parsed;
  const data = parsed.value as {
    streams: { width: number; height: number }[];
    format: { duration: string };
  };
  const stream = data.streams[0];
  if (!stream) return err({ kind: "provider", message: `无视频流: ${file}` });
  return ok({
    durationSeconds: Number(data.format.duration),
    width: stream.width,
    height: stream.height,
  });
}
/** 音频/媒体时长（秒，边界浮点，调用方立即量化到 tick）。 */
export async function probeDurationSeconds(file: string, signal?: AbortSignal): Promise<Result<number>> {
  const parsed = await ffprobeJson([
    "-show_entries", "format=duration", "-of", "json", file,
  ], signal);
  if (!parsed.ok) return parsed;
  const duration = Number((parsed.value as { format: { duration: string } }).format.duration);
  return Number.isFinite(duration) && duration > 0
    ? ok(duration)
    : err({ kind: "provider", message: `时长不可测: ${file}` });
}

// ---- LUFS 测量与 loudnorm 归一化 ----
export interface LoudnessMeasurement {
  readonly integratedLufsX100: number;
  readonly truePeakDbX100: number;
  readonly loudnessRangeX100: number;
  readonly thresholdX100: number;
  readonly targetOffsetX100: number;
  /** 静音（input_i=-inf）：跳过归一化，QA 响度项按静音通过。数值字段为 0 占位。 */
  readonly silent: boolean;
}

/**
 * loudnorm 测量 JSON 解析（纯函数，测量解析层可测）：input_i=-inf
 * 即静音成片（纯代码无配音），返回 silent 测量而非报错整片。
 */
export function parseLoudnormMeasurement(
  stderr: string,
): Result<LoudnessMeasurement> {
  const jsonStart = stderr.lastIndexOf("{");
  const jsonEnd = stderr.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return err({ kind: "provider", message: "loudnorm 无 JSON 测量输出" });
  }
  let data: Record<string, string>;
  try {
    data = JSON.parse(stderr.slice(jsonStart, jsonEnd + 1)) as Record<string, string>;
  } catch {
    return err({ kind: "provider", message: "loudnorm JSON 解析失败" });
  }
  if (data["input_i"] === "-inf" || data["input_i"] === "-Infinity") {
    return ok({
      integratedLufsX100: 0,
      truePeakDbX100: 0,
      loudnessRangeX100: 0,
      thresholdX100: 0,
      targetOffsetX100: 0,
      silent: true,
    });
  }
  const integrated = parseX100(data["input_i"]);
  const truePeak = parseX100(data["input_tp"]);
  const range = parseX100(data["input_lra"]);
  const threshold = parseX100(data["input_thresh"]);
  const offset = parseX100(data["target_offset"]);
  if (integrated === null || truePeak === null || range === null || threshold === null || offset === null) {
    return err({
      kind: "provider",
      message: `loudnorm 测量不完整: ${JSON.stringify(data)}`,
    });
  }
  return ok({
    integratedLufsX100: integrated,
    truePeakDbX100: truePeak,
    loudnessRangeX100: range,
    thresholdX100: threshold,
    targetOffsetX100: offset,
    silent: false,
  });
}
const parseX100 = (raw: string | undefined): number | null => {
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
};

/** loudnorm 第一遍测量（EBU R128 集成响度/真峰值/LRA）。 */
export async function measureLoudness(
  file: string,
  target: LoudnessTarget,
  signal?: AbortSignal,
): Promise<Result<LoudnessMeasurement>> {
  const filter =
    `loudnorm=I=${target.integratedLufsX100 / 100}:TP=${target.truePeakMaxDbX100 / 100}` +
    `:LRA=11:print_format=json`;
  const result = await runFfmpeg(
    ["-i", file, "-vn", "-af", filter, "-f", "null", "-"],
    signal,
  );
  if (!result.ok) return result;
  return parseLoudnormMeasurement(result.value);
}

/**
 * loudnorm 第二遍归一化：视频流拷贝，只重编码音频。
 * 线性模式可行（增益后真峰值不超限）才用 linear，否则动态模式。
 */
export async function loudnormNormalize(
  input: string,
  output: string,
  target: LoudnessTarget,
  measured: LoudnessMeasurement,
  signal?: AbortSignal,
  durationSeconds?: number,
): Promise<Result<LoudnessMeasurement>> {
  if (measured.silent) {
    // 静音成片跳过归一化：流拷贝直出（时长裁剪照常），不整片报错。
    const copied = await runFfmpeg(
      [
        "-i", input,
        "-map", "0:v", "-map", "0:a",
        "-c", "copy",
        ...(durationSeconds !== undefined ? ["-t", durationSeconds.toFixed(6)] : []),
        output,
      ],
      signal,
    );
    return copied.ok ? ok(measured) : copied;
  }
  const gainX100 = target.integratedLufsX100 - measured.integratedLufsX100;
  // AAC 重编码真峰值会上冲：归一化 TP 目标留 0.5dB 余量，QA 阈值不变。
  const tpCeilingX100 = target.truePeakMaxDbX100 - 50;
  const linear = measured.truePeakDbX100 + gainX100 <= tpCeilingX100;
  const fmt = (v: number): string => (v / 100).toFixed(2);
  const filter =
    `loudnorm=I=${fmt(target.integratedLufsX100)}:TP=${fmt(tpCeilingX100)}:LRA=11` +
    `:measured_I=${fmt(measured.integratedLufsX100)}` +
    `:measured_TP=${fmt(measured.truePeakDbX100)}` +
    `:measured_LRA=${fmt(measured.loudnessRangeX100)}` +
    `:measured_thresh=${fmt(measured.thresholdX100)}` +
    `:offset=${fmt(measured.targetOffsetX100)}:linear=${linear ? "true" : "false"}` +
    `,aresample=48000`;
  const result = await runFfmpeg(
    [
      "-i", input,
      "-map", "0:v", "-map", "0:a",
      "-c:v", "copy",
      "-af", filter,
      "-c:a", "aac", "-b:a", "160k",
      ...(durationSeconds !== undefined ? ["-t", durationSeconds.toFixed(6)] : []),
      output,
    ],
    signal,
  );
  if (!result.ok) return result;
  return ok(measured);
}

// ---- 生成/导入画面镜头（图片/视频素材与代码镜头混排）----
const FONT_CANDIDATES = [
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
] as const;
async function findFont(): Promise<string | null> {
  for (const candidate of FONT_CANDIDATES) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 视觉镜头渲染：素材铺满画布（scale+crop）、帧率对齐、字幕烧录，
 * 输出无声 MP4（配音在 mux 步统一处理，与代码镜头同管线）。
 * 图片定格、视频循环补足/裁剪到镜头时长。输入形状即契约
 * VisualSceneInput（engine/contract，字幕布局由 engine/layout 派生）。
 */
export async function renderVisualScene(
  input: VisualSceneInput,
): Promise<Result<Uint8Array>> {
  const seconds = (input.durationTicks / 120000).toFixed(6);
  const fps = input.fpsDen === 1 ? String(input.fpsNum) : `${input.fpsNum}/${input.fpsDen}`;
  const subtitlePath = join(input.workDir, `${input.sceneId}-subtitle.txt`);
  const outputPath = join(input.workDir, `${input.sceneId}-visual.mp4`);
  try {
    await writeFile(subtitlePath, input.subtitle, "utf8");
  } catch (e) {
    return err({ kind: "io", message: e instanceof Error ? e.message : String(e) });
  }
  const font = await findFont();
  const filterPath = (p: string): string => p.replaceAll("\\", "/").replaceAll(":", "\\:");
  // 空字幕（无字幕模式）不烧录：不画空框冒充字幕轨。
  const drawtext = input.subtitle.trim() === ""
    ? null
    : `drawtext=${font ? `fontfile=${filterPath(font)}:` : ""}textfile=${filterPath(subtitlePath)}` +
      `:fontsize=${input.subtitleFontPx}:fontcolor=white:borderw=2:bordercolor=black@0.6` +
      `:box=1:boxcolor=black@0.65:boxborderw=12` +
      `:x=(w-text_w)/2:y=h-text_h-${input.subtitleBottomPx}`;
  // 重构图焦点：crop 位置按千分比在可裁余量内定位（500=居中）。
  const focusX = input.focusXPermille ?? 500;
  const focusY = input.focusYPermille ?? 500;
  const rescue = input.timeRemap
    ? `${remapSetptsExpression(input.timeRemap)},` +
      (input.timeRemap.interpolate === "minterpolate"
        ? `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:vsbmc=1,`
        : "")
    : "";
  const filter =
    rescue +
    `scale=${input.width}:${input.height}:force_original_aspect_ratio=increase,` +
    `crop=${input.width}:${input.height}:(in_w-out_w)*${focusX}/1000:(in_h-out_h)*${focusY}/1000,` +
    `setsar=1,fps=${fps},format=yuv420p` +
    (drawtext ? `,${drawtext}` : "");
  // 选段裁切：-ss 精确seek 到源片段起点且不循环（段长由配方越界
  // 校验保证，短于镜头时长时产出如实变短、QA 时长项判定）；
  // 无选段的生成/导入视频循环补足到镜头时长。
  const inputArgs =
    input.visualKind === "image"
      ? ["-loop", "1", "-t", seconds, "-i", input.assetPath]
      : input.trimStartTicks !== undefined
        ? ["-ss", (input.trimStartTicks / 120000).toFixed(6), "-t", seconds, "-i", input.assetPath]
        : ["-stream_loop", "-1", "-t", seconds, "-i", input.assetPath];
  const result = await runFfmpeg(
    [
      ...inputArgs,
      "-vf", filter,
      "-an",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18",
      "-r", fps,
      "-t", seconds,
      outputPath,
    ],
    input.signal,
  );
  if (!result.ok) return result;
  const { readFile } = await import("node:fs/promises");
  try {
    return ok(await readFile(outputPath));
  } catch (e) {
    return err({ kind: "io", message: e instanceof Error ? e.message : String(e) });
  }
}
