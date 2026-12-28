import assert from "node:assert/strict";
import { test } from "node:test";
import { validateProviderContract } from "@aircreach/air-reel-engine";
import {
  EdgeTtsError,
  classifyError,
  createEdgeTtsProvider,
  escapeSsmlText,
  parseBoundaries,
  validateMp3Audio,
  validateSynthesisInput,
  type EdgeTtsTransport,
} from "./index.js";

const fakeTransport = (
  behavior: (call: number) => Promise<{ audio: Uint8Array; boundaries: never[] }>,
): { transport: EdgeTtsTransport; calls: () => number } => {
  let calls = 0;
  return {
    calls: () => calls,
    transport: {
      synthesize: async () => behavior(++calls),
    },
  };
};
const noSleep = async (): Promise<void> => undefined;
// 合法 MP3 帧：MPEG1 Layer III 128kbps/44100Hz，帧长 417 字节。
const mp3Frame = (): Uint8Array => {
  const frame = new Uint8Array(417);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  return frame;
};

test("契约：caps 权利显式声明/确定性/履约/成本向量，validate 通过", async () => {
  const { transport } = fakeTransport(async () => ({
    audio: mp3Frame(),
    boundaries: [],
  }));
  const provider = createEdgeTtsProvider({ transport, sleep: noSleep });
  assert.equal(provider.id, "edge-tts");
  assert.equal(provider.caps.rights, "commercial-unconfirmed");
  assert.ok(provider.caps.mediaKinds.includes("narration"));
  assert.equal(provider.determinism, "generative");
  assert.equal(provider.fulfillment, "automatic-api");
  assert.deepEqual(provider.capabilities, ["net"]);
  const cost = provider.estimateCost({ mediaKind: "narration", text: "你好世界" });
  assert.equal(cost.currencyMinor, 0);
  assert.equal(cost.quotaUnits, 4);
  assert.ok(cost.wallClockMs > 0);
  const health = await provider.healthCheck();
  assert.equal(health.kind, "healthy");
  const mapped = provider.mapError(new Error("429 too many requests"));
  assert.equal(mapped.kind, "provider");
  assert.match(mapped.message, /rate-limited/);
  assert.ok(validateProviderContract(provider).ok);
  assert.equal(typeof provider.execute, "function");
  // 异 kind 请求明确拒绝。
  const wrong = await provider.execute({
    kind: "visual-scene",
    input: {
      assetPath: "/tmp/a.png", visualKind: "image", subtitle: "s",
      durationTicks: 120000, width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
      workDir: "/tmp", sceneId: "s1", subtitleFontPx: 34, subtitleBottomPx: 52,
    },
  });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.error.message, /只支持 narration/);
});

test("合成：假传输成功、成本与出处、词边界 tick 量化", async () => {
  const transport: EdgeTtsTransport = {
    synthesize: async ({ voice, rate }) => {
      assert.equal(voice, "zh-CN-XiaoxiaoNeural");
      assert.equal(rate, "+0%");
      return {
        audio: mp3Frame(),
        boundaries: parseBoundaries(
          JSON.stringify({
            Metadata: [
              {
                Type: "WordBoundary",
                Data: {
                  Offset: 1000000,
                  Duration: 4750000,
                  text: { Text: "你好", Length: 2, BoundaryType: "WordBoundary" },
                },
              },
            ],
          }),
        ),
      };
    },
  };
  const provider = createEdgeTtsProvider({ transport, sleep: noSleep, now: () => 1000 });
  const result = await provider.execute({ kind: "narration", text: "你好" });
  assert.ok(result.ok);
  assert.equal(result.value.kind, "narration");
  if (result.value.kind !== "narration") return;
  assert.equal(result.value.attempts, 1);
  assert.equal(result.value.wordBoundaries.length, 1);
  assert.equal(result.value.wordBoundaries[0]?.offsetTicks, 12000); // 0.1s * 120000
  assert.equal(result.value.cost.quotaUnits, 2);
  // 出处在 execute 内组装：权利/音色/提示词齐全，调用方不拼。
  assert.match(result.value.provenance.license, /commercial-unconfirmed/);
  assert.equal(result.value.provenance.rights, "unconfirmed");
  assert.equal(result.value.provenance.params?.["voice"], "zh-CN-XiaoxiaoNeural");
  assert.equal(result.value.provenance.prompt, "你好");
});

