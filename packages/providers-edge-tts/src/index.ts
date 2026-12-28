// providers-edge-tts：Edge Read Aloud 配音 Provider（插件环，只依赖契约）。
// 真合成经 msedge-tts（MIT，docs/04 登记）；词级边界随音频返回。
// 权利状态显式声明 commercial-unconfirmed：商用权利未获微软明示，
// 协商机制据此在商用导出时硬过滤本通道（engine/negotiate）。
// 环境约定（探针踩坑）：企业代理做 TLS 中间人时必须走 https_proxy CONNECT
// 并认 SSL_CERT_FILE 的 CA，否则证书校验失败——默认传输层自动处理，
// 组合根也可显式注入 proxyUrl/caPath/transport。
import { readFileSync, accessSync } from "node:fs";
import { HttpsProxyAgent } from "https-proxy-agent";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { err, ok, type CoreError, type Result } from "@aircreach/air-reel-core";
import {
  defineProvider,
  type HealthStatus,
  type ProviderContract,
} from "@aircreach/air-reel-engine";

export const EDGE_TTS_PROVIDER_ID = "edge-tts";
export const DEFAULT_VOICE = "zh-CN-XiaoxiaoNeural";
export const DEFAULT_RATE = "+0%";

export interface WordBoundary {
  readonly text: string;
  /** 偏移/时长原始单位 100ns（端点口径，保留可审计）。 */
  readonly offset100ns: number;
  readonly duration100ns: number;
  /** 量化到内核 tick（120000/s）：ticks = round(100ns * 3 / 250)。 */
  readonly offsetTicks: number;
  readonly durationTicks: number;
}

export interface SynthesisRequest {
  readonly text: string;
  readonly voice?: string;
  readonly rate?: string;
  readonly signal?: AbortSignal;
}
export interface SynthesisResult {
  readonly audio: Uint8Array;
  readonly mediaType: "audio/mpeg";
  readonly boundaries: readonly WordBoundary[];
  readonly voice: string;
  readonly rate: string;
  readonly attempts: number;
  readonly wallClockMs: number;
  readonly cost: {
    readonly currencyMinor: number;
    readonly quotaUnits: number;
    readonly wallClockMs: number;
  };
}

/** 传输层：真实现走 msedge-tts；测试注入假传输，不触网。 */
export interface EdgeTtsTransport {
  readonly synthesize: (request: {
    readonly text: string;
    readonly voice: string;
    readonly rate: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly audio: Uint8Array; readonly boundaries: readonly WordBoundary[] }>;
}

export type EdgeTtsErrorKind =
  | "auth"
  | "rate-limited"
  | "network"
  | "timeout"
  | "invalid-input"
  | "unknown";

/** Provider 私有错误分类：retryable 决定重试，mapError 再映射为 CoreError。 */
export class EdgeTtsError extends Error {
  readonly kind: EdgeTtsErrorKind;
  readonly retryable: boolean;
  constructor(kind: EdgeTtsErrorKind, message: string, retryable: boolean) {
    super(message);
    this.name = "EdgeTtsError";
    this.kind = kind;
    this.retryable = retryable;
  }
}

export function classifyError(error: unknown): EdgeTtsError {
  if (error instanceof EdgeTtsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (/\b(401|403)\b|unauthorized|forbidden/.test(lower)) {
    return new EdgeTtsError("auth", message, false);
  }
  if (/\b429\b|rate.?limit|too many/.test(lower)) {
    return new EdgeTtsError("rate-limited", message, true);
  }
  if (/timed? ?out|deadline|etimedout/.test(lower)) {
    return new EdgeTtsError("timeout", message, true);
  }
  if (/econn|enotfound|epipe|eproto|socket|network|websocket error|aborted/.test(lower)) {
    return new EdgeTtsError("network", message, true);
  }
  if (/invalid|voice.*not|unsupported/.test(lower)) {
    return new EdgeTtsError("invalid-input", message, false);
  }
  return new EdgeTtsError("unknown", message, true);
}

const VOICE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)+Neural$/;
const RATE_PATTERN = /^[+-]\d{1,3}%$/;
const MAX_TEXT_CHARS = 2000;

export function validateSynthesisInput(
  text: string,
  voice: string,
  rate: string,
): Result<{ readonly text: string; readonly voice: string; readonly rate: string }> {
  const trimmed = text.trim();
  if (trimmed === "") {
    return err({ kind: "validation", message: "配音文本不能为空" });
  }
  if ([...trimmed].length > MAX_TEXT_CHARS) {
    return err({ kind: "validation", message: `配音文本超过 ${MAX_TEXT_CHARS} 字上限，请分句` });
  }
  if (!VOICE_PATTERN.test(voice)) {
    return err({ kind: "validation", message: `音色名不合法: ${voice}` });
  }
  if (!RATE_PATTERN.test(rate)) {
    return err({ kind: "validation", message: `语速格式不合法（期望 +0% 形）: ${rate}` });
  }
  return ok({ text: trimmed, voice, rate });
}

/** SSML 文本转义：msedge-tts 原样拼进 SSML，不转义会被标记注入。 */
export const escapeSsmlText = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const toTicks = (value100ns: number): number => Math.round((value100ns * 3) / 250);

/** 解析 metadata 流的 JSON 对象序列（可能粘连），提取词边界并校验形状。 */
export function parseBoundaries(metadataText: string): readonly WordBoundary[] {
  const boundaries: WordBoundary[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  const objects: string[] = [];
  for (let i = 0; i < metadataText.length; i++) {
    const ch = metadataText[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        objects.push(metadataText.slice(start, i + 1));
        start = -1;
      }
    }
  }
  for (const objectText of objects) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(objectText) as unknown;
    } catch {
      continue;
    }
    const metadata = (parsed as { Metadata?: unknown }).Metadata;
    if (!Array.isArray(metadata)) continue;
    for (const item of metadata) {
      const entry = item as {
        Type?: unknown;
        Data?: { Offset?: unknown; Duration?: unknown; text?: { Text?: unknown } };
      };
      if (entry.Type !== "WordBoundary") continue;
      const offset = entry.Data?.Offset;
      const duration = entry.Data?.Duration;
      const text = entry.Data?.text?.Text;
      if (typeof offset !== "number" || typeof duration !== "number" || typeof text !== "string") {
        continue;
      }
      boundaries.push({
        text,
        offset100ns: offset,
        duration100ns: duration,
        offsetTicks: toTicks(offset),
        durationTicks: toTicks(duration),
      });
    }
  }
  return boundaries;
}

