// integrity：审计批次1（完整性与并发）platform 回归——原子写/严格读、
// JSONL 尾行、项目写锁、幂等全入参哈希、render/runner 抛错落终态。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  err,
  frameRate,
  ok,
  parseLayerId,
  parseProjectId,
  parseSeed,
  type JsonValue,
  type ProjectId,
} from "@aircreach/air-reel-core";
import type { Command, Layer, ProjectMeta, Proposal } from "@aircreach/air-reel-domain";
import { AirReelService } from "./service.js";
import { CommandBus } from "./bus.js";
import { FileStore } from "./store.js";
import { runPlan } from "./runner.js";
import { planProject } from "@aircreach/air-reel-engine";

const meta = (id = "demo"): ProjectMeta => {
  const pid = parseProjectId(id);
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(pid.ok && seed.ok && rate.ok);
  return { id: pid.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const layer = (id: string, opinions: Layer["opinions"] = { x: 1 }): Layer => {
  const parsed = parseLayerId(id);
  assert.ok(parsed.ok);
  return { id: parsed.value, strength: 10, scope: "structure", author: "air", opinions, locksScope: false };
};
const addCmd = (id: string, revision: number, l: Layer): Command => ({
  id: id as Command["id"], expectedRevision: revision, author: "air", reason: "t",
  scope: "structure", reversibility: "reversible", body: { kind: "add-layer", layer: l },
});
const sceneOpinions = {
  scenes: [{
    id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000,
    generation: { prompt: "雨巷", kind: "image", characterIds: [], keyframe: false },
  }],
};

async function withRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "air-reel-integrity-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("完整性：store 初始化 fulfillments、拒绝覆盖、缺登记表 err、meta id 校验、putBlob 跳过重写", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    assert.ok((await bus.createProject(meta())).ok);
    const dir = store.projectPath(meta().id);
    assert.equal(await readFile(join(dir, "fulfillments.json"), "utf8"), "[]");
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-0", 0, layer("a")))).ok);
    // 已有 meta 拒绝覆盖，日志不被清掉
    assert.equal((await store.createProject(meta())).ok, false);
    const log = await store.readLog(meta().id);
    assert.ok(log.ok);
    assert.equal(log.value.length, 1);
    // 原子写无 tmp 残留
    for (const name of [...await readdir(dir), ...await readdir(join(root, "blobs"))]) {
      assert.ok(!name.includes(".tmp-"), `tmp 残留: ${name}`);
    }
    // putBlob 已存在跳过重写
    const bytes = new TextEncoder().encode("blob-bytes");
    const hash = await store.putBlob(bytes);
    assert.ok(hash.ok);
    await writeFile(store.blobPath(hash.value), "tampered!!");
    assert.ok((await store.putBlob(bytes)).ok);
    assert.equal(await readFile(store.blobPath(hash.value), "utf8"), "tampered!!");
    // 缺登记表/账本 err（零兼容，不容忍）
    await rm(join(dir, "jobs.json"));
    assert.equal((await store.readJobs(meta().id)).ok, false);
    await rm(join(dir, "ledger.jsonl"));
    assert.equal((await store.readLedger(meta().id)).ok, false);
    await rm(join(dir, "fulfillments.json"));
    assert.equal((await store.readFulfillments(meta().id)).ok, false);
    // meta.id 与目录不一致拒绝
    assert.ok((await bus.createProject(meta("demo2"))).ok);
    const metaPath = join(store.projectPath(meta("demo2").id), "meta.json");
    const rawMeta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, JSON.stringify({ ...rawMeta, id: "demo" }));
    assert.equal((await store.readMeta(meta("demo2").id)).ok, false);
  });
});

