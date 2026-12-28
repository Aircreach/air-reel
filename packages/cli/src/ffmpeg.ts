// FFmpeg 收尾与测量（子进程调用系统 FFmpeg，GPL 二进制不传染，docs/04）。
// 响度：loudnorm 两遍（先测后归一化），QA 以 LUFS/真峰值判定（engine/qa）。
import { spawn } from "node:child_process";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@aircreach/air-reel-core";
import type { LoudnessTarget } from "@aircreach/air-reel-engine";

export function runFfmpeg(args: readonly string[], signal?: AbortSignal): Promise<Result<string>> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-y", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-16000);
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
          ? ok(stderr)
          : err({ kind: "provider", message: `ffmpeg 退出码 ${code}: ${stderr.slice(-1200)}` }),
      );
    });
  });
}

export interface ProbeResult {
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
}
async function ffprobeJson(args: readonly string[]): Promise<Result<unknown>> {
  const out = await new Promise<Result<string>>((resolve) => {
    const child = spawn("ffprobe", ["-v", "error", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    child.on("error", (e) => resolve(err({ kind: "provider", message: e.message })));
    child.on("close", (code) =>
      resolve(code === 0 ? ok(stdout) : err({ kind: "provider", message: `ffprobe 退出码 ${code}` })),
    );
  });
  if (!out.ok) return out;
  try {
    return ok(JSON.parse(out.value) as unknown);
  } catch (e) {
    return err({ kind: "provider", message: `ffprobe 输出解析失败: ${String(e)}` });
  }
}
export async function probe(file: string): Promise<Result<ProbeResult>> {
  const parsed = await ffprobeJson([
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-show_entries", "format=duration",
    "-of", "json", file,
  ]);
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
export async function probeDurationSeconds(file: string): Promise<Result<number>> {
  const parsed = await ffprobeJson([
    "-show_entries", "format=duration", "-of", "json", file,
  ]);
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
  const jsonStart = result.value.lastIndexOf("{");
  const jsonEnd = result.value.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return err({ kind: "provider", message: "loudnorm 无 JSON 测量输出" });
  }
  let data: Record<string, string>;
  try {
    data = JSON.parse(result.value.slice(jsonStart, jsonEnd + 1)) as Record<string, string>;
  } catch {
    return err({ kind: "provider", message: "loudnorm JSON 解析失败" });
  }
  const integrated = parseX100(data["input_i"]);
  const truePeak = parseX100(data["input_tp"]);
  const range = parseX100(data["input_lra"]);
  const threshold = parseX100(data["input_thresh"]);
  const offset = parseX100(data["target_offset"]);
  if (integrated === null || truePeak === null || range === null || threshold === null || offset === null) {
    return err({
      kind: "provider",
      message: `loudnorm 测量不完整（静音？）: ${JSON.stringify(data)}`,
    });
  }
  return ok({
    integratedLufsX100: integrated,
    truePeakDbX100: truePeak,
    loudnessRangeX100: range,
    thresholdX100: threshold,
    targetOffsetX100: offset,
  });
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

export interface VisualSceneInput {
  readonly assetPath: string;
  readonly visualKind: "image" | "video";
  readonly subtitle: string;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly fpsNum: number;
  readonly fpsDen: number;
  readonly workDir: string;
  readonly sceneId: string;
  /** 字幕安全区布局（engine/layout 派生，与代码镜头同一份）。 */
  readonly subtitleFontPx: number;
  readonly subtitleBottomPx: number;
}

/**
 * 视觉镜头渲染：素材铺满画布（scale+crop）、帧率对齐、字幕烧录，
 * 输出无声 MP4（配音在 mux 步统一处理，与代码镜头同管线）。
 * 图片定格、视频循环补足/裁剪到镜头时长。
 */
export async function renderVisualScene(
  input: VisualSceneInput,
  signal?: AbortSignal,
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
  const drawtext =
    `drawtext=${font ? `fontfile=${filterPath(font)}:` : ""}textfile=${filterPath(subtitlePath)}` +
    `:fontsize=${input.subtitleFontPx}:fontcolor=white:borderw=2:bordercolor=black@0.6` +
    `:box=1:boxcolor=black@0.65:boxborderw=12` +
    `:x=(w-text_w)/2:y=h-text_h-${input.subtitleBottomPx}`;
  const filter =
    `scale=${input.width}:${input.height}:force_original_aspect_ratio=increase,` +
    `crop=${input.width}:${input.height},setsar=1,fps=${fps},format=yuv420p,${drawtext}`;
  const inputArgs =
    input.visualKind === "image"
      ? ["-loop", "1", "-t", seconds, "-i", input.assetPath]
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
    signal,
  );
  if (!result.ok) return result;
  const { readFile } = await import("node:fs/promises");
  try {
    return ok(await readFile(outputPath));
  } catch (e) {
    return err({ kind: "io", message: e instanceof Error ? e.message : String(e) });
  }
}