export interface EdgeTtsOptions {
  readonly transport?: EdgeTtsTransport;
  readonly voice?: string;
  readonly rate?: string;
  /** 总尝试次数（含首次），默认 3。 */
  readonly maxAttempts?: number;
  /** 退避基数毫秒：第 n 次重试前等 base * 2^(n-1)（确定性间隔，不抖动）。 */
  readonly baseDelayMs?: number;
  readonly attemptTimeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  /** 默认传输层代理/CA；缺省读 https_proxy/HTTPS_PROXY 与 SSL_CERT_FILE。 */
  readonly proxyUrl?: string;
  readonly caPath?: string;
  /** 深探活注入点；缺省为浅检查（配置可达性），不真合成烧配额。 */
  readonly healthProbe?: () => Promise<HealthStatus>;
}

export interface EdgeTtsProvider {
  readonly contract: ProviderContract;
  readonly synthesize: (request: SynthesisRequest) => Promise<Result<SynthesisResult>>;
}

function defaultTransport(options: EdgeTtsOptions): EdgeTtsTransport {
  const proxyUrl =
    options.proxyUrl ?? process.env["https_proxy"] ?? process.env["HTTPS_PROXY"];
  const caPath = options.caPath ?? process.env["SSL_CERT_FILE"];
  return {
    synthesize: async ({ text, voice, rate, signal }) => {
      let agent: HttpsProxyAgent<string> | undefined;
      if (proxyUrl) {
        const ca = caPath ? readFileSync(caPath) : undefined;
        agent = new HttpsProxyAgent(proxyUrl, ca ? { ca } : {});
      }
      const tts = new MsEdgeTTS({
        ...(agent ? { agent } : {}),
        connectionTimeoutMs: 30000,
        synthesisTimeoutMs: 90000,
      });
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
        wordBoundaryEnabled: true,
        sentenceBoundaryEnabled: false,
      });
      const { audioStream, metadataStream } = tts.toStream(escapeSsmlText(text), { rate });
      const chunks: Buffer[] = [];
      const metadataChunks: string[] = [];
      audioStream.on("data", (chunk: Buffer) => chunks.push(chunk));
      metadataStream?.on("data", (chunk: Buffer) => metadataChunks.push(chunk.toString("utf8")));
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          audioStream.destroy(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        audioStream.on("close", () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
        audioStream.on("error", (e: Error) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        });
      });
      const audio = Buffer.concat(chunks);
      if (audio.length === 0) {
        throw new EdgeTtsError("unknown", "端点返回空音频", true);
      }
      return { audio, boundaries: parseBoundaries(metadataChunks.join("")) };
    },
  };
}

