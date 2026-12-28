import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frameRate, ok, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { CommandBus } from "./bus.js";
import { AirReelService, type RecipePort } from "./service.js";
import { FileStore } from "./store.js";
import { findTool } from "./tools.js";

test("配方工具面：未注入端口拒绝、幂等同键同脚本、项目已存在冲突、resume revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-recipe-tool-"));
  try {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const noPort = new AirReelService(store, bus, {});
    const clipTool = findTool("clip_recipe");
    assert.ok(clipTool);
    const script = { projectId: "clip-demo", title: "切片", seed: "s", source: {}, clips: [] };
    const refused = await clipTool.execute(noPort, {
      script, idempotencyKey: "k1", expectedRevision: 0,
    });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.match(refused.error.message, /未注入配方端口/);

    let calls = 0;
    const port: RecipePort = async (kind, rawScript) => {
      calls++;
      const projectId = (rawScript as Record<string, unknown>)["projectId"] as string;
      if (kind !== "generation-resume") {
        const id = parseProjectId(projectId);
        const seed = parseSeed("s");
        const rate = frameRate(30, 1);
        assert.ok(id.ok && seed.ok && rate.ok);
        const created = await bus.createProject({
          id: id.value, title: "切片", seed: seed.value,
          canvas: { width: 720, height: 1280, frameRate: rate.value },
        });
        assert.ok(created.ok);
      }
      return ok({ kind, project: projectId, calls });
    };
    const service = new AirReelService(store, bus, { recipe: port });
    const first = await clipTool.execute(service, {
      script, idempotencyKey: "k1", expectedRevision: 0,
    });
    assert.ok(first.ok, first.ok ? "" : first.error.message);
    // 同键同脚本：返回原报告，不重复执行
    const again = await clipTool.execute(service, {
      script, idempotencyKey: "k1", expectedRevision: 0,
    });
    assert.ok(again.ok);
    assert.deepEqual(again.value, first.value);
    assert.equal(calls, 1);
    // 异键重跑同项目：冲突拒绝不覆盖
    const conflict = await clipTool.execute(service, {
      script, idempotencyKey: "k2", expectedRevision: 0,
    });
    assert.equal(conflict.ok, false);
    // expectedRevision 非 0 拒绝
    const badRevision = await clipTool.execute(service, {
      script: { ...script, projectId: "other" }, idempotencyKey: "k3", expectedRevision: 5,
    });
    assert.equal(badRevision.ok, false);
    // generation_resume：revision 须等于当前（0），幂等同键返回原结果
    const resumeTool = findTool("generation_resume");
    assert.ok(resumeTool);
    const resumed = await resumeTool.execute(service, {
      projectId: "clip-demo", idempotencyKey: "r1", expectedRevision: 0,
    });
    assert.ok(resumed.ok, resumed.ok ? "" : resumed.error.message);
    const resumedAgain = await resumeTool.execute(service, {
      projectId: "clip-demo", idempotencyKey: "r1", expectedRevision: 0,
    });
    assert.ok(resumedAgain.ok);
    assert.deepEqual(resumedAgain.value, resumed.value);
    assert.equal(calls, 2);
    const wrongRevision = await resumeTool.execute(service, {
      projectId: "clip-demo", idempotencyKey: "r2", expectedRevision: 9,
    });
    assert.equal(wrongRevision.ok, false);
    // 便捷路由 projectId 与 script 不一致拒绝
    const mismatch = await clipTool.execute(service, {
      projectId: "nope", script, idempotencyKey: "k9", expectedRevision: 0,
    });
    assert.equal(mismatch.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
