import assert from "node:assert/strict";
import { test } from "node:test";
import { parseExplainerScript } from "@aircreach/air-reel-recipes";

test("配方脚本校验经 recipes 公开面（cli 只组装不自带解析）", () => {
  const good = parseExplainerScript({
    projectId: "demo",
    title: "Demo",
    seed: "seed-1",
    scenes: [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白" }],
  });
  assert.ok(good.ok);
  assert.equal(parseExplainerScript({ scenes: [] }).ok, false);
});