export function createEdgeTtsProvider(options: EdgeTtsOptions = {}): EdgeTtsProvider {
  const transport = options.transport ?? defaultTransport(options);
  const defaultVoice = options.voice ?? DEFAULT_VOICE;
  const defaultRate = options.rate ?? DEFAULT_RATE;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 800;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 120000;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? (() => Date.now());

  const synthesize = async (
    request: SynthesisRequest,
  ): Promise<Result<SynthesisResult>> => {
    const valid = validateSynthesisInput(
      request.text,
      request.voice ?? defaultVoice,
      request.rate ?? defaultRate,
    );
    if (!valid.ok) return valid;
    const { text, voice, rate } = valid.value;
    const started = now();
    let lastError: EdgeTtsError | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (request.signal?.aborted) {
        return err({ kind: "capability", message: "配音合成已取消" });
      }
      const controller = new AbortController();
      const onOuterAbort = (): void => controller.abort();
      request.signal?.addEventListener("abort", onOuterAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
      try {
        const outcome = await transport.synthesize({
          text,
          voice,
          rate,
          signal: controller.signal,
        });
        const wallClockMs = Math.max(0, now() - started);
        return ok({
          audio: outcome.audio,
          mediaType: "audio/mpeg" as const,
          boundaries: outcome.boundaries,
          voice,
          rate,
          attempts: attempt,
          wallClockMs,
          cost: {
            currencyMinor: 0,
            quotaUnits: [...text].length,
            wallClockMs,
          },
        });
      } catch (e) {
        lastError = controller.signal.aborted && !request.signal?.aborted
          ? new EdgeTtsError("timeout", `单次合成超过 ${attemptTimeoutMs}ms`, true)
          : classifyError(e);
        if (!lastError.retryable || attempt === maxAttempts) break;
        await sleep(baseDelayMs * 2 ** (attempt - 1));
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onOuterAbort);
      }
    }
    const failure = lastError ?? new EdgeTtsError("unknown", "合成失败", false);
    return err({
      kind: "provider",
      message: `edge-tts[${failure.kind}] ${failure.message}`,
    });
  };

  const contract: ProviderContract = defineProvider({
    id: EDGE_TTS_PROVIDER_ID,
    caps: {
      mediaKinds: ["narration"],
      maxWidth: 0,
      maxHeight: 0,
      // 商用权利未获微软明示——显式声明，商用协商硬过滤（docs/04）。
      rights: "commercial-unconfirmed",
      // 工具许可与产出权利分维（ADR-012）：客户端 MIT，端点非官方。
      license: { class: "permissive", note: "msedge-tts MIT；端点为非官方 API" },
    },
    capabilities: ["net"],
    determinism: "generative",
    fulfillment: "automatic-api",
    estimateCost: (request) => {
      const record =
        typeof request === "object" && request !== null && !Array.isArray(request)
          ? (request as Record<string, unknown>)
          : {};
      const text = record["text"];
      const chars = typeof text === "string" ? [...text].length : 40;
      return { currencyMinor: 0, quotaUnits: chars, wallClockMs: 1500 + chars * 60 };
    },
    healthCheck: async (): Promise<HealthStatus> => {
      if (options.healthProbe) return options.healthProbe();
      // 浅探活：只查配置可达性（代理 URL 合法、CA 文件存在），不真合成。
      // 真失败在执行期由重试 + 协商降级处理并留痕。
      const proxyUrl =
        options.proxyUrl ?? process.env["https_proxy"] ?? process.env["HTTPS_PROXY"];
      const caPath = options.caPath ?? process.env["SSL_CERT_FILE"];
      try {
        if (proxyUrl) new URL(proxyUrl);
        if (proxyUrl && caPath) accessSync(caPath);
      } catch (e) {
        return {
          kind: "degraded",
          detail: `代理/CA 配置异常: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      return { kind: "healthy" };
    },
    mapError: (error: unknown): CoreError => {
      const classified = classifyError(error);
      return { kind: "provider", message: `edge-tts[${classified.kind}] ${classified.message}` };
    },
  });

  return { contract, synthesize };
}

/** 出处记录（结构兼容 domain Provenance；插件环不依赖 domain）。 */
export function edgeTtsProvenance(
  result: SynthesisResult,
  text: string,
): {
  readonly source: string;
  readonly license: string;
  readonly generator: string;
  readonly prompt: string;
  readonly params: Readonly<Record<string, string>>;
  readonly cost: SynthesisResult["cost"];
} {
  return {
    source: "Microsoft Edge Read Aloud endpoint via msedge-tts 2.1.1（非官方客户端）",
    license: "生成音频商用权利未获微软明示（commercial-unconfirmed），仅个人/内部用途",
    generator: "edge-tts",
    prompt: text,
    params: {
      voice: result.voice,
      rate: result.rate,
      wordBoundaries: String(result.boundaries.length),
      attempts: String(result.attempts),
    },
    cost: result.cost,
  };
}