test("完整性：JSONL 尾行半写容忍、中段损坏与尾行形状坏 err、追加恢复", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    assert.ok((await bus.createProject(meta())).ok);
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-0", 0, layer("a")))).ok);
    const dir = store.projectPath(meta().id);
    // 尾行半写：忽略
    await appendFile(join(dir, "log.jsonl"), '{"id":"cmd-x","expectedRev');
    let log = await store.readLog(meta().id);
    assert.ok(log.ok);
    assert.equal(log.value.length, 1);
    // 追加恢复：半行截断，新命令正常落盘
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-1", 1, layer("b")))).ok);
    log = await store.readLog(meta().id);
    assert.ok(log.ok);
    assert.equal(log.value.length, 2);
    // 中段损坏 err
    const good = await readFile(join(dir, "log.jsonl"), "utf8");
    const lines = good.trim().split("\n");
    await writeFile(join(dir, "log.jsonl"), `${lines[0]}\nnot-json\n${lines[1]}\n`);
    assert.equal((await store.readLog(meta().id)).ok, false);
    // 尾行 JSON 合法但形状坏 err
    await writeFile(join(dir, "log.jsonl"), `${good}{"bogus":1}\n`);
    assert.equal((await store.readLog(meta().id)).ok, false);
    // ledger 同规则
    const entry = {
      id: "ledger-1", actionKind: "render-scene", providerId: "fake",
      estimate: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
      actual: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
      estimateSource: "provider-estimate" as const, outcome: "succeeded" as const,
      recordedAtMs: 1,
    };
    assert.ok((await store.appendLedger(meta().id, entry)).ok);
    await appendFile(join(dir, "ledger.jsonl"), '{"id":"ledger-2","act');
    const ledger = await store.readLedger(meta().id);
    assert.ok(ledger.ok);
    assert.equal(ledger.value.length, 1);
    await writeFile(join(dir, "ledger.jsonl"), `not-json\n${JSON.stringify(entry)}\n`);
    assert.equal((await store.readLedger(meta().id)).ok, false);
  });
});

test("完整性：项目写锁串行并发写、重入、活锁超时、陈旧锁回收", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, {});
    assert.ok((await bus.createProject(meta())).ok);
    // 并发 dispatch 同 revision：一成一冲突，日志只落一条
    const results = await Promise.all([
      bus.dispatch(meta().id, addCmd("cmd-a", 0, layer("a"))),
      bus.dispatch(meta().id, addCmd("cmd-b", 0, layer("b"))),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const log = await store.readLog(meta().id);
    assert.ok(log.ok);
    assert.equal(log.value.length, 1);
    // 并发 propose 不丢更新
    const proposal = (id: string, cmdId: string, layerId: string): Proposal<"proposed"> => ({
      id: id as Proposal["id"], baseRevision: 1, author: "agent", status: "proposed",
      acceptedCommandIds: [], commands: [addCmd(cmdId, 1, layer(layerId))],
    });
    const proposed = await Promise.all([
      service.propose(meta().id, proposal("prop-1", "cmd-p1", "p1"), "k-p1", 1),
      service.propose(meta().id, proposal("prop-2", "cmd-p2", "p2"), "k-p2", 1),
    ]);
    assert.ok(proposed.every((r) => r.ok));
    const proposals = await bus.proposals(meta().id);
    assert.ok(proposals.ok);
    assert.equal(proposals.value.length, 2);
    // 重入不死锁
    const nested = await store.withProjectLock(meta().id, () =>
      store.withProjectLock(meta().id, async () => ok(42)));
    assert.ok(nested.ok);
    assert.equal(nested.value, 42);
    // 跨进程活锁：锁文件 pid 存活 → 超时 err
    const impatient = new FileStore(root, { lockTimeoutMs: 300 });
    await mkdir(join(root, "locks"), { recursive: true });
    const lockPath = join(root, "locks", "demo.lock");
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), token: "x" }));
    const timedOut = await impatient.withProjectLock(meta().id, async () => ok(1));
    assert.equal(timedOut.ok, false);
    // 陈旧锁：pid 已死 + mtime 超 30s → 回收后正常加锁
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(dead.pid);
    await writeFile(lockPath, JSON.stringify({ pid: dead.pid, acquiredAtMs: 0, token: "stale" }));
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    const reclaimed = await impatient.withProjectLock(meta().id, async () => ok(2));
    assert.ok(reclaimed.ok);
    assert.equal(reclaimed.value, 2);
  });
});

