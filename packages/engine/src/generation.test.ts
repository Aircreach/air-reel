import assert from "node:assert/strict";
import { test } from "node:test";
import { hashBytes } from "@aircreach/air-reel-core";
import type { GenerationRequest } from "@aircreach/air-reel-domain";
import {
  ProviderRegistry, cheapestPolicy, defaultMapError, defineProvider,
  executeWithFallback, negotiate, qualityPolicy, validateProviderContract,
  type ProviderContract,
} from "./index.js";

// 双假生成 Provider：聊天中介（无 generate，挂起交付）+ 自动 API
// （有 generate）。契约唯一接入面：注册即可，零核心改动。
const fakeChat = defineProvider({
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test chat-mediated" },
  },
  capabilities: [],
  determinism: "generative",
  fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
});
const fakeAuto = (healthy: boolean): ProviderContract => defineProvider({
  id: "fake-auto-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-confirmed",
    license: { class: "permissive", note: "test automatic" },
  },
  capabilities: [],
  determinism: "generative",
  fulfillment: "automatic-api",
  estimateCost: () => ({ currencyMinor: 50, quotaUnits: 1, wallClockMs: 1000 }),
  healthCheck: async () =>
    healthy ? { kind: "healthy" as const } : { kind: "down" as const, detail: "维护中" },
  mapError: defaultMapError,
  generate: async (request: GenerationRequest) => ({
    ok: true as const,
    value: {
      bytes: new TextEncoder().encode(`auto:${request.id}`),
      mediaType: request.mediaKind === "image" ? "image/png" : "video/mp4",
      license: "test-license", rights: "commercial-confirmed" as const,
      cost: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 900 },
    },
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
  assert.equal(validateProviderContract({ ...fakeChat, generate: "nope" }).ok, false);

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

test("协商降级：自动通道 down 时降级聊天中介并留痕", async () => {
  const ticket: GenerationRequest = {
    id: "gen-1", sceneId: "s1", stage: "visual", mediaKind: "generated-video",
    prompt: "p", negativePrompt: "",
    promptHash: hashBytes(new TextEncoder().encode("ph")),
    durationTicks: 600000, width: 1280, height: 720, referenceAssets: [],
    characterIds: [], characterFingerprint: hashBytes(new TextEncoder().encode("fp")),
    seed: "seed-1", providerId: "fake-auto-gen", fulfillment: "automatic-api",
    estimate: { currencyMinor: 50, quotaUnits: 1, wallClockMs: 1000 },
    baseRevision: 1, createdAtMs: 0, expiresAtMs: 100000,
  };
  const outcome = await executeWithFallback(
    request(), [fakeAuto(false), fakeChat], qualityPolicy,
    async (provider) => {
      if (provider.generate) {
        const r = await provider.generate(ticket);
        return r.ok
          ? { ok: true as const, value: { pending: provider.id } }
          : { ok: false as const, error: r.error };
      }
      return { ok: true as const, value: { pending: provider.id } };
    },
  );
  assert.ok(outcome.ok);
  assert.equal(outcome.result.providerId, "fake-chat-gen");
  assert.equal(outcome.result.attempts[0]?.outcome, "unhealthy");
  // 自动通道健康时直接生成
  const auto = fakeAuto(true);
  assert.ok(auto.generate);
  const generated = await auto.generate(ticket);
  assert.ok(generated.ok && generated.value.cost.quotaUnits === 1);
});
