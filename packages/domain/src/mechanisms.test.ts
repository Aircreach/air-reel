import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyFailure, parseFailureClass, parseSeriesBible, parseTimeRemap,
  referenceSetHashes, remapSetptsExpression, remapSourceTicks, retryDecision,
} from "./index.js";

test("救场时间重映射：分段线性对拍、斜率界、setpts 表达式", () => {
  const remap = parseTimeRemap({
    points: [
      { sourceTicks: 60000, targetTicks: 0 },
      { sourceTicks: 420000, targetTicks: 360000 },
      { sourceTicks: 780000, targetTicks: 720000 },
    ],
    handleBeforeTicks: 60000, handleAfterTicks: 60000,
    interpolate: "minterpolate",
  });
  assert.ok(remap.ok);
  assert.equal(remapSourceTicks(remap.value, 0), 60000);
  assert.equal(remapSourceTicks(remap.value, 360000), 420000);
  assert.match(remapSetptsExpression(remap.value), /setpts=/);
  // 极端变速拒绝
  assert.equal(parseTimeRemap({
    points: [{ sourceTicks: 0, targetTicks: 0 }, { sourceTicks: 10000, targetTicks: 720000 }],
    handleBeforeTicks: 0, handleAfterTicks: 0, interpolate: "none",
  }).ok, false);
});

test("失败分类与重试策略：503 退避、配额等待、超限上报", () => {
  assert.equal(classifyFailure("HTTP 503").kind, "transport");
  assert.equal(classifyFailure("quota exceeded").kind, "quota");
  assert.equal(classifyFailure("content policy blocked").kind, "policy");
  assert.deepEqual(retryDecision(classifyFailure("503"), 1),
    { action: "retry-backoff", delayMs: 10000 });
  assert.equal(retryDecision(classifyFailure("503"), 3).action, "escalate-human");
  assert.equal(retryDecision(
    { kind: "quality", failedItems: ["beat-accent"], detail: "慢半拍" }, 0,
  ).action, "rescue-edit");
  assert.ok(parseFailureClass({ kind: "quality", failedItems: ["x"], detail: "d" }).ok);
  assert.equal(parseFailureClass({ kind: "quality", detail: "d" }).ok, false);
});

test("参考图组：主图唯一、旧形拒绝、主图优先选子集", () => {
  const h = (c: string) => c.repeat(64);
  const bible = (refs: unknown) => ({
    id: "b", version: 1, title: "t",
    characters: [{ id: "a", name: "A", promptTemplate: "{prompt}", negativePrompt: "",
      referenceSet: refs, outfits: [] }],
    locations: [], props: [],
    style: { prompt: "s", negativePrompt: "", referenceSet: [] },
  });
  const okBible = parseSeriesBible(bible([
    { hash: h("a"), role: "character", angle: "front", primary: true },
    { hash: h("b"), role: "character", angle: "side", primary: false },
  ]));
  assert.ok(okBible.ok);
  assert.deepEqual(
    referenceSetHashes(okBible.value.characters[0]!.referenceSet, 1), [h("a")]);
  assert.equal(parseSeriesBible(bible([
    { hash: h("a"), role: "character", primary: true },
    { hash: h("b"), role: "character", primary: true },
  ])).ok, false);
  const old = bible([]) as { characters: Record<string, unknown>[] };
  old.characters[0]!["referenceAssets"] = [h("a")];
  const oldResult = parseSeriesBible(old);
  assert.equal(oldResult.ok, false);
  if (!oldResult.ok) assert.match(oldResult.error.message, /referenceSet/);
});
