import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  frameRate,
  hashBytes,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  type JsonValue,
  type ProjectId,
} from "@aircreach/air-reel-core";
import { defaultMapError, planProject, type SuspendedProviderContract } from "@aircreach/air-reel-engine";
import { CommandBus } from "./bus.js";
import {
  DELIVER_MAX_BODY_BYTES,
  MAX_BODY_BYTES,
  PROPOSE_MAX_BODY_BYTES,
  bodyLimitForTool,
} from "./http.js";
import { runPlan, validateActionResult } from "./runner.js";
import { AirReelService, type ServicePorts } from "./service.js";
import { FileStore } from "./store.js";

const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"],
    maxWidth: 1920,
    maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
  },
  capabilities: [],
  determinism: "generative",
  fulfillment: "chat-mediated",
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

async function setup(ports: ServicePorts): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit3-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, { now: () => 1_000_000, ...ports });
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  const layerId = parseLayerId("structure");
  assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
  assert.ok(
    (
      await bus.createProject({
        id: id.value,
        title: "Demo",
        seed: seed.value,
        canvas: { width: 1280, height: 720, frameRate: rate.value },
      })
    ).ok,
  );
  assert.ok(
    (
      await bus.dispatch(id.value, {
        id: "cmd-0" as never,
        expectedRevision: 0,
        author: "air",
        reason: "结构",
        scope: "structure",
        reversibility: "reversible",
        body: {
          kind: "add-layer",
          layer: {
            id: layerId.value,
            strength: 10,
            scope: "structure",
            author: "air",
            locksScope: false,
            opinions: {
              scenes: [
                {
                  id: "s1",
                  title: "一",
                  subtitle: "字幕",
                  narration: "旁白",
                  durationTicks: 600000,
                  generation: { prompt: "雨巷", kind: "image", characterIds: [], keyframe: false },
                },
              ],
            },
          },
        },
      })
    ).ok,
  );
  return { root, store, bus, service, id: id.value, revision: 1 };
}

