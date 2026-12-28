import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_SCENES_PER_RENDER } from "@aircreach/air-reel-engine";
import { parseExplainerScript } from "./explainer.js";
import { parseGeneratedScript } from "./generated.js";

const scriptWithScenes = (count: number): unknown => ({
  projectId: "demo",
  title: "Demo",
  seed: "seed-1",
  scenes: Array.from({ length: count }, (_, i) => ({
    id: `s${i + 1}`,
    title: `标题${i + 1}`,
    subtitle: "字幕",
    narration: "旁白",
  })),
});

test("规模预检：场景数超上限解析期拒绝并给出路（配音花费前）", () => {
  assert.equal(MAX_SCENES_PER_RENDER, 98);
  const over = parseExplainerScript(scriptWithScenes(99));
  assert.equal(over.ok, false);
  if (!over.ok) {
    assert.match(over.error.message, /99 个超单次渲染上限 98/);
    assert.match(over.error.message, /出路：拆成多个脚本/);
    assert.match(over.error.message, /尚未产生配音花费/);
  }
  // 生成配方共用同一解析预检。
  assert.equal(parseGeneratedScript(scriptWithScenes(120)).ok, false);
  // 恰好上限通过。
  assert.ok(parseExplainerScript(scriptWithScenes(98)).ok);
});
