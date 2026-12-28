import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ok } from "@aircreach/air-reel-core";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { findTool, toolDefs } from "./tools.js";
import { handleMcpRequest } from "./mcp.js";
import { startHttpServer } from "./http.js";

const sceneLayer = (id: string, subtitle: string) => ({
  id,
  strength: 10,
  scope: "structure",
  author: "air",
  locksScope: false,
  opinions: {
    scenes: [
      { id: "s1", title: "一", subtitle, narration: "旁白", durationTicks: 600000 },
    ],
  },
});
const addLayerCmd = (id: string, expectedRevision: number, layer: unknown) => ({
  id,
  expectedRevision,
  author: "agent",
  reason: "test",
  scope: "structure",
  reversibility: "reversible",
  body: { kind: "add-layer", layer },
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "air-reel-service-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  let renderCalls = 0;
  const service = new AirReelService(store, bus, {
    render: async (_id, outputName, signal) => {
      renderCalls++;
      if (outputName === "slow.mp4") {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: false, error: { kind: "capability", message: "已取消" } };
      }
      return ok({
        outputPath: join(root, outputName),
        qaPass: true,
        qaVerdicts: { pass: true, verdicts: [] },
        executed: ["concat", "qa"],
        cached: [],
        finalHash: "c".repeat(64),
        durationTicks: 600000,
        providerId: "hyperframes",
        sceneProviders: [],
        variant: null,
      });
    },
  });
  const call = async (name: string, input: unknown) => {
    const tool = findTool(name);
    assert.ok(tool, `工具 ${name} 存在`);
    return tool.execute(service, input);
  };
  return { root, store, bus, service, call, renderCalls: () => renderCalls };
}