test("完整性：dispatch 同 id 同内容幂等、异内容 conflict", async () => {
  await withRoot(async (root) => {
    const bus = new CommandBus(new FileStore(root));
    assert.ok((await bus.createProject(meta())).ok);
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-0", 0, layer("a")))).ok);
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-0", 0, layer("a")))).ok);
    const conflict = await bus.dispatch(
      meta().id, addCmd("cmd-0", 0, layer("a", { x: 2 })));
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.error.kind, "conflict");
  });
});

test("完整性：幂等 requestHash 覆盖全部入参（propose/approve/generation/deliver/reject）", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, { now: () => 1_000_000 });
    const id: ProjectId = meta().id;
    assert.ok((await service.createProject(meta(), "k-create")).ok);
    const proposal: Proposal<"proposed"> = {
      id: "prop-1" as Proposal["id"], baseRevision: 0, author: "agent", status: "proposed",
      acceptedCommandIds: [],
      commands: [addCmd("cmd-0", 0, layer("structure", sceneOpinions))],
    };
    const proposed = await service.propose(id, proposal, "k-prop", 0);
    assert.ok(proposed.ok);
    const hash = ((proposed.value as { proposal: { hash: string } }).proposal).hash;
    // 同键改命令体 → conflict
    const tampered: Proposal<"proposed"> = {
      ...proposal,
      commands: [addCmd("cmd-0", 0, layer("structure", { x: 9 }))],
    };
    assert.equal((await service.propose(id, tampered, "k-prop", 0)).ok, false);
    // approve 同键改 approvedAtMs → conflict；同参重放 ok
    assert.ok((await service.approve(id, proposal.id, hash, "k-approve", 0, "air", 100)).ok);
    assert.equal((await service.approve(id, proposal.id, hash, "k-approve", 0, "air", 200)).ok, false);
    assert.ok((await service.approve(id, proposal.id, hash, "k-approve", 0, "air", 100)).ok);
    assert.ok((await service.apply(id, proposal.id, null, "k-apply", 0)).ok);
    // generation_request 同键改 ttl → conflict
    const gen = await service.requestGeneration(
      id, { sceneId: "s1", stage: "visual", providerId: "fake-gen", ttlMs: 1000 }, "k-gen", 1);
    assert.ok(gen.ok);
    const fulfillmentId = (gen.value as { fulfillment: { id: string } }).fulfillment.id;
    assert.equal((await service.requestGeneration(
      id, { sceneId: "s1", stage: "visual", providerId: "fake-gen", ttlMs: 2000 }, "k-gen", 1)).ok, false);
    assert.equal((await service.requestGeneration(
      id, { sceneId: "s1", stage: "visual", providerId: "fake-gen", ttlMs: 1000,
        rightsRequirement: "commercial-confirmed" }, "k-gen", 1)).ok, false);
    // deliver 同键改 license → conflict
    const deliverInput = {
      bytesBase64: Buffer.from("img-bytes").toString("base64"),
      mediaType: "image/png", license: "license-1", rights: "unconfirmed" as const, deliveredBy: "tester",
    };
    assert.ok((await service.deliverFulfillment(id, fulfillmentId, deliverInput, "k-del", 1)).ok);
    assert.equal((await service.deliverFulfillment(
      id, fulfillmentId, { ...deliverInput, license: "license-2" }, "k-del", 1)).ok, false);
    assert.equal((await service.deliverFulfillment(
      id, fulfillmentId, { ...deliverInput, cost: { currencyMinor: 5, quotaUnits: 1, wallClockMs: 0 } },
      "k-del", 1)).ok, false);
    // fulfillment reject 同键改 reason/by → conflict
    const gen2 = await service.requestGeneration(
      id, { sceneId: "s1", stage: "visual", providerId: "fake-gen", ttlMs: 1000 }, "k-gen-2", 1);
    assert.ok(gen2.ok);
    const fulfillment2 = (gen2.value as { fulfillment: { id: string } }).fulfillment.id;
    assert.ok((await service.rejectFulfillment(id, fulfillment2, "reason-1", "air", "k-rej", 1)).ok);
    assert.equal((await service.rejectFulfillment(id, fulfillment2, "reason-2", "air", "k-rej", 1)).ok, false);
    assert.equal((await service.rejectFulfillment(id, fulfillment2, "reason-1", "other", "k-rej", 1)).ok, false);
  });
});

