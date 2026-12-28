import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManifest } from "./demo.js";

test("manifest 校验：合法通过、缺出处/坏权利要求拒绝", () => {
  const good = parseManifest({
    projectId: "demo",
    title: "Demo",
    seed: "seed-1",
    rightsRequirement: "any",
    scenes: [
      { id: "s1", title: "一", subtitle: "字幕", narration: "旁白" },
      {
        id: "s2", title: "二", subtitle: "字幕", narration: "旁白",
        visual: {
          file: "assets/a.png", kind: "image",
          source: "程序生成占位图", license: "自有",
        },
      },
    ],
  });
  assert.ok(good.ok);
  assert.equal(good.value.scenes[1]?.visual?.kind, "image");
  const noProvenance = parseManifest({
    projectId: "demo", title: "Demo", seed: "s",
    scenes: [{
      id: "s1", title: "一", subtitle: "字幕", narration: "旁白",
      visual: { file: "a.png", kind: "image" },
    }],
  });
  assert.equal(noProvenance.ok, false);
  const badRights = parseManifest({
    projectId: "demo", title: "Demo", seed: "s", rightsRequirement: "whatever",
    scenes: [{ id: "s1", title: "一", subtitle: "字幕", narration: "旁白" }],
  });
  assert.equal(badRights.ok, false);
  assert.equal(parseManifest({ scenes: [] }).ok, false);
  assert.equal(parseManifest("nope").ok, false);
});
