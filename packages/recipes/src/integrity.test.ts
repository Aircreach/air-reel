// integrity：审计批次1 recipes 回归——脚本 scene id 与投影层同一 ID 规则。
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseExplainerScript } from "./explainer.js";
import { parseGeneratedScript } from "./generated.js";

const script = (sceneId: string) => ({
  projectId: "demo", title: "Demo", seed: "seed-1",
  scenes: [{ id: sceneId, title: "一", subtitle: "字幕", narration: "旁白" }],
});

test("完整性：recipes 脚本解析校验 scene id", () => {
  assert.ok(parseExplainerScript(script("scene-1")).ok);
  for (const bad of ["场景一", "-leading", "has space", "a/b"]) {
    const result = parseExplainerScript(script(bad));
    assert.equal(result.ok, false, `scene id ${JSON.stringify(bad)} 应拒绝`);
    if (!result.ok) assert.match(result.error.message, /scenes\[0\]\.id 不合法/);
    assert.equal(parseGeneratedScript(script(bad)).ok, false);
  }
});
