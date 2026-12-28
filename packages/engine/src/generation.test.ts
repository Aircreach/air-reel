import assert from "node:assert/strict";
import { test } from "node:test";
import { err, hashBytes, ok } from "@aircreach/air-reel-core";
import type { GenerationRequest } from "@aircreach/air-reel-domain";
import {
  ProviderRegistry, cheapestPolicy, defaultMapError,
  executeWithFallback, negotiate, qualityPolicy, validateProviderContract,
  type AutomaticProviderContract,
  type SuspendedProviderContract,
} from "./index.js";

// 双假生成 Provider：聊天中介（无 execute，挂起交付）+ 自动 API
// （execute generation 变体）。契约唯一接入面：注册即可，零核心改动。
const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test chat-mediated" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
  },
  capabilities: [],
  determinism: "generative",
  fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};
const fakeAuto = (healthy: boolean): AutomaticProviderContract => ({
  id: "fake-auto-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-confirmed",
    license: { class: "permissive", note: "test automatic" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
  },
  capabilities: [],
  determinism: "generative",
  fulfillment: "automatic-api",
  estimateCost: () => ({ currencyMinor: 50, quotaUnits: 1, wallClockMs: 1000 }),
  healthCheck: async () =>
    healthy ? { kind: "healthy" as const } : { kind: "down" as const, detail: "维护中" },
  mapError: defaultMapError,
  execute: async (request) =>
    request.kind !== "generation"
      ? err({ kind: "validation", message: `fake-auto-gen 只支持 generation，收到 ${request.kind}` })
      : ok({
          kind: "generation" as const,
          bytes: new TextEncoder().encode(`auto:${request.request.id}`),
          mediaType: request.request.mediaKind === "image" ? "image/png" : "video/mp4",
          license: "test-license", rights: "commercial-confirmed" as const,
          cost: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 900 },
        }),
});

const request = (fulfillments?: readonly ("automatic-api" | "chat-mediated")[]) => ({
  mediaKind: "generated-video" as const, width: 1280, height: 720,
  rightsRequirement: "any" as const, licenseRequirement: "any" as const,
  ...(fulfillments ? { fulfillments } : {}),
});

test("双假生成 Provider 契约：注册校验、履约过滤、权利过滤", () => {
  const registry = new ProviderRegistry();
  assert.ok(registry.register(fakeChat).ok);
  assert.ok(registry.register(fakeAuto(true)).ok);
  // 旧 generate 字段出现即拒绝（零兼容）；挂起契约无 execute 键。
  assert.equal(validateProviderContract({ ...fakeChat, generate: "nope" }).ok, false);
  assert.equal("execute" in fakeChat, false);
  assert.ok(validateProviderContract(fakeChat).ok);
  assert.ok(validateProviderContract(fakeAuto(true)).ok);

  const all = negotiate(request(), registry.list(), cheapestPolicy);
  assert.equal(all.feasible.length, 2);
  const chatOnly = negotiate(request(["chat-mediated"]), registry.list(), cheapestPolicy);
  assert.deepEqual(chatOnly.feasible.map((p) => p.id), ["fake-chat-gen"]);
  assert.match(chatOnly.rejected[0]?.reason ?? "", /履约方式/);
  const commercial = negotiate(
    { ...request(), rightsRequirement: "commercial-confirmed" as const },
    registry.list(), cheapestPolicy,
  );
  assert.deepEqual(commercial.feasible.map((p) => p.id), ["fake-auto-gen"]);
});

test("降级执行：自动通道 down、聊天中介不进同步执行并留痕", async () => {
  const ticket: GenerationRequest = {
    id: "gen-1", sceneId: "s1", shotId: "s1", stage: "visual",
    candidateIndex: 0, anchorRole: null, verification: false,
    mediaKind: "generated-video",
    prompt: "p", negativePrompt: "",
    promptHash: hashBytes(new TextEncoder().encode("ph")),
    cues: [], quality: null, beatMap: null, budget: null, idempotencyKey: "k1",
    durationTicks: 600000, width: 1280, height: 720, referenceAssets: [],
    characterIds: [], characterFingerprint: hashBytes(new TextEncoder().encode("fp")),
    anchors: null, anchorMode: "none", degradationNote: null,
    seed: "seed-1", seedControl: "declared", handleTicks: { before: 60000, after: 60000 }, providerId: "fake-auto-gen", fulfillment: "automatic-api",
    estimate: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 1000 },
    baseRevision: 1, createdAtMs: 0, expiresAtMs: 100000,
    queueAttempts: 0, queueNextAttemptAtMs: 0, queueClaimedBy: null, queueClaimedAtMs: null, queueLastFailure: null,
  };
  // 自动通道 down + 聊天中介在可行集：挂起者 skipped 留痕、不假装自动，
  // 整体失败由调用方转请求单挂起交付。
  const outcome = await executeWithFallback(
    request(), { kind: "generation", request: ticket },
    [fakeAuto(false), fakeChat], qualityPolicy,
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.deepEqual(
      outcome.attempts.map((a) => `${a.providerId}:${a.outcome}`),
      ["fake-auto-gen:unhealthy", "fake-chat-gen:skipped"],
    );
    assert.match(outcome.attempts[1]?.detail ?? "", /挂起交付/);
  }
  // 自动通道健康时经 executeWithFallback 直接生成，产出收窄为 generation。
  const generated = await executeWithFallback(
    request(), { kind: "generation", request: ticket },
    [fakeAuto(true), fakeChat], qualityPolicy,
  );
  assert.ok(generated.ok);
  assert.equal(generated.result.providerId, "fake-auto-gen");
  assert.equal(generated.result.value.kind, "generation");
  assert.equal(generated.result.value.cost.quotaUnits, 1);
  assert.equal(new TextDecoder().decode(generated.result.value.bytes), "auto:gen-1");
  // 直调错变体明确拒绝，不静默产出别的形状。
  const wrongKind = await fakeAuto(true).execute({ kind: "narration", text: "x" });
  assert.equal(wrongKind.ok, false);
});
