import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { frameRate, hashBytes, ok, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { proposalHash, type Command, type Layer, type ProjectMeta, type Proposal } from "@aircreach/air-reel-domain";
import { CommandBus, FileStore, PluginHost, runPlan } from "./index.js";
import { planProject } from "@aircreach/air-reel-engine";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return { id: id.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const structureCmd = (subtitle: string): Command => {
  const layerId = parseLayerId("structure");
  assert.ok(layerId.ok);
  const layer: Layer = {
    id: layerId.value, strength: 10, scope: "structure", author: "air", locksScope: false,
    opinions: { scenes: [{ id: "s1", title: "一", subtitle, narration: "旁白", durationTicks: 600000 }] },
  };
  return {
    id: "cmd-0" as Command["id"], expectedRevision: 0, author: "air", reason: "t",
    scope: "structure", reversibility: "reversible", body: { kind: "add-layer", layer },
  };
};

test("bus：建项目、分发幂等、提案审批哈希绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-test-"));
  try {
    const bus = new CommandBus(new FileStore(root));
    const created = await bus.createProject(meta());
    assert.ok(created.ok);
    const dispatched = await bus.dispatch(meta().id, structureCmd("字幕"));
    assert.ok(dispatched.ok);
    assert.equal(dispatched.value.revision, 1);
    const again = await bus.dispatch(meta().id, structureCmd("字幕"));
    assert.ok(again.ok);
    assert.equal(again.value.revision, 1);

    const proposal: Proposal<"proposed"> = {
      id: "prop-1" as Proposal["id"], baseRevision: 1, author: "agent", status: "proposed",
      acceptedCommandIds: [],
      commands: [{
        id: "cmd-1" as Command["id"], expectedRevision: 1, author: "agent", reason: "改字幕",
        scope: "agent", reversibility: "reversible",
        body: {
          kind: "add-layer",
          layer: {
            id: "agent-fix" as Layer["id"], strength: 20, scope: "agent", author: "agent",
            locksScope: false,
            opinions: { scenes: [{ id: "s1", title: "一", subtitle: "新字幕", narration: "旁白", durationTicks: 600000 }] },
          },
        },
      }],
    };
    assert.ok((await bus.propose(meta().id, proposal)).ok);
    // 未审批不可应用
    assert.equal((await bus.applyProposal(meta().id, proposal.id)).ok, false);
    // 哈希不对审批无效
    assert.equal((await bus.approve(meta().id, proposal.id, "0".repeat(64), { approver: "air", approvedAtMs: 1 })).ok, false);
    assert.ok((await bus.approve(meta().id, proposal.id, proposalHash(proposal), { approver: "air", approvedAtMs: 1 })).ok);
    const applied = await bus.applyProposal(meta().id, proposal.id);
    assert.ok(applied.ok);
    assert.equal(applied.value.revision, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner：缓存命中不重跑、配额拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-test-"));
  try {
    const store = new FileStore(root);
    await store.init();
    const bus = new CommandBus(store);
    await bus.createProject(meta());
    const state = await bus.dispatch(meta().id, structureCmd("字幕"));
    assert.ok(state.ok);
    const plan = planProject(state.value, { providerId: "fake", providerFingerprint: "fake@test-1", ffmpegVersion: "ffmpeg-test", loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 } });
    assert.ok(plan.ok);
    let calls = 0;
    const handlers = {
      "render-scene": async () => {
        calls++;
        return ok({ blob: hashBytes(new TextEncoder().encode("scene")), sceneId: "s1", providerId: "fake" });
      },
      concat: async () => {
        calls++;
        return ok({
          blob: hashBytes(new TextEncoder().encode("concat")),
          loudnessBefore: { integratedLufsX100: -2000, truePeakDbX100: -300, silent: false },
        });
      },
      qa: async () => {
        calls++;
        return ok({
          pass: true,
          verdicts: [{ checkId: "duration", pass: true, detail: "d", measured: "0", threshold: "1" }],
          loudness: { integratedLufsX100: -1400, truePeakDbX100: -150, silent: false },
        });
      },
    };
    const first = await runPlan(plan.value, handlers, store, { concurrency: 2, maxActions: 10 });
    assert.ok(first.ok);
    assert.equal(first.value.executed.length, 3);
    const second = await runPlan(plan.value, handlers, store, { concurrency: 2, maxActions: 10 });
    assert.ok(second.ok);
    assert.equal(second.value.cached.length, 3);
    assert.equal(calls, 3);
    const over = await runPlan(plan.value, handlers, store, { concurrency: 1, maxActions: 1 });
    assert.equal(over.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("host：未授予能力拒绝发放", () => {
  const host = new PluginHost();
  const provider = {
    id: "p1", version: "test-1", caps: { mediaKinds: ["code-scene"] as const, maxWidth: 1920, maxHeight: 1080, rights: "commercial-confirmed" as const, license: { class: "permissive" as const, note: "test" }, firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1 },
    capabilities: ["process", "fs-write"] as const, determinism: "deterministic" as const,
    fulfillment: "automatic-api" as const,
    estimateCost: () => ({ currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 }),
    healthCheck: async () => ({ kind: "healthy" as const }),
    mapError: (e: unknown) => ({ kind: "provider" as const, message: String(e) }),
    execute: async () => ({
      ok: false as const,
      error: { kind: "provider" as const, message: "host fake 不执行" },
    }),
  };
  assert.equal(host.contextFor(provider).ok, false);
  host.grant("p1", ["process", "fs-write"]);
  assert.ok(host.contextFor(provider).ok);
  host.revoke("p1");
  assert.equal(host.contextFor(provider).ok, false);
});
