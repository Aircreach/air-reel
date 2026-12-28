import assert from "node:assert/strict";
import { test } from "node:test";
import { err, ok } from "@aircreach/air-reel-core";
import {
  cheapestPolicy,
  defaultMapError,
  executeWithFallback,
  negotiate,
  validateProviderContract,
  type AutomaticProviderContract,
  type CostEstimateRequest,
  type ProviderExecutionRequest,
} from "./index.js";

const base = (
  overrides: Partial<AutomaticProviderContract> = {},
): AutomaticProviderContract => ({
    id: "p-base",
    version: "test-1",
    caps: {
      mediaKinds: ["code-scene"],
      maxWidth: 1920,
      maxHeight: 1080,
      rights: "commercial-confirmed",
      license: { class: "permissive", note: "test" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
    },
    capabilities: ["process"],
    determinism: "deterministic",
    fulfillment: "automatic-api",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 100 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: defaultMapError,
    execute: async (request) =>
      request.kind !== "code-scene"
        ? err({ kind: "validation", message: `p-base 只支持 code-scene，收到 ${request.kind}` })
        : ok({
            kind: "code-scene" as const,
            bytes: new TextEncoder().encode("scene-bytes"),
            mediaType: "video/mp4",
            cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 100 },
          }),
    ...overrides,
  });
const executionRequest: ProviderExecutionRequest = {
  kind: "code-scene",
  input: {
    sceneId: "s1", title: "t", subtitle: "s", durationTicks: 600000,
    width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
    layout: {
      titleFontPx: 76, titlePaddingPx: 79, barWidthPx: 480, gapPx: 28,
      subtitleFontPx: 34, subtitleBottomPx: 52, subtitleSidePx: 79,
    },
  },
  workDir: "/tmp/air-reel-audit3",
};
const request = {
  mediaKind: "code-scene" as const,
  width: 1280,
  height: 720,
  durationTicks: 600000,
  rightsRequirement: "any" as const,
  licenseRequirement: "any" as const,
};

test("negotiate：estimateCost 收到真实请求摘要而非空对象", () => {
  const seen: CostEstimateRequest[] = [];
  const provider = base({
    estimateCost: (req) => {
      seen.push(req);
      return { currencyMinor: 0, quotaUnits: 0, wallClockMs: req.durationTicks ?? 0 };
    },
  });
  const result = negotiate(request, [provider], cheapestPolicy);
  assert.equal(result.chosen?.id, "p-base");
  assert.deepEqual(seen, [
    { mediaKind: "code-scene", width: 1280, height: 720, durationTicks: 600000 },
  ]);
});

test("negotiate：estimateCost 抛错/非法向量进 rejected 留痕不击穿", () => {
  const throwing = base({
    id: "throwing",
    estimateCost: () => {
      throw new Error("估价爆炸");
    },
  });
  const nan = base({
    id: "nan",
    estimateCost: () => ({ currencyMinor: Number.NaN, quotaUnits: 0, wallClockMs: 0 }),
  });
  const good = base({ id: "good" });
  const result = negotiate(request, [throwing, nan, good], cheapestPolicy);
  assert.equal(result.chosen?.id, "good");
  assert.equal(result.rejected.length, 2);
  assert.match(result.rejected[0]?.reason ?? "", /estimateCost 抛错: 估价爆炸/);
  assert.match(result.rejected[1]?.reason ?? "", /非法成本向量/);
});

test("fallback：degraded 不优先于 healthy，healthCheck 抛错归 down 留痕", async () => {
  const degradedCheap = base({
    id: "degraded-cheap",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 1 }),
    healthCheck: async () => ({ kind: "degraded" as const, detail: "限流中" }),
  });
  const healthyPricey = base({
    id: "healthy-pricey",
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 9999 }),
  });
  const outcome = await executeWithFallback(
    request, executionRequest,
    [degradedCheap, healthyPricey],
    cheapestPolicy,
  );
  assert.ok(outcome.ok);
  assert.equal(outcome.result.providerId, "healthy-pricey");

  const healthThrowing = base({
    id: "health-throwing",
    healthCheck: async () => {
      throw new Error("探活爆炸");
    },
  });
  const outcome2 = await executeWithFallback(
    request, executionRequest,
    [healthThrowing, healthyPricey],
    cheapestPolicy,
  );
  assert.ok(outcome2.ok);
  assert.equal(outcome2.result.providerId, "healthy-pricey");
  assert.match(
    outcome2.result.attempts.find((a) => a.providerId === "health-throwing")?.detail ?? "",
    /healthCheck 抛错: 探活爆炸/,
  );
});