test("重试：可重试错误退避后成功；不可重试立即失败", async () => {
  const flaky = fakeTransport(async (call) => {
    if (call < 3) throw new Error("ECONNRESET socket hang up");
    return { audio: mp3Frame(), boundaries: [] };
  });
  const delays: number[] = [];
  const provider = createEdgeTtsProvider({
    transport: flaky.transport,
    maxAttempts: 3,
    baseDelayMs: 100,
    sleep: async (ms) => {
      delays.push(ms);
    },
  });
  const result = await provider.execute({ kind: "narration", text: "重试测试" });
  assert.ok(result.ok);
  assert.equal(result.value.kind, "narration");
  if (result.value.kind !== "narration") return;
  assert.equal(result.value.attempts, 3);
  assert.deepEqual(delays, [100, 200]);

  const forbidden = fakeTransport(async () => {
    throw new Error("Unexpected server response: 403");
  });
  const provider2 = createEdgeTtsProvider({
    transport: forbidden.transport,
    maxAttempts: 3,
    sleep: noSleep,
  });
  const failed = await provider2.execute({ kind: "narration", text: "禁止" });
  assert.equal(failed.ok, false);
  assert.equal(forbidden.calls(), 1);
  if (!failed.ok) assert.match(failed.error.message, /\[auth\]/);
});

test("错误分类与输入校验、SSML 转义", () => {
  assert.equal(classifyError(new Error("429")).kind, "rate-limited");
  assert.equal(classifyError(new Error("403 Forbidden")).retryable, false);
  assert.equal(classifyError(new Error("connection timed out")).kind, "timeout");
  assert.equal(classifyError(new EdgeTtsError("network", "x", true)).kind, "network");
  assert.equal(validateSynthesisInput("", "zh-CN-XiaoxiaoNeural", "+0%").ok, false);
  assert.equal(validateSynthesisInput("你好", "not a voice", "+0%").ok, false);
  assert.equal(validateSynthesisInput("你好", "zh-CN-XiaoxiaoNeural", "fast").ok, false);
  assert.ok(validateSynthesisInput("你好", "zh-CN-XiaoxiaoNeural", "+10%").ok);
  assert.equal(escapeSsmlText(`<a & "b">`), "&lt;a &amp; &quot;b&quot;&gt;");
  // 粘连 JSON 对象序列解析
  const two = parseBoundaries(
    '{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":0,"Duration":10000000,"text":{"Text":"一"}}}]}{"Metadata":[{"Type":"SentenceBoundary","Data":{"Offset":0,"Duration":1,"text":{"Text":"句"}}}]}',
  );
  assert.equal(two.length, 1);
  assert.equal(two[0]?.durationTicks, 120000);
});

test("MP3 完整性：完整帧通过，截断/空/非 MP3 拒绝", () => {
  const frame = mp3Frame();
  assert.ok(validateMp3Audio(frame).ok);
  assert.ok(validateMp3Audio(new Uint8Array([...frame, ...frame])).ok);
  assert.equal(validateMp3Audio(new Uint8Array(0)).ok, false);
  assert.equal(validateMp3Audio(frame.slice(0, 200)).ok, false, "截断尾帧");
  assert.equal(validateMp3Audio(new Uint8Array([1, 2, 3, 4, 5])).ok, false, "非 MP3");
  assert.equal(
    validateMp3Audio(new Uint8Array([...frame, 0x00, 0x01])).ok,
    false,
    "尾部垃圾字节",
  );
  // ID3v2 头 + 帧
  const id3 = new Uint8Array(10);
  id3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.ok(validateMp3Audio(new Uint8Array([...id3, ...frame])).ok);
});

test("合成：截断音频拒绝并重试，耗尽后失败不交付", async () => {
  const truncated = fakeTransport(async () => ({
    audio: mp3Frame().slice(0, 100),
    boundaries: [],
  }));
  const provider = createEdgeTtsProvider({
    transport: truncated.transport,
    maxAttempts: 2,
    sleep: noSleep,
  });
  const result = await provider.execute({ kind: "narration", text: "截断测试" });
  assert.equal(result.ok, false);
  assert.equal(truncated.calls(), 2);
  if (!result.ok) assert.match(result.error.message, /音频不完整/);
});
