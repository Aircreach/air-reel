import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ok } from "@aircreach/air-reel-core";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { findTool } from "./tools.js";

test("工具面：timeline/transcript 读投影 + edit_propose 部分接受", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-views-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, {
    render: async (_id, outputName, _signal, options) => ok({
      outputPath: join(root, outputName), qaPass: true,
      qaVerdicts: { pass: true, verdicts: [] }, executed: ["concat", "qa"], cached: [],
      finalHash: "c".repeat(64), durationTicks: 1080000,
      providerId: "hyperframes", sceneProviders: [], variant: options.variant ?? null,
    }),
  });
  const call = async (name: string, input: unknown) => {
    const tool = findTool(name); assert.ok(tool, name);
    return tool.execute(service, input);
  };
  try {
    assert.ok((await call("create_project", {
      projectId: "demo", title: "Demo", seed: "seed-1", width: 1280, height: 720,
      fpsNum: 30, fpsDen: 1, idempotencyKey: "c1", expectedRevision: 0,
    })).ok);
    const structure = {
      id: "cmd-structure", expectedRevision: 0, author: "air", reason: "结构",
      scope: "structure", reversibility: "reversible",
      body: { kind: "add-layer", layer: {
        id: "structure", strength: 10, scope: "structure", author: "air",
        opinions: { scenes: [
          { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000,
            narrationWords: [{ text: "旁白", offsetTicks: 0, durationTicks: 240000 }] },
          { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二", durationTicks: 480000 },
        ] },
      } },
    };
    const proposed = await call("propose", {
      projectId: "demo", proposalId: "prop-struct", author: "air",
      commands: [structure], idempotencyKey: "p1", expectedRevision: 0,
    });
    assert.ok(proposed.ok);
    const hash = (proposed.value as { proposal: { hash: string } }).proposal.hash;
    assert.ok((await call("approve", { projectId: "demo", proposalId: "prop-struct",
      expectedHash: hash, idempotencyKey: "a1", expectedRevision: 0 })).ok);
    assert.ok((await call("apply", { projectId: "demo", proposalId: "prop-struct",
      idempotencyKey: "apply1", expectedRevision: 0 })).ok);

    const timeline = await call("timeline", { projectId: "demo", sceneId: "s2" });
    assert.ok(timeline.ok);
    const tl = timeline.value as { revision: number; tracks: { kind: string }[];
      selection: { sceneId: string; playheadTick: number }; source: { layerId: string } };
    assert.equal(tl.revision, 1);
    assert.deepEqual(tl.tracks.map((t) => t.kind), ["visual", "narration", "subtitle"]);
    assert.equal(tl.selection.sceneId, "s2");
    assert.equal(tl.selection.playheadTick, 600000);
    assert.equal(tl.source.layerId, "structure");

    const transcript = await call("transcript", { projectId: "demo" });
    assert.ok(transcript.ok);
    const tr = transcript.value as { sentences: { alignment: string; words: unknown[] }[] };
    assert.equal(tr.sentences[0]?.alignment, "word");
    assert.equal(tr.sentences[1]?.alignment, "sentence");

    const edit = await call("edit_propose", {
      projectId: "demo", author: "air", idempotencyKey: "e1", expectedRevision: 1,
      intents: [
        { kind: "edit-subtitle", sceneId: "s2", text: "新字幕二" },
        { kind: "split-scene", sceneId: "s1", atTick: 360000, newSceneId: "s1b" },
      ],
    });
    assert.ok(edit.ok);
    const proposal = (edit.value as { proposal: {
      id: string; hash: string; pendingCommandIds: string[] } }).proposal;
    assert.equal(proposal.pendingCommandIds.length, 2);
    assert.ok((await call("approve", { projectId: "demo", proposalId: proposal.id,
      expectedHash: proposal.hash, idempotencyKey: "e-a", expectedRevision: 1 })).ok);
    const applied = await call("apply", { projectId: "demo", proposalId: proposal.id,
      acceptedCommandIds: [proposal.pendingCommandIds[0]],
      idempotencyKey: "e-apply", expectedRevision: 1 });
    assert.ok(applied.ok);
    const appliedValue = applied.value as { revision: number; proposal: { status: string } };
    assert.equal(appliedValue.revision, 2);
    assert.equal(appliedValue.proposal.status, "partially-applied");
    const after = await call("transcript", { projectId: "demo", sceneId: "s2" });
    assert.ok(after.ok);
    const afterTr = after.value as { revision: number;
      sentences: { subtitle: string }[]; selection: { sceneId: string } };
    assert.equal(afterTr.revision, 2);
    assert.equal(afterTr.sentences[1]?.subtitle, "新字幕二");
    assert.equal(afterTr.selection.sceneId, "s2");
    // 非法意图经工具面拒绝
    const bad = await call("edit_propose", {
      projectId: "demo", author: "air", idempotencyKey: "e-bad", expectedRevision: 2,
      intents: [{ kind: "bogus", sceneId: "s1" }],
    });
    assert.equal(bad.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
