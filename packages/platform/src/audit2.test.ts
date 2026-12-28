import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  frameRate, ok, parseLayerId, parseProjectId, parseSeed, type JsonValue, type ProjectId,
} from "@aircreach/air-reel-core";
import { defaultMapError, type SuspendedProviderContract } from "@aircreach/air-reel-engine";
import { CommandBus } from "./bus.js";
import { HTTP_QUERY_ROUTES, HTTP_READ_ROUTES, HTTP_WRITE_ROUTES, startHttpServer } from "./http.js";
import { AirReelService, type ServicePorts } from "./service.js";
import { FileStore } from "./store.js";
import { findTool, toolDefs } from "./tools.js";

const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
  },
  capabilities: [], determinism: "generative", fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 700 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};

interface Setup {
  readonly root: string;
  readonly store: FileStore;
  readonly bus: CommandBus;
  readonly service: AirReelService;
  readonly id: ProjectId;
  readonly revision: number;
}

async function setup(ports: ServicePorts, opinions: Record<string, JsonValue> = {}): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, { now: () => 1_000_000, ...ports });
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  const layerId = parseLayerId("structure");
  assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
  assert.ok((await bus.createProject({
    id: id.value, title: "Demo", seed: seed.value,
    canvas: { width: 1280, height: 720, frameRate: rate.value },
  })).ok);
  assert.ok((await bus.dispatch(id.value, {
    id: "cmd-0" as never, expectedRevision: 0, author: "air", reason: "结构",
    scope: "structure", reversibility: "reversible",
    body: {
      kind: "add-layer",
      layer: {
        id: layerId.value, strength: 10, scope: "structure", author: "air",
        locksScope: false,
        opinions: {
          scenes: [{
            id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000,
            generation: { prompt: "雨巷", kind: "image", characterIds: [], keyframe: false },
          }],
          ...opinions,
        },
      },
    },
  })).ok);
  return { root, store, bus, service, id: id.value, revision: 1 };
}

const requestVisual = async (s: Setup, key: string) => {
  const r = await s.service.requestGeneration(
    s.id, { sceneId: "s1", stage: "visual" }, key, s.revision);
  assert.ok(r.ok, r.ok ? "" : r.error.message);
  return (r.value as { fulfillment: { id: string } }).fulfillment.id;
};

