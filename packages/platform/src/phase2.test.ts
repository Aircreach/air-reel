import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ok, parseProjectId } from "@aircreach/air-reel-core";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { findTool } from "./tools.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "air-reel-phase2-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const renderOptions: unknown[] = [];
  const service = new AirReelService(store, bus, {
    render: async (_id, outputName, _signal, options) => {
      renderOptions.push(options);
      options.onProgress?.({ done: 1, total: 3, current: "render:s1" });
      return ok({
        outputPath: join(root, outputName),
        qaPass: true,
        qaVerdicts: { pass: true, verdicts: [] },
        executed: ["render:s1", "concat", "qa"],
        cached: [],
        finalHash: "b".repeat(64),
        durationTicks: 600000,
        providerId: options.providerId ?? "hyperframes", sceneProviders: [],
        variant: options.variant ?? null,
      });
    },
  });
  const call = async (name: string, input: unknown) => {
    const tool = findTool(name);
    assert.ok(tool, `工具 ${name} 存在`);
    return tool.execute(service, input);
  };
  const created = await call("create_project", {
    projectId: "demo", title: "Demo", seed: "seed-1",
    width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
    idempotencyKey: "create-1", expectedRevision: 0,
  });
  assert.ok(created.ok);
  const structure = {
    id: "cmd-structure", expectedRevision: 0, author: "air", reason: "结构",
    scope: "structure", reversibility: "reversible",
    body: {
      kind: "add-layer",
      layer: {
        id: "structure", strength: 10, scope: "structure", author: "air",
        opinions: {
          scenes: [{ id: "s1", title: "一", subtitle: "字幕一", narration: "旁白", durationTicks: 600000 }],
          "variant.vertical.canvas": { width: 720, height: 1280 },
          "variant.vertical.subtitle": { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
          budget: { wallClockMs: 1000 },
        },
      },
    },
  };
  const proposed = await call("propose", {
    projectId: "demo", proposalId: "prop-struct", author: "air",
    commands: [structure], idempotencyKey: "p1", expectedRevision: 0,
  });
  assert.ok(proposed.ok);
  const hash = (proposed.value as { proposal: { hash: string } }).proposal.hash;
  assert.ok((await call("approve", {
    projectId: "demo", proposalId: "prop-struct", expectedHash: hash,
    idempotencyKey: "a1", expectedRevision: 0,
  })).ok);
  assert.ok((await call("apply", {
    projectId: "demo", proposalId: "prop-struct",
    idempotencyKey: "apply1", expectedRevision: 0,
  })).ok);
  return { root, store, bus, service, call, renderOptions };
}

test("proposal_diff：命令逐条 + 改前/改后场景对照", async () => {
  const { root, call } = await setup();
  try {
    const change = {
      id: "cmd-fix", expectedRevision: 1, author: "agent", reason: "改标题",
      scope: "structure", reversibility: "reversible",
      body: {
        kind: "add-layer",
        layer: {
          id: "fix", strength: 30, scope: "structure", author: "agent",
          opinions: {
            scenes: [{ id: "s1", title: "改过的标题", subtitle: "字幕一", narration: "旁白", durationTicks: 600000 }],
          },
        },
      },
    };
    assert.ok((await call("propose", {
      projectId: "demo", proposalId: "prop-fix", author: "agent",
      commands: [change], idempotencyKey: "p2", expectedRevision: 1,
    })).ok);
    const diff = await call("proposal_diff", { projectId: "demo", proposalId: "prop-fix" });
    assert.ok(diff.ok);
    const value = diff.value as {
      conflict: string | null;
      commands: { id: string }[];
      before: { scenes: { title: string }[] };
      after: { scenes: { title: string }[] };
    };
    assert.equal(value.conflict, null);
    assert.equal(value.commands[0]?.id, "cmd-fix");
    assert.equal(value.before.scenes[0]?.title, "一");
    assert.equal(value.after.scenes[0]?.title, "改过的标题");
    // 拒绝提案
    const rejected = await call("reject", {
      projectId: "demo", proposalId: "prop-fix",
      idempotencyKey: "rej1", expectedRevision: 1,
    });
    assert.ok(rejected.ok);
    assert.equal((rejected.value as { proposal: { status: string } }).proposal.status, "rejected");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("cost_report：读账本实际/偏差/预算/区间", async () => {
  const { root, store, call } = await setup();
  try {
    const id = parseProjectId("demo");
    assert.ok(id.ok);
    await store.appendLedger(id.value, {
      id: "ledger-1", actionKind: "render-scene", providerId: "hyperframes",
      sceneId: "s1",
      estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 10000 },
      actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 20000 },
      estimateSource: "provider-estimate", outcome: "succeeded", recordedAtMs: 1,
    });
    const report = await call("cost_report", { projectId: "demo" });
    assert.ok(report.ok);
    const value = report.value as {
      ledger: { entryCount: number; totalActual: { wallClockMs: number } };
      budget: { overBudget: boolean; exceededDimensions: string[] } | null;
      nextRenderRange: { source: string; high: { wallClockMs: number } };
    };
    assert.equal(value.ledger.entryCount, 1);
    assert.equal(value.ledger.totalActual.wallClockMs, 20000);
    assert.equal(value.budget?.overBudget, true);
    assert.deepEqual(value.budget?.exceededDimensions, ["wallClockMs"]);
    assert.equal(value.nextRenderRange.source, "ledger-deviation");
    assert.ok(value.nextRenderRange.high.wallClockMs >= 19000);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("render 工具：variant/provider/license 选项透传到 RenderPort", async () => {
  const { root, call, service, renderOptions } = await setup();
  try {
    const render = await call("render", {
      projectId: "demo", outputName: "vertical.mp4", variant: "vertical",
      providerId: "remotion", licenseRequirement: "any",
      idempotencyKey: "r-vertical", expectedRevision: 1,
    });
    assert.ok(render.ok);
    const jobId = (render.value as { job: { id: string } }).job.id;
    const id = parseProjectId("demo");
    assert.ok(id.ok);
    const finished = await service.waitJob(id.value, jobId);
    assert.ok(finished.ok);
    assert.equal(finished.value.status, "succeeded");
    assert.equal(finished.value.variant, "vertical");
    assert.equal(finished.value.providerId, "remotion");
    assert.equal(renderOptions.length, 1);
    // preview 带 variant 读变体画布
    const preview = await call("preview", { projectId: "demo", variant: "vertical" });
    assert.ok(preview.ok);
    assert.equal((preview.value as { canvas: { width: number } }).canvas.width, 720);
    const badLicense = await call("render", {
      projectId: "demo", licenseRequirement: "whatever",
      idempotencyKey: "r-bad", expectedRevision: 1,
    });
    assert.equal(badLicense.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