test("deliver 校验矩阵：mediaType/双给/base64/空白/params 覆盖/cost", async () => {
  const s = await setup({ generationProviders: [fakeChat] });
  try {
    const req = await s.service.requestGeneration(
      s.id,
      { sceneId: "s1", stage: "visual" },
      "req-1",
      s.revision,
    );
    assert.ok(req.ok);
    const fulfillmentId = (req.value as { fulfillment: { id: string } }).fulfillment.id;
    const good = {
      bytesBase64: Buffer.from("img-bytes").toString("base64"),
      mediaType: "image/png",
      license: "test-license",
      rights: "unconfirmed" as const,
      deliveredBy: "tester",
    };
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["mediaType 与 image 请求不匹配", { ...good, mediaType: "video/mp4" }, /mediaType.*不匹配/],
      ["mediaType 无子类型", { ...good, mediaType: "image/" }, /mediaType.*不匹配/],
      [
        "bytes 与 assetHash 双给",
        { ...good, assetHash: hashBytes(new TextEncoder().encode("x")) },
        /不得同时给/,
      ],
      ["base64 非法字符", { ...good, bytesBase64: "aGVsbG8!" }, /严格 base64/],
      ["base64 含空白", { ...good, bytesBase64: "aGVs bG8=" }, /严格 base64/],
      ["base64 非规范填充", { ...good, bytesBase64: "aGVsbG8" }, /严格 base64/],
      ["license 空白", { ...good, license: "   " }, /license/],
      ["deliveredBy 空白", { ...good, deliveredBy: " " }, /deliveredBy/],
      ["params 覆盖 source", { ...good, params: { source: "伪造" } }, /系统字段/],
      ["params 覆盖 cost", { ...good, params: { cost: "0" } }, /系统字段/],
      ["params 覆盖 requestId", { ...good, params: { requestId: "伪造" } }, /系统字段/],
      ["cost 负数", { ...good, cost: { quotaUnits: -1 } }, /非负整数/],
      ["cost 非整数", { ...good, cost: { wallClockMs: 1.5 } }, /非负整数/],
    ];
    for (const [index, [name, input, pattern]] of cases.entries()) {
      const result = await s.service.deliverFulfillment(
        s.id,
        fulfillmentId,
        input as never,
        `d-bad-${index}`,
        s.revision,
      );
      assert.equal(result.ok, false, name);
      if (!result.ok) assert.match(result.error.message, pattern, name);
    }
    // 全部拒绝后仍可正常交付（零副作用），params 补充字段保留、系统字段为平台值。
    const delivered = await s.service.deliverFulfillment(
      s.id,
      fulfillmentId,
      { ...good, params: { model: "fake-1" } },
      "d-good",
      s.revision,
    );
    assert.ok(delivered.ok, delivered.ok ? "" : delivered.error.message);
    const assets = await s.bus.assets(s.id);
    assert.ok(assets.ok);
    assert.equal(assets.value[0]?.provenance.source, "fake-chat-gen");
    assert.equal(assets.value[0]?.provenance.params?.["model"], "fake-1");
    assert.equal(assets.value[0]?.provenance.params?.["requestId"], fulfillmentId);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("generation_request：ttlMs 必须正整数", async () => {
  const s = await setup({ generationProviders: [fakeChat] });
  try {
    for (const [index, ttlMs] of [0, -1000, 1.5].entries()) {
      const result = await s.service.requestGeneration(
        s.id,
        { sceneId: "s1", stage: "visual", ttlMs },
        `req-ttl-${index}`,
        s.revision,
      );
      assert.equal(result.ok, false, `ttlMs=${ttlMs}`);
      if (!result.ok) assert.match(result.error.message, /ttlMs 必须是正整数/);
    }
    const okReq = await s.service.requestGeneration(
      s.id,
      { sceneId: "s1", stage: "visual", ttlMs: 60000 },
      "req-ttl-ok",
      s.revision,
    );
    assert.ok(okReq.ok);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("service render：并发上限 2，超限排队不拒绝，排队取消不执行", async () => {
  let active = 0;
  let maxActive = 0;
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const s = await setup({
    render: async (_id, outputName) => {
      active++;
      maxActive = Math.max(maxActive, active);
      started.push(outputName);
      await new Promise<void>((resolve) => gates.set(outputName, resolve));
      active--;
      return ok({
        outputPath: `/tmp/${outputName}`,
        qaPass: true,
        qaVerdicts: { pass: true },
        executed: [],
        cached: [],
        finalHash: "h",
        durationTicks: 600000,
        providerId: "fake",
        sceneProviders: [],
        variant: null,
      });
    },
  });
  try {
    const jobs: string[] = [];
    for (const name of ["a.mp4", "b.mp4", "c.mp4", "d.mp4"]) {
      const r = await s.service.render(s.id, name, `k-${name}`, s.revision);
      assert.ok(r.ok, name);
      jobs.push((r.value as { job: { id: string } }).job.id);
    }
    // 等前两个启动，第三、四个应排队未启动。
    for (let i = 0; i < 50 && started.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(started, ["a.mp4", "b.mp4"]);
    // 取消排队中的 d：不执行 port，落 cancelled。
    const cancelled = await s.service.cancel(s.id, jobs[3] as string, "k-cancel-d", s.revision);
    assert.ok(cancelled.ok);
    gates.get("a.mp4")?.();
    for (let i = 0; i < 50 && started.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(started, ["a.mp4", "b.mp4", "c.mp4"]);
    gates.get("b.mp4")?.();
    gates.get("c.mp4")?.();
    const finished = await Promise.all(jobs.map((jobId) => s.service.waitJob(s.id, jobId)));
    assert.ok(finished.every((f) => f.ok));
    assert.deepEqual(
      finished.map((f) => (f.ok ? f.value.status : "err")),
      ["succeeded", "succeeded", "succeeded", "cancelled"],
    );
    assert.equal(maxActive, 2);
    assert.ok(!started.includes("d.mp4"));
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("动作缓存：信封版本与形状校验，坏缓存 miss 重跑不假成功", async () => {
  const s = await setup({});
  try {
    const state = await s.bus.state(s.id);
    assert.ok(state.ok);
    const plan = planProject(state.value, {
      providerId: "fake",
      providerFingerprint: "fake@test-1",
      ffmpegVersion: "ffmpeg-test",
      loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
    });
    assert.ok(plan.ok);
    let calls = 0;
    const blob = hashBytes(new TextEncoder().encode("blob"));
    const handlers = {
      "render-scene": async () => {
        calls++;
        return ok({ blob, sceneId: "s1", providerId: "fake" });
      },
      concat: async () => {
        calls++;
        return ok({
          blob,
          loudnessBefore: { integratedLufsX100: -2000, truePeakDbX100: -300, silent: false },
        });
      },
      qa: async () => {
        calls++;
        return ok({
          pass: true,
          verdicts: [
            { checkId: "duration", pass: true, detail: "d", measured: "0", threshold: "1" },
          ],
          loudness: { integratedLufsX100: -1400, truePeakDbX100: -150, silent: false },
        });
      },
    };
    const first = await runPlan(plan.value, handlers, s.store, { concurrency: 2, maxActions: 10 });
    assert.ok(first.ok);
    assert.equal(calls, 3);
    const second = await runPlan(plan.value, handlers, s.store, { concurrency: 2, maxActions: 10 });
    assert.ok(second.ok);
    assert.equal(second.value.cached.length, 3);
    assert.equal(calls, 3);
    // 毒化 render-scene 缓存：旧裸值（无信封）直接 miss。
    const sceneAction = plan.value.actions.find((a) => a.kind === "render-scene");
    assert.ok(sceneAction);
    await writeFile(
      join(s.store.root, "cache", `${sceneAction.cacheKey}.json`),
      JSON.stringify({ blob, sceneId: "s1", providerId: "fake" }),
    );
    assert.equal(await s.store.cacheGet(sceneAction.cacheKey), null);
    // 信封版本对但形状坏（缺 providerId）：runner 校验 miss 重跑。
    await s.store.cachePut(sceneAction.cacheKey, { blob, sceneId: "s1" });
    const third = await runPlan(plan.value, handlers, s.store, { concurrency: 2, maxActions: 10 });
    assert.ok(third.ok);
    assert.equal(calls, 4, "只有毒化动作重跑");
    assert.equal(third.value.executed.length, 1);
    // 形状校验函数本身
    assert.equal(validateActionResult("render-scene", { blob, sceneId: "s1" }), false);
    assert.equal(validateActionResult("qa", { pass: true }), false);
    // maxActions 错误给出路
    const over = await runPlan(plan.value, handlers, s.store, { concurrency: 1, maxActions: 1 });
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.error.message, /出路：拆分项目/);
  } finally {
    await rm(s.root, { recursive: true, force: true });
  }
});

test("body 上限：propose/edit_propose 16MB、deliver 96MB、其余 1MB 共享常量", () => {
  assert.equal(bodyLimitForTool("propose"), PROPOSE_MAX_BODY_BYTES);
  assert.equal(bodyLimitForTool("edit_propose"), PROPOSE_MAX_BODY_BYTES);
  assert.equal(PROPOSE_MAX_BODY_BYTES, 16 * 1024 * 1024);
  assert.equal(bodyLimitForTool("fulfillment_deliver"), DELIVER_MAX_BODY_BYTES);
  assert.equal(bodyLimitForTool("status"), MAX_BODY_BYTES);
});

test("边界检查器负例：单引号/副作用/export-from/动态/相对逃逸/any 形/环/字样/tsx", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-boundary-"));
  const checker = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "tools",
    "check-boundaries.mjs",
  );
  const pkgs = [
    "core", "domain", "engine", "platform", "providers-hyperframes",
    "providers-edge-tts", "providers-remotion", "recipes", "studio", "cli",
  ];
  const runChecker = (): Promise<{ code: number; out: string }> =>
    new Promise((resolve) => {
      execFile(process.execPath, [checker, root], (error, stdout, stderr) => {
        resolve({
          code: error ? ((error as { code?: number }).code ?? 1) : 0,
          out: `${stdout}\n${stderr}`,
        });
      });
    });
  try {
    for (const pkg of pkgs) {
      await mkdir(join(root, "packages", pkg, "src"), { recursive: true });
      await writeFile(
        join(root, "packages", pkg, "package.json"),
        JSON.stringify({ name: `@aircreach/air-reel-${pkg}`, dependencies: {} }),
      );
      await writeFile(join(root, "packages", pkg, "src", "index.ts"), "export const x = 1;\n");
    }
    const clean = await runChecker();
    assert.equal(clean.code, 0, clean.out);
    // 逐例注入违规（字符串拼接避开本仓检查器对测试文件自身的扫描）。
    const q = "'";
    const spec = (name: string): string => `@aircreach/air-reel-${name}`;
    const cases: [string, string, string, RegExp][] = [
      ["单引号跨层", "core", `import { x } from ${q}${spec("domain")}${q};\n`, /跨层/],
      ["副作用 import", "core", `import ${q}${spec("engine")}${q};\n`, /跨层/],
      ["export-from", "domain", `export { x } from ${q}${spec("platform")}${q};\n`, /跨层/],
      ["动态 import", "engine", `export const load = () => import(${q}${spec("platform")}${q});\n`, /跨层/],
      ["相对逃逸", "platform", `import { x } from "${"../../" + "cli/src/main.js"}";\n`, /相对路径跨包逃逸/],
      ["Record any", "engine", `export type T = Record<string, ${"a" + "ny"}>;\n`, /禁止 any/],
      ["双重强转", "engine", `export const v = 1 ${"as unknown" + " as"} string;\n`, /禁止 any/],
      ["平台字样无豁免", "cli", `export const name = "${"Mu" + "se"}";\n`, /不许出现/],
    ];
    for (const [name, pkg, content, pattern] of cases) {
      const file = join(root, "packages", pkg, "src", "index.ts");
      await writeFile(file, content);
      const result = await runChecker();
      assert.equal(result.code, 1, `${name}: ${result.out}`);
      assert.match(result.out, pattern, name);
      await writeFile(file, "export const x = 1;\n");
    }
    // composition tsx 同样扫描
    await mkdir(join(root, "packages", "providers-remotion", "composition"), { recursive: true });
    await writeFile(
      join(root, "packages", "providers-remotion", "composition", "Entry.tsx"),
      `import { x } from ${q}${spec("platform")}${q};\nexport const y = x;\n`,
    );
    const tsx = await runChecker();
    assert.equal(tsx.code, 1, tsx.out);
    assert.match(tsx.out, /跨层/);
    await rm(join(root, "packages", "providers-remotion", "composition"), {
      recursive: true,
      force: true,
    });
    // 包级循环：core -> domain -> core
    await writeFile(
      join(root, "packages", "core", "src", "index.ts"),
      `import { x } from "${spec("domain")}";\nexport const y = x;\n`,
    );
    await writeFile(
      join(root, "packages", "domain", "src", "index.ts"),
      `import { x } from "${spec("core")}";\nexport const y = x;\n`,
    );
    const cycle = await runChecker();
    assert.equal(cycle.code, 1, cycle.out);
    assert.match(cycle.out, /循环依赖: core -> domain -> core|循环依赖: domain -> core -> domain/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