test("交付：rights 必填、实际成本缺省维回填预估、超预算拒绝零副作用、幂等不重判", async () => {
  const s = await setup({ generationProviders: [fakeChat] },
    { budget: { quotaUnits: 2 }, generationPlan: { takesPerShot: 1 } });
  try {
    const fulfillmentId = await requestVisual(s, "req-1");
    const bytesBase64 = Buffer.from("img-bytes").toString("base64");
    // 工具面缺 rights / rights 非法直接拒绝
    const tool = findTool("fulfillment_deliver");
    assert.ok(tool);
    assert.equal((await tool.execute(s.service, {
      projectId: "demo", fulfillmentId, bytesBase64, mediaType: "image/png",
      license: "x", deliveredBy: "tester", idempotencyKey: "d0", expectedRevision: 1,
    })).ok, false);
    assert.equal((await tool.execute(s.service, {
      projectId: "demo", fulfillmentId, bytesBase64, mediaType: "image/png",
      license: "x", rights: "free", deliveredBy: "tester",
      idempotencyKey: "d0b", expectedRevision: 1,
    })).ok, false);
    // 实际配额 5 > 预算 2：拒绝且零副作用（未登记/未记账/仍 requested）
    const over = await s.service.deliverFulfillment(s.id, fulfillmentId, {
      bytesBase64, mediaType: "image/png", license: "x", rights: "unconfirmed",
      deliveredBy: "tester", cost: { quotaUnits: 5 },
    }, "d-over", s.revision);
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.error.message, /超预算拒绝交付/);
    const assetsAfterReject = await s.bus.assets(s.id);
    assert.ok(assetsAfterReject.ok);
    assert.equal(assetsAfterReject.value.length, 0);
    const ledgerAfterReject = await s.store.readLedger(s.id);
    assert.ok(ledgerAfterReject.ok);
    assert.equal(ledgerAfterReject.value.length, 0);
    const records = await s.store.readFulfillments(s.id);
    assert.ok(records.ok);
    assert.equal(records.value[0]?.status, "requested");
    // 只给 currencyMinor：quota/wallClock 回填预估（1 / 700），不写 0
    const delivered = await s.service.deliverFulfillment(s.id, fulfillmentId, {
      bytesBase64, mediaType: "image/png", license: "x", rights: "unconfirmed",
      deliveredBy: "tester", cost: { currencyMinor: 10 },
    }, "d-1", s.revision);
    assert.ok(delivered.ok, delivered.ok ? "" : delivered.error.message);
    const assets = await s.bus.assets(s.id);
    assert.ok(assets.ok);
    assert.equal(assets.value[0]?.provenance.rights, "unconfirmed");
    assert.deepEqual(assets.value[0]?.provenance.cost, {
      currencyMinor: 10, quotaUnits: 1, wallClockMs: 700,
    });
    const ledger = await s.store.readLedger(s.id);
    assert.ok(ledger.ok);
    assert.deepEqual(ledger.value[0]?.actual, {
      currencyMinor: 10, quotaUnits: 1, wallClockMs: 700,
    });
    // 幂等重交付：同键同请求返回原结果，不重复记账
    const again = await s.service.deliverFulfillment(s.id, fulfillmentId, {
      bytesBase64, mediaType: "image/png", license: "x", rights: "unconfirmed",
      deliveredBy: "tester", cost: { currencyMinor: 10 },
    }, "d-1", s.revision);
    assert.ok(again.ok);
    const ledger2 = await s.store.readLedger(s.id);
    assert.ok(ledger2.ok);
    assert.equal(ledger2.value.length, 1);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("交付：数 MB 视频 base64 不栈溢出（分组重复正则回归）", async () => {
  const s = await setup({ generationProviders: [fakeChat] });
  try {
    const fulfillmentId = await requestVisual(s, "req-large");
    const bytesBase64 = Buffer.alloc(6 * 1024 * 1024, 7).toString("base64");
    const delivered = await s.service.deliverFulfillment(s.id, fulfillmentId, {
      bytesBase64, mediaType: "image/png", license: "x", rights: "unconfirmed",
      deliveredBy: "tester",
    }, "d-large", s.revision);
    assert.ok(delivered.ok, delivered.ok ? "" : delivered.error.message);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("空注册表：权利/许可/履约硬要求拒绝，无要求才聊天中介挂起", async () => {
  const s = await setup({});
  try {
    for (const [key, input] of [
      ["r1", { rightsRequirement: "commercial-confirmed" as const, providerId: "chat-x" }],
      ["r2", { licenseRequirement: "permissive-only" as const, providerId: "chat-x" }],
      ["r3", { fulfillments: ["automatic-api" as const], providerId: "chat-x" }],
    ] as const) {
      const r = await s.service.requestGeneration(
        s.id, { sceneId: "s1", stage: "visual", ...input }, key, s.revision);
      assert.equal(r.ok, false, key);
      if (!r.ok) assert.match(r.error.message, /无可行生成通道/);
    }
    const hung = await s.service.requestGeneration(s.id, {
      sceneId: "s1", stage: "visual", providerId: "chat-x",
      fulfillments: ["chat-mediated"],
    }, "r4", s.revision);
    assert.ok(hung.ok, hung.ok ? "" : hung.error.message);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("QA 失败 job 状态 qa-failed：产物保留、登记表可读、preview 可见", async () => {
  const s = await setup({
    render: async (_id, outputName) => ok({
      outputPath: join(s.root, outputName), qaPass: false,
      qaVerdicts: { pass: false, verdicts: [] }, executed: ["qa"], cached: [],
      finalHash: "a".repeat(64), durationTicks: 600000,
      providerId: "hyperframes", sceneProviders: [{ sceneId: "s1", providerId: "hyperframes" }],
      variant: null,
    }),
  });
  try {
    const started = await s.service.render(s.id, "out.mp4", "render-1", s.revision);
    assert.ok(started.ok);
    const jobId = (started.value as { job: { id: string } }).job.id;
    const job = await s.service.waitJob(s.id, jobId);
    assert.ok(job.ok);
    assert.equal(job.value.status, "qa-failed");
    assert.equal(job.value.qaPass, false);
    assert.ok(job.value.outputPath?.endsWith("out.mp4"));
    const jobs = await s.store.readJobs(s.id);
    assert.ok(jobs.ok);
    assert.equal(jobs.value[0]?.status, "qa-failed");
    const preview = await s.service.preview(s.id);
    assert.ok(preview.ok);
    assert.match(
      String((preview.value as { latestRenderPath?: string }).latestRenderPath ?? ""),
      /out\.mp4$/,
    );
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("传输面：Host/Origin/Content-Type 防护、playheadTick 非法 400、便捷路由全覆盖", async () => {
  // 路由与 toolDefs 一致性：读工具全在读路由，写工具全在写路由（create_project 除外走 POST /projects）
  const readTools = toolDefs.filter((t) => t.readOnly).map((t) => t.name).sort();
  assert.deepEqual([...Object.values(HTTP_READ_ROUTES), ...Object.values(HTTP_QUERY_ROUTES)].sort(), readTools);
  const writeTools = toolDefs
    .filter((t) => !t.readOnly && t.name !== "create_project").map((t) => t.name).sort();
  assert.deepEqual(Object.values(HTTP_WRITE_ROUTES).sort(), writeTools);

  const s = await setup({});
  const { server, port } = await startHttpServer(s.service, 0);
  const raw = (
    method: string, path: string, headers: Record<string, string>, body?: string,
  ): Promise<{ status: number; text: string }> =>
    new Promise((resolvePromise, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, method, path, headers },
        (res) => {
          let text = "";
          res.on("data", (c: Buffer) => { text += c.toString(); });
          res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  try {
    const base = `http://127.0.0.1:${port}`;
    // POST 非 JSON 拒绝
    const plain = await fetch(`${base}/tools/status`, {
      method: "POST", headers: { "content-type": "text/plain" },
      body: JSON.stringify({ projectId: "demo" }),
    });
    assert.equal(plain.status, 415);
    // 跨站 Origin 拒绝
    const evilOrigin = await fetch(`${base}/projects/demo/status`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(evilOrigin.status, 403);
    // loopback Origin 放行
    const localOrigin = await fetch(`${base}/projects/demo/status`, {
      headers: { origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(localOrigin.status, 200);
    // 非 loopback Host 拒绝（DNS rebinding）
    const evilHost = await raw("GET", "/projects/demo/status", { host: "evil.example" });
    assert.equal(evilHost.status, 403);
    // playheadTick 非法显式 400，不静默丢弃
    assert.equal((await fetch(`${base}/projects/demo/timeline?playheadTick=abc`)).status, 400);
    assert.equal((await fetch(`${base}/projects/demo/timeline?playheadTick=-1`)).status, 400);
    assert.equal((await fetch(`${base}/projects/demo/timeline?playheadTick=0`)).status, 200);
    // fulfillments 读便捷路由
    const fulfillments = await fetch(`${base}/projects/demo/fulfillments`);
    assert.equal(fulfillments.status, 200);
    // generation 便捷写路由：空注册表 + 商用要求 → provider 错误 502
    const gen = await fetch(`${base}/projects/demo/generation_request`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sceneId: "s1", stage: "visual", providerId: "chat-x",
        rightsRequirement: "commercial-confirmed",
        idempotencyKey: "g1", expectedRevision: 1,
      }),
    });
    assert.equal(gen.status, 502);
  } finally {
    server.close();
    await rm(s.root, { recursive: true, force: true });
  }
});

test("create_project 画布：奇数/超 8K 拒绝", async () => {
  const s = await setup({});
  try {
    const tool = findTool("create_project");
    assert.ok(tool);
    for (const [width, height] of [[641, 720], [1280, 719], [7682, 4320], [0, 720]]) {
      const r = await tool.execute(s.service, {
        projectId: "other", title: "X", seed: "s", width, height,
        fpsNum: 30, fpsDen: 1, idempotencyKey: `c-${width}x${height}`, expectedRevision: 0,
      });
      assert.equal(r.ok, false, `${width}x${height}`);
    }
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("status/cost 错误不吞：账本损坏、scenes 损坏显式 err；nextRenderRange 只取最近一次", async () => {
  const s = await setup({ generationProviders: [fakeChat] });
  try {
    const entry = (id: string, actionKind: string, wall: number) => ({
      id, actionKind, providerId: "hyperframes", sceneId: "s1",
      estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: wall },
      actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: wall },
      estimateSource: "provider-estimate" as const, outcome: "succeeded" as const,
      recordedAtMs: 1,
    });
    for (const e of [
      entry("l1", "render-scene", 1000), entry("l2", "render-scene", 1000),
      entry("l3", "concat", 7000), entry("l4", "qa", 1000),
      entry("l5", "render-scene", 3000), entry("l6", "concat", 7000),
      entry("l7", "qa", 1000),
    ]) {
      assert.ok((await s.store.appendLedger(s.id, e)).ok);
    }
    const cost = await s.service.costReport(s.id);
    assert.ok(cost.ok, cost.ok ? "" : cost.error.message);
    const range = (cost.value as {
      nextRenderRange: { low: { wallClockMs: number }; high: { wallClockMs: number } };
    }).nextRenderRange;
    // 基数=最近一次 3000（非历史合计 5000），偏差 0 → ±10% 展宽
    assert.equal(range.low.wallClockMs, 2700);
    assert.equal(range.high.wallClockMs, 3300);
    // 账本损坏：status/cost 显式 err，不报 overBudget=false 假健康
    await writeFile(
      join(s.root, "projects", "demo", "ledger.jsonl"),
      "{broken json\n{\"also\":1}\n",
    );
    assert.equal((await s.service.status(s.id)).ok, false);
    assert.equal((await s.service.costReport(s.id)).ok, false);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }

  const bad = await setup({}, { scenes: "not-an-array" });
  try {
    assert.equal((await bad.service.status(bad.id)).ok, false);
  } finally {
    await rm(bad.root, { recursive: true, force: true });
  }
});
