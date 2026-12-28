import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frameRate, ok, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { AirReelService, CommandBus, FileStore } from "@aircreach/air-reel-platform";
import { deriveStudioStates, startStudioServer } from "./index.js";

test("状态清单：每种状态有呈现与出路", () => {
  const base = {
    sceneCount: 2,
    jobs: [],
    proposalStatuses: [],
    qaPass: true,
    overBudget: false,
    recipeStage: null,
  };
  assert.equal(deriveStudioStates(base)[0]?.kind, "ready");
  assert.equal(deriveStudioStates({ ...base, sceneCount: 0 })[0]?.kind, "empty-project");
  assert.equal(deriveStudioStates({ ...base, recipeStage: "narration" })[0]?.kind, "generating");
  const rendering = deriveStudioStates({
    ...base,
    jobs: [{
      id: "job-1", kind: "render", status: "running",
      progress: { done: 2, total: 5, current: "render:s2" },
    }],
  });
  assert.equal(rendering[0]?.kind, "rendering");
  assert.match(rendering[0]?.action ?? "", /取消/);
  assert.equal(
    deriveStudioStates({
      ...base,
      jobs: [{ id: "job-2", kind: "render", status: "failed", detail: "chrome crash" }],
    })[0]?.kind,
    "provider-failed",
  );
  assert.equal(deriveStudioStates({ ...base, qaPass: false })[0]?.kind, "qa-failed");
  assert.equal(
    deriveStudioStates({ ...base, proposalStatuses: ["invalidated"] })[0]?.kind,
    "proposal-conflict",
  );
  assert.equal(deriveStudioStates({ ...base, overBudget: true })[0]?.kind, "over-budget");
  for (const state of deriveStudioStates({ ...base, sceneCount: 0, overBudget: true })) {
    assert.ok(state.message.length > 0 && state.action.length > 0);
  }
});

test("studio 服务：Storyboard SSR、读模型 JSON、工具转发部分接受、媒体守卫", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-studio-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, {
    render: async (_id, outputName, _signal, options) =>
      ok({
        outputPath: join(root, outputName),
        qaPass: true,
        qaVerdicts: { pass: true, verdicts: [] },
        executed: ["concat", "qa"],
        cached: [],
        finalHash: "c".repeat(64),
        durationTicks: 600000,
        providerId: "hyperframes",
        sceneProviders: [],
        variant: options.variant ?? null,
      }),
  });
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  const layerId = parseLayerId("structure");
  assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
  assert.ok((await bus.createProject({
    id: id.value, title: "演示项目", seed: seed.value,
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
          scenes: [{ id: "s1", title: "开场", subtitle: "字幕", narration: "旁白", durationTicks: 600000 }],
          "variant.vertical.canvas": { width: 720, height: 1280 },
          "variant.vertical.subtitle": { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
        },
      },
    },
  })).ok);
  // Agent 提案两条命令，供部分接受
  const fixLayer = parseLayerId("fix-a");
  const fixLayer2 = parseLayerId("fix-b");
  assert.ok(fixLayer.ok && fixLayer2.ok);
  const mkCmd = (cmdId: string, layer: typeof fixLayer.value, title: string, rev: number) => ({
    id: cmdId as never, expectedRevision: rev, author: "agent", reason: "改标题",
    scope: "structure", reversibility: "reversible" as const,
    body: {
      kind: "add-layer" as const,
      layer: {
        id: layer, strength: 30, scope: "structure", author: "agent", locksScope: false,
        opinions: {
          scenes: [{ id: "s1", title, subtitle: "字幕", narration: "旁白", durationTicks: 600000 }],
        },
      },
    },
  });
  assert.ok((await bus.propose(id.value, {
    id: "prop-1" as never, baseRevision: 1, author: "agent",
    commands: [mkCmd("cmd-a", fixLayer.value, "标题A", 1), mkCmd("cmd-b", fixLayer2.value, "标题B", 2)],
    acceptedCommandIds: [], status: "proposed",
  })).ok);

  // 通道列表注册表驱动（ADR-016）：注入假通道，页面 option 随数据生成。
  const { server, port } = await startStudioServer(
    {
      store, bus, service,
      channels: [
        { id: "fake-alpha", label: "FakeAlpha", licenseNote: "MIT" },
        { id: "fake-beta", label: "FakeBeta", licenseNote: "受限许可：测试" },
      ],
    },
    0,
  );
  try {
    const base = `http://127.0.0.1:${port}`;
    const page = await (await fetch(`${base}/?project=demo`)).text();
    assert.match(page, /Storyboard/);
    assert.match(page, /开场/);
    assert.match(page, /提案 prop-1/);
    assert.match(page, /部分接受所选/);
    assert.match(page, /cmd-a/);
    assert.match(page, /成本（账本）/);
    assert.match(page, /data-state="ready"/);
    assert.match(page, /<option value="">协商自动（最便宜）<\/option>/);
    assert.match(page, /<option value="fake-alpha">FakeAlpha（MIT）<\/option>/);
    assert.match(page, /<option value="fake-beta">FakeBeta（受限许可：测试）<\/option>/);
    const vertical = await (await fetch(`${base}/?project=demo&variant=vertical`)).text();
    assert.match(vertical, /720×1280/);
    assert.match(vertical, /字幕安全区/);
    const board = (await (await fetch(`${base}/api/projects/demo/storyboard`)).json()) as {
      ok: boolean;
      result: { scenes: unknown[]; proposals: unknown[]; states: { kind: string }[]; channels: { id: string }[] };
    };
    assert.equal(board.ok, true);
    assert.equal(board.result.scenes.length, 1);
    assert.equal(board.result.proposals.length, 1);
    assert.deepEqual(board.result.channels.map((c) => c.id), ["fake-alpha", "fake-beta"]);
    // 工具转发：审批 + 部分接受一条
    const diff = board.result.proposals[0] as { proposal: { hash: string } };
    const approve = await fetch(`${base}/api/projects/demo/tools/approve`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        proposalId: "prop-1", expectedHash: diff.proposal.hash,
        idempotencyKey: "studio-approve-1", expectedRevision: 1,
      }),
    });
    assert.equal(approve.status, 200);
    const apply = await fetch(`${base}/api/projects/demo/tools/apply`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        proposalId: "prop-1", acceptedCommandIds: ["cmd-a"],
        idempotencyKey: "studio-apply-1", expectedRevision: 1,
      }),
    });
    const applyBody = (await apply.json()) as {
      ok: boolean;
      result: { revision: number; proposal: { status: string } };
    };
    assert.equal(applyBody.ok, true);
    assert.equal(applyBody.result.revision, 2);
    assert.equal(applyBody.result.proposal.status, "partially-applied");
    const state = await bus.state(id.value);
    assert.ok(state.ok);
    assert.equal(state.value.revision, 2);
    // 媒体守卫：store 外路径拒绝
    const media = await fetch(`${base}/media?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(media.status, 403);
    // 配方未注入时如实报错
    const recipe = await fetch(`${base}/api/recipe`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ script: { projectId: "x", title: "x", seed: "s", scenes: [{ id: "s1", title: "t", subtitle: "s", narration: "n" }] } }),
    });
    assert.equal(recipe.status, 403);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("ui.ts 无具体 Provider 硬编码残留（通道列表注册表驱动）", async () => {
  const { readFile } = await import("node:fs/promises");
  const ui = await readFile(new URL("../src/ui.ts", import.meta.url), "utf8");
  assert.doesNotMatch(ui, /hyperframes|remotion/i);
});
