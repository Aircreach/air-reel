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
    firstLastFrame: false, maxReferenceImages: 4, seedControl: "declared" as const, frameInterpolation: false, maxConcurrency: 1,
  },
  capabilities: [], determinism: "generative", fulfillment: "chat-mediated",
  estimateCost: () => ({ currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 }),
  healthCheck: async () => ({ kind: "healthy" as const }),
  mapError: defaultMapError,
};

test("生成履约全链路：双锚关键帧门→成对审批→结构化订单→交付自动记take→账本/预算", async () => {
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
            id: "hero", name: "主角", referenceSet: [refHash].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })),
            promptTemplate: "水彩风，{prompt}", negativePrompt: "多余手指",
          }],
          budget: { quotaUnits: 10 },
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
    if (!blocked.ok) assert.match(blocked.error.message, /关键帧双锚未审批/);

    // 关键帧双单：首/尾锚角色必填，角色模板/参考自动携带，提示词带动势
    assert.equal((await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe",
      idempotencyKey: "g-kf-norole", expectedRevision: 1,
    })).ok, false);
    const keyframeReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe", anchorRole: "first-frame",
      idempotencyKey: "g-kf-1", expectedRevision: 1,
    });
    assert.ok(keyframeReq.ok, JSON.stringify(keyframeReq));
    const kf = (keyframeReq.value as {
      fulfillment: { id: string; prompt: string;
        referenceAssets: { hash: string; role: string }[];
        negativePrompt: string; estimate: { quotaUnits: number };
        anchorRole: string; candidateIndex: null; cues: unknown[];
        quality: null; beatMap: null; idempotencyKey: string; baseRevision: number };
    }).fulfillment;
    assert.match(kf.prompt, /水彩风，主角走进雨巷/);
    assert.match(kf.prompt, /首帧锚（first-frame）.*开头姿势/);
    assert.deepEqual(kf.referenceAssets, [{ hash: refHash, role: "reference" }]);
    assert.match(kf.negativePrompt, /多余手指/);
    assert.match(kf.negativePrompt, /standing still/);
    assert.equal(kf.estimate.quotaUnits, 1);
    assert.equal(kf.anchorRole, "first-frame");
    assert.equal(kf.candidateIndex, null);
    assert.deepEqual(kf.cues, []);
    assert.equal(kf.beatMap, null);
    assert.equal(kf.idempotencyKey, "g-kf-1");
    assert.equal(kf.baseRevision, 1);
    const lastReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe", anchorRole: "last-frame",
      idempotencyKey: "g-kf-2", expectedRevision: 1,
    });
    assert.ok(lastReq.ok);
    const kfLast = (lastReq.value as {
      fulfillment: { id: string; prompt: string };
    }).fulfillment;
    assert.match(kfLast.prompt, /尾帧锚（last-frame）.*hold 落点.*不是摆幅顶点/);
    // 重复发单去重（同镜同锚角色同提示词待履约）
    const dup = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "keyframe", anchorRole: "first-frame",
      idempotencyKey: "g-kf-dup", expectedRevision: 1,
    });
    assert.ok(dup.ok);
    assert.equal((dup.value as { deduplicated: boolean }).deduplicated, true);

    const pending = await call("fulfillments", { projectId: "demo", status: "requested" });
    assert.ok(pending.ok);
    assert.equal((pending.value as { pending: number }).pending, 2);

    // 双单交付 + 幂等交付不重复记账
    const img = Buffer.from("fake-png-bytes").toString("base64");
    const img2 = Buffer.from("fake-png-bytes-2").toString("base64");
    const delivered = await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: kf.id, bytesBase64: img,
      mediaType: "image/png", license: "test-license", rights: "unconfirmed", deliveredBy: "tester",
      actualPrompt: "水彩风，主角走进雨巷（润色后首帧）", note: "首锚自检通过",
      idempotencyKey: "d-kf-1", expectedRevision: 1,
    });
    assert.ok(delivered.ok, JSON.stringify(delivered));
    const deliveredAgain = await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: kf.id, bytesBase64: img,
      mediaType: "image/png", license: "test-license", rights: "unconfirmed", deliveredBy: "tester",
      actualPrompt: "水彩风，主角走进雨巷（润色后首帧）", note: "首锚自检通过",
      idempotencyKey: "d-kf-1", expectedRevision: 1,
    });
    assert.ok(deliveredAgain.ok);
    assert.ok((await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: kfLast.id, bytesBase64: img2,
      mediaType: "image/png", license: "test-license", rights: "unconfirmed", deliveredBy: "tester",
      idempotencyKey: "d-kf-2", expectedRevision: 1,
    })).ok);
    const cost1 = await call("cost_report", { projectId: "demo" });
    assert.ok(cost1.ok);
    const ledger1 = (cost1.value as {
      ledger: { entryCount: number; totalActual: { quotaUnits: number };
        byActionKind: Record<string, unknown> };
    }).ledger;
    assert.equal(ledger1.entryCount, 2);
    assert.equal(ledger1.totalActual.quotaUnits, 2);
    assert.ok(ledger1.byActionKind["generation-keyframe"]);

    // 关键帧双锚成对提案 → 审批（哈希+审批人+时间）→ 应用 → 放行 visual
    const kfProposal = await call("keyframe_propose", {
      projectId: "demo", firstFulfillmentId: kf.id, lastFulfillmentId: kfLast.id,
      author: "agent", idempotencyKey: "kp1", expectedRevision: 1,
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
    // revision=2，visual 候选放行且携带首尾锚；通道 caps
    // firstLastFrame=false 降级首帧+尾姿态提示词并明示（ADR-025）
    const visualReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex: 0,
      idempotencyKey: "g-visual-1", expectedRevision: 2,
    });
    assert.ok(visualReq.ok, JSON.stringify(visualReq));
    const visual = (visualReq.value as {
      fulfillment: { id: string; candidateIndex: number;
        anchors: { first: string; last: string };
        anchorMode: string; degradationNote: string; prompt: string;
        referenceAssets: { hash: string; role: string }[] };
    }).fulfillment;
    assert.equal(visual.candidateIndex, 0);
    assert.ok(visual.anchors.first);
    assert.ok(visual.anchors.last);
    assert.equal(visual.anchorMode, "first-only-degraded");
    assert.match(visual.degradationNote, /firstLastFrame=false/);
    assert.match(visual.prompt, /尾帧目标姿态/);
    assert.ok(visual.referenceAssets.some(
      (r) => r.hash === visual.anchors.first && r.role === "first-frame"));
    assert.ok(!visual.referenceAssets.some((r) => r.role === "last-frame"));
    // 降级订单声称使用尾锚拒绝；如实回报交付自动记 take 且不自动选中
    assert.equal((await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: visual.id,
      bytesBase64: Buffer.from("fake-video").toString("base64"),
      mediaType: "video/mp4", license: "x", rights: "unconfirmed", deliveredBy: "tester",
      firstLastFrameUsed: true,
      idempotencyKey: "d-visual-fake", expectedRevision: 2,
    })).ok, false);
    const visualDelivered = await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: visual.id,
      bytesBase64: Buffer.from("fake-video").toString("base64"),
      mediaType: "video/mp4", license: "x", rights: "unconfirmed", deliveredBy: "tester",
      actualPrompt: "实际用词", firstLastFrameUsed: false,
      params: ["model=fake-chat-gen"],
      idempotencyKey: "d-visual-1", expectedRevision: 2,
    });
    assert.ok(visualDelivered.ok, JSON.stringify(visualDelivered));
    const takeInfo = (visualDelivered.value as {
      take: { shotId: string; takeId: string; selectedTakeId: null };
    }).take;
    assert.equal(takeInfo.shotId, "s1");
    assert.equal(takeInfo.selectedTakeId, null);
    const takeList = await call("take_list", { projectId: "demo", shotId: "s1" });
    assert.ok(takeList.ok);
    assert.equal(
      (takeList.value as { takeSets: { takes: unknown[] }[] }).takeSets[0]?.takes.length, 1);

    // 候选 1 发单后取消，验证取消语义。
    const visual2Req = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex: 1,
      idempotencyKey: "g-visual-2", expectedRevision: 2,
    });
    assert.ok(visual2Req.ok);
    const visual2 = (visual2Req.value as { fulfillment: { id: string } }).fulfillment;
    assert.ok((await call("fulfillment_cancel", {
      projectId: "demo", fulfillmentId: visual2.id, reason: "改主意",
      cancelledBy: "air", idempotencyKey: "cancel1", expectedRevision: 2,
    })).ok);
    const afterCancel = await call("fulfillments", { projectId: "demo", status: "cancelled" });
    assert.ok(afterCancel.ok);
    assert.equal(
      (afterCancel.value as { fulfillments: unknown[] }).fulfillments.length, 1);
    // 终态不可再交付
    assert.equal((await call("fulfillment_deliver", {
      projectId: "demo", fulfillmentId: visual2.id, bytesBase64: img,
      mediaType: "video/mp4", license: "x", rights: "unconfirmed", deliveredBy: "tester",
      idempotencyKey: "d-late", expectedRevision: 2,
    })).ok, false);

    // 过期：发短 TTL 单，推进时钟，列表懒过期
    const shortReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex: 2, ttlMs: 1000,
      idempotencyKey: "g-visual-short", expectedRevision: 2,
    });
    assert.ok(shortReq.ok);
    now += 2000;
    const expired = await call("fulfillments", { projectId: "demo", status: "expired" });
    assert.ok(expired.ok);
    assert.equal((expired.value as { fulfillments: unknown[] }).fulfillments.length, 1);

    // 拒绝：新单拒绝后终态
    const rejectReq = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex: 2,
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

