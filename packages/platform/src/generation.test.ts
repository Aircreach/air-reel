import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hashBytes } from "@aircreach/air-reel-core";
import { defaultMapError, type SuspendedProviderContract } from "@aircreach/air-reel-engine";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { findTool } from "./tools.js";

const fakeChat: SuspendedProviderContract = {
  id: "fake-chat-gen",
  version: "test-1",
  caps: {
    mediaKinds: ["image", "generated-video"], maxWidth: 1920, maxHeight: 1080,
    rights: "commercial-unconfirmed",
    license: { class: "proprietary", note: "test" },
  },
  capabilities: [], determinism: "generative", fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};

test("生成履约全链路：关键帧门→交付幂等→提案审批→放行→账本/预算", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-gen-"));
  let now = 1_000_000;
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, {
    generationProviders: [fakeChat],
    now: () => now,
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
    const refHash = hashBytes(new TextEncoder().encode("ref-bytes"));
    await store.putBlob(new TextEncoder().encode("ref-bytes"));
    const structure = {
      id: "cmd-structure", expectedRevision: 0, author: "air", reason: "结构",
      scope: "structure", reversibility: "reversible",
      body: { kind: "add-layer", layer: {
        id: "structure", strength: 10, scope: "structure", author: "air",
        opinions: {
          characters: [{
            id: "hero", name: "主角", referenceAssets: [refHash],
            promptTemplate: "水彩风，{prompt}", negativePrompt: "多余手指",
          }],
          budget: { quotaUnits: 3 },
          scenes: [
            { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一",
              durationTicks: 600000,
              generation: { prompt: "主角走进雨巷", kind: "video",
                characterIds: ["hero"], keyframe: true } },
            { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二",
              durationTicks: 600000 },
          ],
        },
      } },
    };
    const proposed = await call("propose", {
      projectId: "demo", proposalId: "prop-struct", author: "air",
      commands: [structure], idempotencyKey: "p1", expectedRevision: 0,
    });
    assert.ok(proposed.ok);
    const hash = (proposed.value as { proposal: { hash: string } }).proposal.hash;
    assert.ok((await call("approve", { projectId: "demo", proposalId: "prop-struct",
      expectedHash: hash, approver: "air", approvedAtMs: now,
      idempotencyKey: "a1", expectedRevision: 0 })).ok);
    assert.ok((await call("apply", { projectId: "demo", proposalId: "prop-struct",
      idempotencyKey: "apply1", expectedRevision: 0 })).ok);
    // revision=1。未批关键帧直接发 visual → 关键帧门拒绝
    const blocked = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g-visual-early", expectedRevision: 1,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.error.message, /关键帧未审批/);

    // 关键帧请求单：角色模板/参考自动携带
    const keyframeReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe",
      idempotencyKey: "g-kf-1", expectedRevision: 1,
    });
    assert.ok(keyframeReq.ok);
    const kf = (keyframeReq.value as {
      fulfillment: { id: string; prompt: string; referenceAssets: string[];
        negativePrompt: string; estimate: { quotaUnits: number } };
    }).fulfillment;
    assert.equal(kf.prompt, "水彩风，主角走进雨巷");
    assert.deepEqual(kf.referenceAssets, [refHash]);
    assert.equal(kf.negativePrompt, "多余手指");
    assert.equal(kf.estimate.quotaUnits, 1);
    // 重复发单去重（同场景同提示词待履约）
    const dup = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe",
      idempotencyKey: "g-kf-dup", expectedRevision: 1,
    });
    assert.ok(dup.ok);
    assert.equal((dup.value as { deduplicated: boolean }).deduplicated, true);

    const pending = await call("fulfillments", { projectId: "demo", status: "requested" });
    assert.ok(pending.ok);
    assert.equal((pending.value as { pending: number }).pending, 1);

    // 交付 + 幂等交付不重复记账
    const img = Buffer.from("fake-png-bytes").toString("base64");
    const delivered = await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: kf.id, bytesBase64: img,
      mediaType: "image/png", license: "test-license", rights: "unconfirmed", deliveredBy: "tester",
      idempotencyKey: "d-kf-1", expectedRevision: 1,
    });
    assert.ok(delivered.ok);
    const deliveredAgain = await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: kf.id, bytesBase64: img,
      mediaType: "image/png", license: "test-license", rights: "unconfirmed", deliveredBy: "tester",
      idempotencyKey: "d-kf-1", expectedRevision: 1,
    });
    assert.ok(deliveredAgain.ok);
    const cost1 = await call("cost_report", { projectId: "demo" });
    assert.ok(cost1.ok);
    const ledger1 = (cost1.value as {
      ledger: { entryCount: number; totalActual: { quotaUnits: number };
        byActionKind: Record<string, unknown> };
    }).ledger;
    assert.equal(ledger1.entryCount, 1);
    assert.equal(ledger1.totalActual.quotaUnits, 1);
    assert.ok(ledger1.byActionKind["generation-keyframe"]);

    // 关键帧提案 → 审批（哈希+审批人+时间）→ 应用 → 放行 visual
    const kfProposal = await call("keyframe_propose", {
      projectId: "demo", fulfillmentId: kf.id, author: "agent",
      idempotencyKey: "kp1", expectedRevision: 1,
    });
    assert.ok(kfProposal.ok);
    const proposal = (kfProposal.value as {
      proposal: { id: string; hash: string };
    }).proposal;
    const approved = await call("approve", {
      projectId: "demo", proposalId: proposal.id, expectedHash: proposal.hash,
      approver: "air", approvedAtMs: now + 1000,
      idempotencyKey: "ka1", expectedRevision: 1,
    });
    assert.ok(approved.ok);
    const approval = (approved.value as {
      proposal: { approval: { approver: string; approvedAtMs: number; hash: string } };
    }).proposal.approval;
    assert.equal(approval.approver, "air");
    assert.equal(approval.hash, proposal.hash);
    assert.ok((await call("apply", { projectId: "demo", proposalId: proposal.id,
      idempotencyKey: "kapp1", expectedRevision: 1 })).ok);
    // revision=2，visual 放行且携带关键帧参考
    const visualReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g-visual-1", expectedRevision: 2,
    });
    assert.ok(visualReq.ok);
    const visual = (visualReq.value as {
      fulfillment: { id: string; keyframeAsset: string; referenceAssets: string[] };
    }).fulfillment;
    assert.ok(visual.keyframeAsset);
    assert.ok(visual.referenceAssets.includes(visual.keyframeAsset));

    // 预算门：已用配额 1 + 待履约 1 + 新单 1 = 3 不超；再一单超 3 拒绝。
    // 先取消 visual 单释放预估，再验证拒绝/取消/过期语义。
    assert.ok((await call("fulfillment_cancel", {
      projectId: "demo", fulfillmentId: visual.id, reason: "改主意",
      cancelledBy: "air", idempotencyKey: "cancel1", expectedRevision: 2,
    })).ok);
    const afterCancel = await call("fulfillments", { projectId: "demo", status: "cancelled" });
    assert.ok(afterCancel.ok);
    assert.equal(
      (afterCancel.value as { fulfillments: unknown[] }).fulfillments.length, 1);
    // 终态不可再交付
    assert.equal((await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: visual.id, bytesBase64: img,
      mediaType: "video/mp4", license: "x", rights: "unconfirmed", deliveredBy: "tester",
      idempotencyKey: "d-late", expectedRevision: 2,
    })).ok, false);

    // 过期：发短 TTL 单，推进时钟，列表懒过期
    const shortReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", ttlMs: 1000,
      idempotencyKey: "g-visual-short", expectedRevision: 2,
    });
    assert.ok(shortReq.ok);
    now += 2000;
    const expired = await call("fulfillments", { projectId: "demo", status: "expired" });
    assert.ok(expired.ok);
    assert.equal((expired.value as { fulfillments: unknown[] }).fulfillments.length, 1);

    // 拒绝：新单拒绝后终态
    const rejectReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g-visual-reject", expectedRevision: 2,
    });
    assert.ok(rejectReq.ok);
    const rejectId = (rejectReq.value as { fulfillment: { id: string } }).fulfillment.id;
    assert.ok((await call("fulfillment_reject", {
      projectId: "demo", fulfillmentId: rejectId, reason: "提示词不对",
      rejectedBy: "air", idempotencyKey: "rej1", expectedRevision: 2,
    })).ok);
    assert.equal((await call("fulfillment_cancel", {
      projectId: "demo", fulfillmentId: rejectId, reason: "x",
      cancelledBy: "air", idempotencyKey: "cancel2", expectedRevision: 2,
    })).ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("预算门：账本实际+待履约预估+新单超预算显式拒绝", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-gen-budget-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, {
    generationProviders: [fakeChat], now: () => 5_000_000,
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
        opinions: {
          budget: { quotaUnits: 1 },
          scenes: [
            { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一",
              durationTicks: 600000,
              generation: { prompt: "画面一", kind: "image", characterIds: [], keyframe: false } },
            { id: "s2", title: "二", subtitle: "字幕二", narration: "旁白二",
              durationTicks: 600000,
              generation: { prompt: "画面二", kind: "image", characterIds: [], keyframe: false } },
          ],
        },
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
    assert.ok((await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g1", expectedRevision: 1,
    })).ok);
    const over = await call("generation_request", {
      projectId: "demo", sceneId: "s2", stage: "visual",
      idempotencyKey: "g2", expectedRevision: 1,
    });
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.error.message, /超预算拒绝发单/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