test("工具面：建项目→提案→审批→部分接受→渲染→QA/成本，幂等与 revision 执法", async () => {
  const { root, call, renderCalls } = await setup();
  try {
    const created = await call("create_project", {
      projectId: "demo", title: "Demo", seed: "seed-1",
      width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
      idempotencyKey: "create-1", expectedRevision: 0,
    });
    assert.ok(created.ok);
    // 同键同请求幂等返回，不重复创建
    const createdAgain = await call("create_project", {
      projectId: "demo", title: "Demo", seed: "seed-1",
      width: 1280, height: 720, fpsNum: 30, fpsDen: 1,
      idempotencyKey: "create-1", expectedRevision: 0,
    });
    assert.ok(createdAgain.ok);
    // 缺幂等键/未知字段/错 revision 一律拒绝（跨边界校验）
    assert.equal((await call("propose", { projectId: "demo" })).ok, false);
    assert.equal((await call("status", { projectId: "demo", bogus: 1 })).ok, false);

    const proposed = await call("propose", {
      projectId: "demo", proposalId: "prop-1", author: "agent",
      commands: [
        addLayerCmd("cmd-a", 0, sceneLayer("structure", "字幕一")),
        addLayerCmd("cmd-b", 1, { ...sceneLayer("fix", "字幕二"), strength: 20 }),
      ],
      idempotencyKey: "propose-1", expectedRevision: 0,
    });
    assert.ok(proposed.ok);
    const hash = (proposed.value as { proposal: { hash: string } }).proposal.hash;
    // revision 对不上拒绝审批
    assert.equal((await call("approve", {
      projectId: "demo", proposalId: "prop-1", expectedHash: hash,
      idempotencyKey: "approve-bad", expectedRevision: 9,
    })).ok, false);
    const approved = await call("approve", {
      projectId: "demo", proposalId: "prop-1", expectedHash: hash,
      idempotencyKey: "approve-1", expectedRevision: 0,
    });
    assert.ok(approved.ok);
    // 部分接受第一条：剩余 partially-applied
    const partial = await call("apply", {
      projectId: "demo", proposalId: "prop-1", acceptedCommandIds: ["cmd-a"],
      idempotencyKey: "apply-1", expectedRevision: 0,
    });
    assert.ok(partial.ok);
    const partialValue = partial.value as {
      revision: number;
      proposal: { status: string; hash: string; pendingCommandIds: string[] };
    };
    assert.equal(partialValue.revision, 1);
    assert.equal(partialValue.proposal.status, "partially-applied");
    assert.deepEqual(partialValue.proposal.pendingCommandIds, ["cmd-b"]);
    // 同键重放返回原结果不重复应用
    const partialAgain = await call("apply", {
      projectId: "demo", proposalId: "prop-1", acceptedCommandIds: ["cmd-a"],
      idempotencyKey: "apply-1", expectedRevision: 0,
    });
    assert.ok(partialAgain.ok);
    assert.deepEqual(partialAgain.value, partial.value);
    // 同键异请求冲突
    assert.equal((await call("apply", {
      projectId: "demo", proposalId: "prop-1", acceptedCommandIds: ["cmd-b"],
      idempotencyKey: "apply-1", expectedRevision: 1,
    })).ok, false);
    // 剩余重批后全部应用
    const reapproved = await call("approve", {
      projectId: "demo", proposalId: "prop-1", expectedHash: partialValue.proposal.hash,
      idempotencyKey: "approve-2", expectedRevision: 1,
    });
    assert.ok(reapproved.ok);
    const applied = await call("apply", {
      projectId: "demo", proposalId: "prop-1",
      idempotencyKey: "apply-2", expectedRevision: 1,
    });
    assert.ok(applied.ok);
    assert.equal((applied.value as { revision: number }).revision, 2);

    // 渲染任务：异步启动、同键不重复渲染、QA/预览/成本可读
    const render = await call("render", {
      projectId: "demo", outputName: "out.mp4",
      idempotencyKey: "render-1", expectedRevision: 2,
    });
    assert.ok(render.ok);
    const jobId = (render.value as { job: { id: string } }).job.id;
    const renderAgain = await call("render", {
      projectId: "demo", outputName: "out.mp4",
      idempotencyKey: "render-1", expectedRevision: 2,
    });
    assert.ok(renderAgain.ok);
    assert.equal((renderAgain.value as { job: { id: string } }).job.id, jobId);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(renderCalls(), 1);
    const status = await call("status", { projectId: "demo" });
    assert.ok(status.ok);
    const jobs = (status.value as { jobs: { status: string }[] }).jobs;
    assert.equal(jobs[0]?.status, "succeeded");
    const qa = await call("qa", { projectId: "demo" });
    assert.ok(qa.ok);
    assert.equal((qa.value as { qaPass: boolean }).qaPass, true);
    const preview = await call("preview", { projectId: "demo" });
    assert.ok(preview.ok);
    assert.equal((preview.value as { scenes: unknown[] }).scenes.length, 1);
    const cost = await call("cost_report", { projectId: "demo" });
    assert.ok(cost.ok);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("工具面：渲染取消", async () => {
  const { root, call, service } = await setup();
  try {
    assert.ok((await call("create_project", {
      projectId: "demo", title: "Demo", seed: "s",
      width: 640, height: 360, fpsNum: 30, fpsDen: 1,
      idempotencyKey: "c1", expectedRevision: 0,
    })).ok);
    const render = await call("render", {
      projectId: "demo", outputName: "slow.mp4",
      idempotencyKey: "r1", expectedRevision: 0,
    });
    assert.ok(render.ok);
    const jobId = (render.value as { job: { id: string } }).job.id;
    const cancelled = await call("cancel", {
      projectId: "demo", jobId, idempotencyKey: "x1", expectedRevision: 0,
    });
    assert.ok(cancelled.ok);
    const { parseProjectId } = await import("@aircreach/air-reel-core");
    const id = parseProjectId("demo");
    assert.ok(id.ok);
    const finished = await service.waitJob(id.value, jobId);
    assert.ok(finished.ok);
    assert.equal(finished.value.status, "cancelled");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP 面：initialize/tools/list/tools/call 与错误码", async () => {
  const { root, service, call } = await setup();
  try {
    assert.ok((await call("create_project", {
      projectId: "demo", title: "Demo", seed: "s",
      width: 640, height: 360, fpsNum: 30, fpsDen: 1,
      idempotencyKey: "c1", expectedRevision: 0,
    })).ok);
    const init = await handleMcpRequest(service, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(
      (init as { result: { serverInfo: { name: string } } }).result.serverInfo.name,
      "air-reel",
    );
    const list = await handleMcpRequest(service, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list as { result: { tools: { name: string }[] } }).result.tools;
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      toolDefs.map((t) => t.name).sort(),
    );
    for (const required of ["status", "preview", "qa", "cost_report", "proposal_diff", "reject", "propose", "approve", "apply", "render", "cancel"]) {
      assert.ok(tools.some((t) => t.name === required), `MCP 工具 ${required}`);
    }
    const called = await handleMcpRequest(service, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "status", arguments: { projectId: "demo" } },
    });
    const result = (called as { result: { isError: boolean; structuredContent: { revision: number } } }).result;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.revision, 0);
    const bad = await handleMcpRequest(service, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "render", arguments: { projectId: "demo" } },
    });
    assert.equal((bad as { result: { isError: boolean } }).result.isError, true);
    const unknown = await handleMcpRequest(service, { jsonrpc: "2.0", id: 5, method: "nope" });
    assert.equal((unknown as { error: { code: number } }).error.code, -32601);
    const notification = await handleMcpRequest(service, {
      jsonrpc: "2.0", method: "notifications/initialized",
    });
    assert.equal(notification, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTP 面：health/tools/项目路由与错误状态码", async () => {
  const { root, service } = await setup();
  const { server, port } = await startHttpServer(service, 0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const tools = await fetch(`${base}/tools`);
    assert.equal(tools.status, 200);
    const created = await fetch(`${base}/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: "demo", title: "Demo", seed: "s",
        width: 640, height: 360, fpsNum: 30, fpsDen: 1,
        idempotencyKey: "c1", expectedRevision: 0,
      }),
    });
    assert.equal(created.status, 200);
    const status = await fetch(`${base}/projects/demo/status`);
    assert.equal(status.status, 200);
    const statusBody = (await status.json()) as { result: { revision: number } };
    assert.equal(statusBody.result.revision, 0);
    const missing = await fetch(`${base}/projects/nope/status`);
    assert.equal(missing.status, 404); // 项目不存在
    const invalid = await fetch(`${base}/projects/demo/render`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outputName: "../evil.mp4", idempotencyKey: "r1", expectedRevision: 0 }),
    });
    assert.equal(invalid.status, 400);
    const viaTools = await fetch(`${base}/tools/cost_report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: "demo" }),
    });
    assert.equal(viaTools.status, 200);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