test("预算门：按 takesPerShot 计划量预留，超预算发单前报计划量拒绝", async () => {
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
    // 默认 takesPerShot=3 预留 3 配额 > 预算 1：首单即拒绝并报计划量
    const planned = await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g0", expectedRevision: 1,
    });
    assert.equal(planned.ok, false);
    if (!planned.ok) {
      assert.match(planned.error.message, /超预算拒绝发单/);
      assert.match(planned.error.message, /takesPerShot=3/);
    }
    // 声明 takesPerShot=1 后 s1 放行、s2 超预算拒绝
    const planLayer = {
      id: "cmd-plan", expectedRevision: 1, author: "air", reason: "计划",
      scope: "generation", reversibility: "reversible",
      body: { kind: "add-layer", layer: {
        id: "plan", strength: 30, scope: "generation", author: "air",
        opinions: { generationPlan: { takesPerShot: 1 } },
      } },
    };
    const planProposed = await call("propose", {
      projectId: "demo", proposalId: "prop-plan", author: "air",
      commands: [planLayer], idempotencyKey: "p2", expectedRevision: 1,
    });
    assert.ok(planProposed.ok);
    const planHash = (planProposed.value as { proposal: { hash: string } }).proposal.hash;
    assert.ok((await call("approve", { projectId: "demo", proposalId: "prop-plan",
      expectedHash: planHash, idempotencyKey: "a2", expectedRevision: 1 })).ok);
    assert.ok((await call("apply", { projectId: "demo", proposalId: "prop-plan",
      idempotencyKey: "apply2", expectedRevision: 1 })).ok);
    assert.ok((await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual",
      idempotencyKey: "g1", expectedRevision: 2,
    })).ok);
    const over = await call("generation_request", {
      projectId: "demo", sceneId: "s2", stage: "visual",
      idempotencyKey: "g2", expectedRevision: 2,
    });
    assert.equal(over.ok, false);
    if (!over.ok) assert.match(over.error.message, /超预算拒绝发单/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("验证镜先行：未过整批拦截、警告选不放行、动态全过放行其余镜", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-verify-"));
  const store = new FileStore(root);
  const bus = new CommandBus(store);
  const service = new AirReelService(store, bus, {
    generationProviders: [fakeChat], now: () => 9_000_000,
  });
  const call = async (name: string, input: unknown) => {
    const tool = findTool(name); assert.ok(tool, name);
    return tool.execute(service, input);
  };
  const dynamic = ["action-density", "beat-accent", "upper-body",
    "cloth-physics", "anchor-pose-keyframe"];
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
          budget: { quotaUnits: 100 },
          generationPlan: { verificationShotId: "s1", takesPerShot: 2 },
          scenes: ["s1", "s2"].map((id) => ({
            id, title: id, subtitle: "字幕", narration: "旁白",
            durationTicks: 600000,
            generation: { prompt: `画面 ${id}`, kind: "video",
              characterIds: [], keyframe: false },
          })),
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
    // 验证镜未过：其余镜 visual 拦截（awaiting-verification）
    const blocked = await call("generation_request", {
      projectId: "demo", sceneId: "s2", stage: "visual", candidateIndex: 0,
      idempotencyKey: "g-s2-early", expectedRevision: 1,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.error.message, /awaiting-verification/);
    // 候选序号越界（takesPerShot=2）拒绝
    assert.equal((await call("generation_request", {
      projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex: 2,
      idempotencyKey: "g-s1-oob", expectedRevision: 1,
    })).ok, false);
    // 验证镜两候选交付，自动记 take
    const takeIds: string[] = [];
    for (const candidateIndex of [0, 1]) {
      const req = await call("generation_request", {
        projectId: "demo", sceneId: "s1", stage: "visual", candidateIndex,
        idempotencyKey: `g-s1-${candidateIndex}`, expectedRevision: 1,
      });
      assert.ok(req.ok, JSON.stringify(req));
      const fulfillment = (req.value as {
        fulfillment: { id: string; verification: boolean };
      }).fulfillment;
      assert.equal(fulfillment.verification, true);
      const delivered = await call("fulfillment_deliver", {
        projectId: "demo", fulfillmentId: fulfillment.id,
        bytesBase64: Buffer.from(`video-${candidateIndex}`).toString("base64"),
        mediaType: "video/mp4", license: "x", rights: "unconfirmed",
        deliveredBy: "tester",
        idempotencyKey: `d-s1-${candidateIndex}`, expectedRevision: 1,
      });
      assert.ok(delivered.ok, JSON.stringify(delivered));
      takeIds.push((delivered.value as { take: { takeId: string } }).take.takeId);
    }
    // 候选 0 动态项全 fail：无理由警告选拒绝，带 reviewer+理由可警告选，
    // 但警告选不放行整批
    assert.ok((await call("continuity_record", {
      projectId: "demo", checkId: "chk-s1-0", shotId: "s1", takeId: takeIds[0],
      referenceRole: "style", referenceAsset: "a".repeat(64),
      frameAsset: "b".repeat(64), verdict: "fail",
      qualityItems: dynamic.map((item) => `${item}:fail`),
      reviewerKind: "human", reviewerId: "air", note: "全项不合格",
      idempotencyKey: "chk-0", expectedRevision: 1,
    })).ok);
    assert.equal((await call("take_select", {
      projectId: "demo", shotId: "s1", takeId: takeIds[0], reviewer: "air",
      idempotencyKey: "sel-warn-noreason", expectedRevision: 1,
    })).ok, false);
    const warned = await call("take_select", {
      projectId: "demo", shotId: "s1", takeId: takeIds[0], reviewer: "air",
      warningReason: "先占位看整体节奏",
      idempotencyKey: "sel-warn", expectedRevision: 1,
    });
    assert.ok(warned.ok, JSON.stringify(warned));
    assert.equal((warned.value as { warning: boolean }).warning, true);
    assert.equal((await call("generation_request", {
      projectId: "demo", sceneId: "s2", stage: "visual", candidateIndex: 0,
      idempotencyKey: "g-s2-warned", expectedRevision: 1,
    })).ok, false);
    // 候选 1 动态全过并选中：验证通过，放行 s2
    assert.ok((await call("continuity_record", {
      projectId: "demo", checkId: "chk-s1-1", shotId: "s1", takeId: takeIds[1],
      referenceRole: "style", referenceAsset: "a".repeat(64),
      frameAsset: "b".repeat(64), verdict: "pass",
      qualityItems: dynamic.map((item) => `${item}:pass`),
      reviewerKind: "human", reviewerId: "air", note: "动态项全过",
      idempotencyKey: "chk-1", expectedRevision: 1,
    })).ok);
    assert.ok((await call("take_select", {
      projectId: "demo", shotId: "s1", takeId: takeIds[1], reviewer: "air",
      idempotencyKey: "sel-pass", expectedRevision: 1,
    })).ok);
    const released = await call("generation_request", {
      projectId: "demo", sceneId: "s2", stage: "visual", candidateIndex: 0,
      idempotencyKey: "g-s2-ok", expectedRevision: 1,
    });
    assert.ok(released.ok, JSON.stringify(released));
    assert.equal((released.value as {
      fulfillment: { verification: boolean };
    }).fulfillment.verification, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
