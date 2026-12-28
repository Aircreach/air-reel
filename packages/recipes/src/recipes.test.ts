import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { err, ok, parseProjectId } from "@aircreach/air-reel-core";
import { defaultMapError } from "@aircreach/air-reel-engine";
import { CommandBus, FileStore } from "@aircreach/air-reel-platform";
import {
  parseExplainerScript,
  runExplainerRecipe,
  type ExplainerPorts,
} from "./index.js";

test("脚本校验：合法通过、缺出处/坏变体/坏许可要求拒绝", () => {
  const good = parseExplainerScript({
    projectId: "demo",
    title: "Demo",
    seed: "seed-1",
    variants: [
      {
        name: "vertical",
        width: 720,
        height: 1280,
        subtitle: { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
      },
    ],
    budget: { wallClockMs: 600000 },
    scenes: [
      { id: "s1", title: "一", subtitle: "字幕", narration: "旁白" },
      {
        id: "s2", title: "二", subtitle: "字幕", narration: "旁白",
        visual: { file: "assets/a.png", kind: "image", source: "程序生成", license: "自有" },
      },
    ],
  });
  assert.ok(good.ok);
  assert.equal(good.value.variants?.[0]?.name, "vertical");
  assert.equal(
    parseExplainerScript({
      projectId: "demo", title: "Demo", seed: "s",
      scenes: [{
        id: "s1", title: "一", subtitle: "字幕", narration: "旁白",
        visual: { file: "a.png", kind: "image" },
      }],
    }).ok,
    false,
  );
  assert.equal(
    parseExplainerScript({
      projectId: "demo", title: "Demo", seed: "s", licenseRequirement: "whatever",
      scenes: [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白" }],
    }).ok,
    false,
  );
  assert.equal(
    parseExplainerScript({
      projectId: "demo", title: "Demo", seed: "s",
      variants: [{ name: "bad name!", width: 720, height: 1280, subtitle: { bottomPermille: 1, sidePermille: 1, fontPermille: 1 } }],
      scenes: [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白" }],
    }).ok,
    false,
  );
});

test("配方端到端（假端口）：配音主时钟、变体层、账本、双规格渲染", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-recipe-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const renders: { variant: string | null; outputName: string }[] = [];
    const ports: ExplainerPorts = {
      narration: {
        id: "fake-tts",
        version: "test-1",
        caps: {
          mediaKinds: ["narration"], maxWidth: 1, maxHeight: 1,
          rights: "commercial-confirmed",
          license: { class: "permissive", note: "test" },
      firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
        },
        capabilities: ["net"],
        determinism: "generative",
        fulfillment: "automatic-api",
        estimateCost: () => ({ currencyMinor: 0, quotaUnits: 10, wallClockMs: 1000 }),
        healthCheck: async () => ({ kind: "healthy" as const }),
        mapError: defaultMapError,
        execute: async (request) =>
          request.kind !== "narration"
            ? err({ kind: "validation", message: `fake-tts 只支持 narration，收到 ${request.kind}` })
            : ok({
                kind: "narration" as const,
                bytes: new Uint8Array([1, 2, 3]),
                mediaType: "audio/mpeg",
                wordBoundaries: [
                  { text: "旁", offsetTicks: 0, durationTicks: 60000 },
                  { text: "白", offsetTicks: 60000, durationTicks: 60000 },
                ],
                attempts: 1,
                cost: { currencyMinor: 0, quotaUnits: [...request.text].length, wallClockMs: 500 },
                provenance: {
                  source: "fake tts",
                  license: "test",
                  rights: "commercial-confirmed" as const,
                  generator: "fake-tts",
                  cost: { currencyMinor: 0, quotaUnits: [...request.text].length, wallClockMs: 500 },
                },
              }),
      },
      render: async (_id, outputName, options) => {
        renders.push({ variant: options.variant, outputName });
        return ok({
          outputPath: join(root, outputName),
          qaPass: true,
          qaVerdicts: { pass: true, verdicts: [] },
          executed: ["concat", "qa"],
          cached: [],
          finalHash: "a".repeat(64),
          durationTicks: 720000,
          providerId: "hyperframes",
          sceneProviders: [],
          variant: options.variant,
        });
      },
      probeDurationSeconds: async () => ok(2.5),
      now: () => 1000,
    };
    const stages: string[] = [];
    const report = await runExplainerRecipe(
      store,
      bus,
      {
        projectId: "recipe-demo",
        title: "配方演示",
        seed: "seed-1",
        providerId: "hyperframes",
        variants: [
          {
            name: "vertical",
            width: 720,
            height: 1280,
            subtitle: { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
          },
        ],
        scenes: [
          { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一" },
          { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二" },
        ],
      },
      ports,
      { onStage: (stage) => stages.push(stage) },
    );
    assert.ok(report.ok);
    assert.equal(report.value.scenes.length, 2);
    // 主时钟：2.5s 量化到帧网格 +1 帧 = 304000 tick
    assert.equal(report.value.scenes[0]?.durationTicks, 304000);
    assert.deepEqual(renders.map((r) => r.variant), [null, "vertical"]);
    assert.ok(stages.includes("narration") && stages.includes("render") && stages.includes("done"));
    const id = parseProjectId("recipe-demo");
    assert.ok(id.ok);
    const ledger = await store.readLedger(id.value);
    assert.ok(ledger.ok);
    assert.equal(ledger.value.filter((e) => e.actionKind === "narration").length, 2);
    const state = await bus.state(id.value);
    assert.ok(state.ok);
    assert.equal(state.value.resolved["runtime"] !== undefined, true);
    assert.ok("variant.vertical.canvas" in (state.value.layers[1]?.opinions ?? {}));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
