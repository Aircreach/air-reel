// integrity：审计批次1（完整性与并发）domain 回归——哈希全量、锁定以
// 被操作层 scope 为准、封闭对象、scene id、提案状态一致性、budget。
import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import {
  assetSchema,
  commandSchema,
  foldLog,
  parseProposal,
  projectBudget,
  projectScenes,
  proposalHash,
  stateHash,
  type Command,
  type Layer,
  type ProjectMeta,
  type Proposal,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return { id: id.value, title: "Demo", seed: seed.value, canvas: { width: 1280, height: 720, frameRate: rate.value } };
};
const layer = (id: string, extra?: Partial<Layer>): Layer => {
  const parsed = parseLayerId(id);
  assert.ok(parsed.ok);
  return {
    id: parsed.value, strength: 10, scope: "structure", author: "air",
    opinions: { x: 1 }, locksScope: false, ...extra,
  };
};
const cmd = (n: number, body: Command["body"], extra?: Partial<Command>): Command =>
  ({
    id: `cmd-${n}`, expectedRevision: n, author: "air", reason: "test",
    scope: "structure", reversibility: "reversible", body, ...extra,
  }) as Command;
const proposal = (extra?: Partial<Proposal>): Proposal =>
  ({
    id: "prop-1", baseRevision: 0, author: "agent", status: "proposed",
    acceptedCommandIds: [],
    commands: [cmd(0, { kind: "add-layer", layer: layer("a") })],
    ...extra,
  }) as Proposal;

test("完整性：proposalHash 绑定完整提案内容，改命令体哈希必变", () => {
  const base = proposalHash(proposal());
  const bodyChanged = proposal({
    commands: [cmd(0, { kind: "add-layer", layer: layer("a", { opinions: { x: 2 } }) })],
  });
  assert.notEqual(proposalHash(bodyChanged), base);
  assert.notEqual(proposalHash(proposal({ author: "other" })), base);
  assert.notEqual(
    proposalHash(proposal({ acceptedCommandIds: ["cmd-9" as Command["id"]] })),
    base,
  );
  const reasonChanged = proposal({
    commands: [cmd(0, { kind: "add-layer", layer: layer("a") }, { reason: "别的理由" })],
  });
  assert.notEqual(proposalHash(reasonChanged), base);
  // 同内容同哈希（确定性）
  assert.equal(proposalHash(proposal()), base);
});

test("完整性：stateHash 纳入层栈全量，同 resolved 不同层栈异哈希", () => {
  const hashOf = (l: Layer): string => {
    const state = foldLog(meta(), [cmd(0, { kind: "add-layer", layer: l }, { scope: l.scope })]);
    assert.ok(state.ok);
    return stateHash(state.value);
  };
  const base = hashOf(layer("a"));
  assert.notEqual(hashOf(layer("a", { locksScope: true })), base);
  assert.notEqual(hashOf(layer("a", { author: "other" })), base);
  assert.notEqual(hashOf(layer("a", { strength: 99 })), base);
  assert.notEqual(hashOf(layer("a", { scope: "other-scope" })), base);
  assert.equal(hashOf(layer("a")), base);
});

test("完整性：foldLog 锁定以被操作层 scope 为准，声明 scope 不一致拒绝", () => {
  const lockCmd = cmd(0, {
    kind: "add-layer",
    layer: layer("lock", { locksScope: true, author: "owner" }),
  }, { author: "owner" });
  // 他人声明未锁定 scope、实际加 structure 层：绕过尝试拒绝
  const bypass = cmd(1, { kind: "add-layer", layer: layer("c") },
    { author: "agent", scope: "unlocked-scope" });
  assert.equal(foldLog(meta(), [lockCmd, bypass]).ok, false);
  // 他人如实声明 structure：锁定拒绝
  const honest = cmd(1, { kind: "add-layer", layer: layer("c") }, { author: "agent" });
  assert.equal(foldLog(meta(), [lockCmd, honest]).ok, false);
  // 他人撤锁定层（声明别的 scope 绕过 / 如实声明）都拒绝
  const removeBypass = cmd(1, { kind: "remove-layer", layerId: layer("lock").id },
    { author: "agent", scope: "unlocked-scope" });
  assert.equal(foldLog(meta(), [lockCmd, removeBypass]).ok, false);
  const removeHonest = cmd(1, { kind: "remove-layer", layerId: layer("lock").id },
    { author: "agent" });
  assert.equal(foldLog(meta(), [lockCmd, removeHonest]).ok, false);
  // 锁定者本人可撤自己的锁定层，撤后他人可改
  const removeOwn = cmd(1, { kind: "remove-layer", layerId: layer("lock").id },
    { author: "owner" });
  const after = cmd(2, { kind: "add-layer", layer: layer("c") }, { author: "agent" });
  assert.ok(foldLog(meta(), [lockCmd, removeOwn, after]).ok);
  // 无锁定时 cmd.scope 与 layer.scope 不一致同样拒绝
  const mismatch = cmd(0, { kind: "add-layer", layer: layer("a", { scope: "s2" }) });
  const mismatchResult = foldLog(meta(), [mismatch]);
  assert.equal(mismatchResult.ok, false);
  if (!mismatchResult.ok) assert.equal(mismatchResult.error.kind, "conflict");
});

