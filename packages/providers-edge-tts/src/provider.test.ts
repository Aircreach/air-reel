import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EdgeTtsError,
  classifyError,
  createEdgeTtsProvider,
  edgeTtsProvenance,
  escapeSsmlText,
  parseBoundaries,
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

test("契约：caps 权利显式声明/确定性/履约/成本向量", async () => {
  const { transport } = fakeTransport(async () => ({
    audio: new Uint8Array([1, 2, 3]),
    boundaries: [],
  }));
  const provider = createEdgeTtsProvider({ transport, sleep: noSleep });
  assert.equal(provider.contract.id, "edge-tts");
  assert.equal(provider.contract.caps.rights, "commercial-unconfirmed");
  assert.ok(provider.contract.caps.mediaKinds.includes("narration"));
  assert.equal(provider.contract.determinism, "generative");
  assert.equal(provider.contract.fulfillment, "automatic-api");
  assert.deepEqual(provider.contract.capabilities, ["net"]);
  const cost = provider.contract.estimateCost({ text: "你好世界" });
  assert.equal(cost.currencyMinor, 0);
  assert.equal(cost.quotaUnits, 4);
  assert.ok(cost.wallClockMs > 0);
  const health = await provider.contract.healthCheck();
  assert.equal(health.kind, "healthy");
  const mapped = provider.contract.mapError(new Error("429 too many requests"));
  assert.equal(mapped.kind, "provider");
  assert.match(mapped.message, /rate-limited/);
});

test("合成：假传输成功、成本与出处、词边界 tick 量化", async () => {
  const transport: EdgeTtsTransport = {
    synthesize: async ({ voice, rate }) => {
      assert.equal(voice, "zh-CN-XiaoxiaoNeural");
      assert.equal(rate, "+0%");
      return {
        audio: new Uint8Array([0xff, 0xfb, 1, 2]),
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
  const result = await provider.synthesize({ text: "你好" });
  assert.ok(result.ok);
  assert.equal(result.value.attempts, 1);
  assert.equal(result.value.boundaries.length, 1);
  assert.equal(result.value.boundaries[0]?.offsetTicks, 12000); // 0.1s * 120000
  assert.equal(result.value.cost.quotaUnits, 2);
  const provenance = edgeTtsProvenance(result.value, "你好");
  assert.match(provenance.license, /commercial-unconfirmed/);
  assert.equal(provenance.params["voice"], "zh-CN-XiaoxiaoNeural");
});

test("重试：可重试错误退避后成功；不可重试立即失败", async () => {
  const flaky = fakeTransport(async (call) => {
    if (call < 3) throw new Error("ECONNRESET socket hang up");
    return { audio: new Uint8Array([1]), boundaries: [] };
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
  const result = await provider.synthesize({ text: "重试测试" });
  assert.ok(result.ok);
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
  const failed = await provider2.synthesize({ text: "禁止" });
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