test("完整性：幂等记录读/写失败 err 且不继续执行", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, {});
    assert.ok((await service.createProject(meta(), "k-create")).ok);
    const proposal: Proposal<"proposed"> = {
      id: "prop-1" as Proposal["id"], baseRevision: 0, author: "agent", status: "proposed",
      acceptedCommandIds: [], commands: [addCmd("cmd-0", 0, layer("a"))],
    };
    const originalRead = store.readIdempotency.bind(store);
    store.readIdempotency = async () => err({ kind: "io", message: "模拟读失败" });
    assert.equal((await service.propose(meta().id, proposal, "k-prop", 0)).ok, false);
    store.readIdempotency = originalRead;
    // 读失败时未执行：提案不存在
    const proposals = await bus.proposals(meta().id);
    assert.ok(proposals.ok);
    assert.equal(proposals.value.length, 0);
    const originalWrite = store.writeIdempotency.bind(store);
    store.writeIdempotency = async () => err({ kind: "io", message: "模拟写失败" });
    assert.equal((await service.propose(meta().id, proposal, "k-prop", 0)).ok, false);
    store.writeIdempotency = originalWrite;
  });
});

test("完整性：render port 抛错落 failed、同键重调返回终态；runner handler 抛错不击穿", async () => {
  await withRoot(async (root) => {
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const service = new AirReelService(store, bus, {
      render: async () => {
        throw new Error("port 爆炸");
      },
    });
    assert.ok((await bus.createProject(meta())).ok);
    assert.ok((await bus.dispatch(meta().id, addCmd("cmd-0", 0, layer("structure", sceneOpinions)))).ok);
    const started = await service.render(meta().id, "out.mp4", "k-render", 1);
    assert.ok(started.ok);
    const jobId = (started.value as { job: { id: string; status: string } }).job.id;
    assert.equal((started.value as { job: { status: string } }).job.status, "running");
    const finished = await service.waitJob(meta().id, jobId);
    assert.ok(finished.ok);
    assert.equal(finished.value.status, "failed");
    assert.match(finished.value.detail ?? "", /port 爆炸/);
    // 同幂等键重调返回终态摘要而非旧 running
    const again = await service.render(meta().id, "out.mp4", "k-render", 1);
    assert.ok(again.ok);
    assert.equal((again.value as { job: { status: string } }).job.status, "failed");
    // runner handler 抛错捕获为动作失败
    const state = await bus.state(meta().id);
    assert.ok(state.ok);
    const plan = planProject(state.value, {
      providerId: "fake", providerFingerprint: "fake@test-1", ffmpegVersion: "ffmpeg-test",
      loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 },
    });
    assert.ok(plan.ok);
    const throwing = async (): Promise<never> => {
      throw new Error("handler 爆炸");
    };
    const report = await runPlan(plan.value, {
      "render-scene": throwing, concat: throwing, qa: throwing,
    }, store, { concurrency: 1, maxActions: 10 });
    assert.equal(report.ok, false);
    if (!report.ok) assert.match(report.error.message, /handler 爆炸/);
    const summary: JsonValue = { checked: true };
    assert.ok(summary);
  });
});