test("完整性：sObject 拒绝未知字段，开放对象（opinions/params）不受影响", () => {
  const good = JSON.parse(JSON.stringify(
    cmd(0, { kind: "add-layer", layer: layer("a", { opinions: { any: { deep: [1, "x"] } } }) }),
  )) as Record<string, unknown>;
  assert.ok(commandSchema.parse(good).ok);
  assert.equal(commandSchema.parse({ ...good, bogus: 1 }).ok, false);
  const body = good["body"] as Record<string, unknown>;
  assert.equal(commandSchema.parse({ ...good, body: { ...body, bogus: 1 } }).ok, false);
  const layerRaw = body["layer"] as Record<string, unknown>;
  assert.equal(
    commandSchema.parse({ ...good, body: { ...body, layer: { ...layerRaw, bogus: 1 } } }).ok,
    false,
  );
  const asset = {
    hash: "a".repeat(64), mediaType: "image/png", byteLength: 3,
    provenance: {
      source: "s", license: "l", rights: "unknown", params: { model: "m", seed: "1" },
      cost: { currencyMinor: 0, quotaUnits: 1, wallClockMs: 0 },
    },
  };
  assert.ok(assetSchema.parse(asset).ok);
  assert.equal(assetSchema.parse({ ...asset, bogus: 1 }).ok, false);
  assert.equal(
    assetSchema.parse({ ...asset, provenance: { ...asset.provenance, bogus: 1 } }).ok,
    false,
  );
});

test("完整性：projectScenes 校验 scene id（core ID 规则）", () => {
  const stateWithSceneId = (id: string) => {
    const state = foldLog(meta(), [cmd(0, {
      kind: "add-layer",
      layer: layer("structure", {
        opinions: {
          scenes: [{ id, title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000 }],
        },
      }),
    })]);
    assert.ok(state.ok);
    return state.value;
  };
  assert.ok(projectScenes(stateWithSceneId("scene-1")).ok);
  for (const bad of ["场景一", "-leading", "has space", "a/b", ""]) {
    const result = projectScenes(stateWithSceneId(bad));
    assert.equal(result.ok, false, `scene id ${JSON.stringify(bad)} 应拒绝`);
  }
});

test("完整性：parseProposal 状态一致性与 commandSchema 字段校验", () => {
  const raw = JSON.parse(JSON.stringify(proposal())) as Record<string, unknown>;
  assert.ok(parseProposal(raw).ok);
  // approved 必须有 approval
  assert.equal(parseProposal({ ...raw, status: "approved" }).ok, false);
  assert.ok(parseProposal({
    ...raw, status: "approved",
    approval: { hash: "a".repeat(64), approver: "air", approvedAtMs: 1 },
  }).ok);
  // approvedAtMs 负数拒绝
  assert.equal(parseProposal({
    ...raw, status: "approved",
    approval: { hash: "a".repeat(64), approver: "air", approvedAtMs: -1 },
  }).ok, false);
  // invalidated 必须有 invalidReason
  assert.equal(parseProposal({ ...raw, status: "invalidated" }).ok, false);
  assert.ok(parseProposal({ ...raw, status: "invalidated", invalidReason: "冲突" }).ok);
  // applied 不得有待应用 commands
  assert.equal(parseProposal({ ...raw, status: "applied" }).ok, false);
  assert.ok(parseProposal({
    ...raw, status: "applied", commands: [], acceptedCommandIds: ["cmd-0"],
  }).ok);
  // baseRevision 负数 / author 空
  assert.equal(parseProposal({ ...raw, baseRevision: -1 }).ok, false);
  assert.equal(parseProposal({ ...raw, author: "" }).ok, false);
  // commands id 重复
  const commands = raw["commands"] as unknown[];
  assert.equal(parseProposal({ ...raw, commands: [...commands, ...commands] }).ok, false);
  // accepted 与 commands 重叠
  assert.equal(parseProposal({ ...raw, acceptedCommandIds: ["cmd-0"] }).ok, false);
  // commandSchema：expectedRevision 负数、author/scope 空
  const command = commands[0] as Record<string, unknown>;
  assert.equal(commandSchema.parse({ ...command, expectedRevision: -1 }).ok, false);
  assert.equal(commandSchema.parse({ ...command, author: "" }).ok, false);
  assert.equal(commandSchema.parse({ ...command, scope: "" }).ok, false);
});

test("完整性：budget 未知字段与负数报错", () => {
  const stateWithBudget = (budget: Record<string, number>) => {
    const state = foldLog(meta(), [cmd(0, {
      kind: "add-layer", layer: layer("a", { opinions: { budget } }),
    })]);
    assert.ok(state.ok);
    return state.value;
  };
  assert.ok(projectBudget(stateWithBudget({ quotaUnits: 3 })).ok);
  assert.equal(projectBudget(stateWithBudget({ quotaUnits: 3, bogus: 1 })).ok, false);
  assert.equal(projectBudget(stateWithBudget({ quotaUnits: -1 })).ok, false);
});