test("fallback：mapError 抛错不击穿，失败留痕含原始错误", async () => {
  const bad = base({
    id: "bad-mapper",
    mapError: () => {
      throw new Error("映射爆炸");
    },
    execute: async () => {
      throw new Error("原始失败");
    },
  });
  const outcome = await executeWithFallback(request, executionRequest, [bad], cheapestPolicy);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.match(outcome.attempts[0]?.detail ?? "", /mapError 抛错/);
    assert.match(outcome.attempts[0]?.detail ?? "", /原始失败/);
  }
});

test("registry：契约校验矩阵（capabilities/画布/mediaKinds/execute/license/version）", () => {
  const good = base();
  assert.ok(validateProviderContract(good).ok);
  const cases: [string, unknown][] = [
    ["version 缺失", { ...good, version: undefined }],
    ["version 空白", { ...good, version: "  " }],
    ["capabilities 非法元素", { ...good, capabilities: ["teleport"] }],
    ["capabilities 重复", { ...good, capabilities: ["process", "process"] }],
    ["maxWidth 零", { ...good, caps: { ...good.caps, maxWidth: 0 } }],
    ["maxHeight 负数", { ...good, caps: { ...good.caps, maxHeight: -1 } }],
    ["maxWidth 无穷", { ...good, caps: { ...good.caps, maxWidth: Number.POSITIVE_INFINITY } }],
    ["mediaKinds 空", { ...good, caps: { ...good.caps, mediaKinds: [] } }],
    ["mediaKinds 重复", { ...good, caps: { ...good.caps, mediaKinds: ["image", "image"] } }],
    ["license note 空白", { ...good, caps: { ...good.caps, license: { class: "permissive", note: " " }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 } }],
    [
      "automatic-api 缺 execute",
      { ...good, execute: undefined },
    ],
    [
      "automatic-api execute 非函数",
      { ...good, execute: "nope" },
    ],
    [
      "chat-mediated 声明 execute（挂起假装自动）",
      { ...good, fulfillment: "chat-mediated", caps: { ...good.caps, mediaKinds: ["image"] } },
    ],
    [
      "manual-upload 声明 execute（挂起假装自动）",
      { ...good, fulfillment: "manual-upload", caps: { ...good.caps, mediaKinds: ["generated-video"] } },
    ],
    [
      "旧 generate 字段（automatic）",
      { ...good, generate: async () => ({ ok: false as const, error: new Error("x") }) },
    ],
    [
      "旧 generate 字段（chat-mediated）",
      {
        ...good, fulfillment: "chat-mediated", execute: undefined,
        caps: { ...good.caps, mediaKinds: ["image"] },
        generate: async () => ({ ok: false as const, error: new Error("x") }),
      },
    ],
  ];
  for (const [name, raw] of cases) {
    assert.equal(validateProviderContract(raw).ok, false, name);
  }
  // automatic 各 mediaKind 带 execute 合法（含 generation/visual-scene）；
  // 挂起契约无 execute 合法。
  for (const mediaKinds of [["image"], ["generated-video"], ["visual-scene"], ["narration"]] as const) {
    assert.ok(
      validateProviderContract({
        ...good,
        caps: { ...good.caps, mediaKinds: [...mediaKinds], maxWidth: 1920, maxHeight: 1080 },
      }).ok,
      mediaKinds.join(","),
    );
  }
  assert.ok(
    validateProviderContract({
      ...good, fulfillment: "chat-mediated", execute: undefined,
      caps: { ...good.caps, mediaKinds: ["image"] },
    }).ok,
  );
});
