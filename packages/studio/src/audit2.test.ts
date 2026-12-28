import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { AirReelService, CommandBus, FileStore } from "@aircreach/air-reel-platform";
import { startStudioServer } from "./index.js";

test("studio 工具转发：deliver body 上限 96MB、其余 1MB、provider 错误 502", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-audit2-studio-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, { now: () => 1_000_000 });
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
        },
      },
    },
  })).ok);
  const { server, port } = await startStudioServer({ store, bus, service, channels: [] }, 0);
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = (tool: string, body: unknown) => fetch(
      `${base}/api/projects/demo/tools/${tool}`,
      {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    // deliver >1MB 不被 1MB 上限拦（履约单不存在 → 404，而非 400 体过大）
    const deliver = await post("fulfillment_deliver", {
      fulfillmentId: "gen-nope",
      bytesBase64: "A".repeat(1_500_000),
      mediaType: "image/png", license: "x", rights: "unconfirmed",
      deliveredBy: "tester", idempotencyKey: "d1", expectedRevision: 1,
    });
    assert.equal(deliver.status, 404);
    // 非 deliver 工具 >1MB 仍拒绝
    const big = await post("status", { padding: "A".repeat(1_500_000) });
    assert.equal(big.status, 400);
    // provider 错误映射 502（与 platform http 一致）：空注册表商用要求
    const gen = await post("generation_request", {
      sceneId: "s1", stage: "visual", providerId: "chat-x",
      rightsRequirement: "commercial-confirmed",
      idempotencyKey: "g1", expectedRevision: 1,
    });
    assert.equal(gen.status, 502);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
