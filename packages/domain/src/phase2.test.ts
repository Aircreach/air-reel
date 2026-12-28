import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import {
  estimateRange,
  foldLog,
  judgeBudget,
  listVariants,
  parseLedgerEntry,
  projectBudget,
  projectRuntimeLock,
  projectScenes,
  projectVariant,
  summarizeLedger,
  type Command,
  type Layer,
  type LedgerEntry,
  type ProjectMeta,
  type ProjectState,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return {
    id: id.value,
    title: "Demo",
    seed: seed.value,
    canvas: { width: 1280, height: 720, frameRate: rate.value },
  };
};
const layer = (id: string, strength: number, opinions: Layer["opinions"]): Layer => {
  const parsed = parseLayerId(id);
  assert.ok(parsed.ok);
  return { id: parsed.value, strength, scope: id, author: "air", opinions, locksScope: false };
};
const stateWith = (layers: readonly Layer[]): ProjectState => {
  const log: Command[] = layers.map((l, i) => ({
    id: `cmd-${i}` as Command["id"],
    expectedRevision: i,
    author: "air",
    reason: "test",
    scope: l.scope,
    reversibility: "reversible",
    body: { kind: "add-layer", layer: l },
  }));
  const state = foldLog(meta(), log);
  assert.ok(state.ok);
  return state.value;
};
const structure = layer("structure", 10, {
  scenes: [
    { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白一", durationTicks: 600000 },
  ],
});
const variants = layer("variants", 15, {
  "variant.vertical.canvas": { width: 720, height: 1280 },
  "variant.vertical.subtitle": { bottomPermille: 140, sidePermille: 80, fontPermille: 28 },
  "variant.square.canvas": { width: 1080, height: 1080 },
  "variant.square.subtitle": { bottomPermille: 90, sidePermille: 60, fontPermille: 34 },
});

test("variant：多规格派生投影与安全区随 variant", () => {
  const state = stateWith([structure, variants]);
  assert.deepEqual(listVariants(state), ["square", "vertical"]);
  const base = projectVariant(state);
  assert.ok(base.ok);
  assert.equal(base.value.canvas.width, 1280);
  assert.equal(base.value.subtitle.bottomPermille, 72);
  const vertical = projectVariant(state, "vertical");
  assert.ok(vertical.ok);
  assert.equal(vertical.value.canvas.width, 720);
  assert.equal(vertical.value.canvas.height, 1280);
  assert.equal(vertical.value.subtitle.bottomPermille, 140);
  assert.equal(vertical.value.canvas.frameRate.num, 30);
  // 未声明变体不静默回落
  assert.equal(projectVariant(state, "nope").ok, false);
  // 场景同源：变体不复制结构
  const scenes = projectScenes(state, "vertical");
  assert.ok(scenes.ok);
  assert.equal(scenes.value[0]?.id, "s1");
});

test("variant：非法安全区意见拒绝", () => {
  const bad = stateWith([
    structure,
    layer("variants", 15, {
      "variant.x.canvas": { width: 720, height: 1280 },
      "variant.x.subtitle": { bottomPermille: 9999, sidePermille: 0, fontPermille: 0 },
    }),
  ]);
  assert.equal(projectVariant(bad, "x").ok, false);
});

test("runtime 锁定与预算意见投影", () => {
  const state = stateWith([
    structure,
    layer("config", 20, {
      runtime: { providerId: "remotion" },
      budget: { wallClockMs: 60000, quotaUnits: 100 },
    }),
  ]);
  const lock = projectRuntimeLock(state);
  assert.ok(lock.ok);
  assert.equal(lock.value, "remotion");
  const budget = projectBudget(state);
  assert.ok(budget.ok);
  assert.equal(budget.value?.wallClockMs, 60000);
  assert.equal(budget.value?.currencyMinor, 0);
  const plain = stateWith([structure]);
  const noLock = projectRuntimeLock(plain);
  assert.ok(noLock.ok);
  assert.equal(noLock.value, null);
});

const entry = (partial: Partial<LedgerEntry>): LedgerEntry => ({
  id: "ledger-1",
  actionKind: "render-scene",
  providerId: "hyperframes",
  estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 10000 },
  actual: { currencyMinor: 0, quotaUnits: 10, wallClockMs: 15000 },
  estimateSource: "provider-estimate",
  outcome: "succeeded",
  recordedAtMs: 1,
  ...partial,
});

test("ledger：汇总、偏差与无预估维度不编造百分比", () => {
  const summary = summarizeLedger([
    entry({}),
    entry({
      id: "ledger-2",
      providerId: "edge-tts",
      actionKind: "narration",
      estimate: { currencyMinor: 0, quotaUnits: 20, wallClockMs: 2000 },
      actual: { currencyMinor: 0, quotaUnits: 20, wallClockMs: 1000 },
    }),
  ]);
  assert.equal(summary.entryCount, 2);
  assert.equal(summary.totalActual.wallClockMs, 16000);
  assert.equal(summary.deviation.wallClockMs, 4000);
  assert.equal(summary.deviationPermille.currencyMinor, null);
  assert.equal(summary.byProvider["hyperframes"]?.count, 1);
  assert.equal(parseLedgerEntry(entry({})).ok, true);
  assert.equal(parseLedgerEntry({ ...entry({}), actual: { currencyMinor: -1 } }).ok, false);
  assert.equal(parseLedgerEntry({ ...entry({}), outcome: "whatever" }).ok, false);
});

test("ledger：成本区间带来源（有历史按偏差、无历史 ±50%）", () => {
  const estimate = { currencyMinor: 0, quotaUnits: 0, wallClockMs: 10000 };
  const noHistory = estimateRange(estimate, []);
  assert.equal(noHistory.source, "provider-estimate");
  assert.equal(noHistory.low.wallClockMs, 5000);
  assert.equal(noHistory.high.wallClockMs, 15000);
  const withHistory = estimateRange(estimate, [entry({})], "hyperframes");
  assert.equal(withHistory.source, "ledger-deviation");
  assert.match(withHistory.detail, /账本/);
  assert.ok(withHistory.high.wallClockMs >= 15000);
});

test("ledger：超预算判定（0 维不限）", () => {
  const verdict = judgeBudget(
    { currencyMinor: 0, quotaUnits: 5, wallClockMs: 60000 },
    { currencyMinor: 999, quotaUnits: 10, wallClockMs: 1000 },
  );
  assert.equal(verdict.overBudget, true);
  assert.deepEqual(verdict.exceededDimensions, ["quotaUnits"]);
  const okVerdict = judgeBudget(
    { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    { currencyMinor: 999, quotaUnits: 999, wallClockMs: 999 },
  );
  assert.equal(okVerdict.overBudget, false);
});
