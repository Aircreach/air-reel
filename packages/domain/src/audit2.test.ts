import assert from "node:assert/strict";
import { test } from "node:test";
import {
  frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed, type JsonValue,
} from "@aircreach/air-reel-core";
import {
  assetSchema, collectReferencedAssets, foldLog, lastRenderSceneEstimate,
  projectScenes, projectSubtitles, validateAsset, validateCanvasDimensions,
  type Asset, type Command, type LedgerEntry, type ProjectMeta,
} from "./index.js";

const meta = (): ProjectMeta => {
  const id = parseProjectId("demo");
  const seed = parseSeed("seed-1");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  return {
    id: id.value, title: "Demo", seed: seed.value,
    canvas: { width: 1280, height: 720, frameRate: rate.value },
  };
};
const layerCmd = (rev: number, opinions: Record<string, JsonValue>): Command => {
  const layerId = parseLayerId(`layer-${rev}`);
  assert.ok(layerId.ok);
  return {
    id: `cmd-${rev}` as Command["id"], expectedRevision: rev, author: "air",
    reason: "test", scope: "structure", reversibility: "reversible",
    body: {
      kind: "add-layer",
      layer: {
        id: layerId.value, strength: 10 + rev, scope: "structure", author: "air",
        locksScope: false, opinions,
      },
    },
  };
};
const hash = (text: string) => hashBytes(new TextEncoder().encode(text));

test("素材权利结构化：rights 必填枚举、source/license 非空白、byteLength 正数、cost 非负", () => {
  const asset: Asset = {
    hash: hash("img"), mediaType: "image/png", byteLength: 3,
    provenance: {
      source: "local", license: "自有", rights: "unknown",
      cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
    },
  };
  assert.ok(validateAsset(asset).ok);
  assert.ok(assetSchema.parse(JSON.parse(JSON.stringify(asset)) as unknown).ok);
  // rights 缺失/非法枚举：schema 与 validateAsset 双拒绝
  const noRights = JSON.parse(JSON.stringify(asset)) as { provenance: Record<string, unknown> };
  delete noRights.provenance["rights"];
  assert.equal(assetSchema.parse(noRights).ok, false);
  assert.equal(
    validateAsset({ ...asset, provenance: { ...asset.provenance, rights: "free" as never } }).ok,
    false,
  );
  assert.equal(
    validateAsset({ ...asset, provenance: { ...asset.provenance, source: "  " } }).ok, false);
  assert.equal(
    validateAsset({ ...asset, provenance: { ...asset.provenance, license: "" } }).ok, false);
  assert.equal(validateAsset({ ...asset, byteLength: 0 }).ok, false);
  assert.equal(validateAsset({ ...asset, byteLength: -1 }).ok, false);
  assert.equal(
    validateAsset({
      ...asset,
      provenance: { ...asset.provenance, cost: { currencyMinor: -1, quotaUnits: 0, wallClockMs: 0 } },
    }).ok,
    false,
  );
});

test("画布校验：正偶数整数 + 8K 上限", () => {
  assert.ok(validateCanvasDimensions(1280, 720).ok);
  assert.ok(validateCanvasDimensions(7680, 4320).ok);
  assert.equal(validateCanvasDimensions(641, 720).ok, false);
  assert.equal(validateCanvasDimensions(1280, 719).ok, false);
  assert.equal(validateCanvasDimensions(0, 720).ok, false);
  assert.equal(validateCanvasDimensions(-1280, 720).ok, false);
  assert.equal(validateCanvasDimensions(7682, 4320).ok, false);
  assert.equal(validateCanvasDimensions(7680, 4322).ok, false);
  assert.equal(validateCanvasDimensions(1280.5, 720).ok, false);
});

test("字幕投影：空字幕场景不生成 cue", () => {
  const state = foldLog(meta(), [layerCmd(0, {
    scenes: [
      { id: "s1", title: "一", subtitle: "字幕一", narration: "旁白", durationTicks: 600000 },
      { id: "s2", title: "二", subtitle: "  ", narration: "旁白", durationTicks: 600000 },
      { id: "s3", title: "三", subtitle: "", narration: "旁白", durationTicks: 600000 },
    ],
  })]);
  assert.ok(state.ok);
  const cues = projectSubtitles(state.value);
  assert.ok(cues.ok);
  assert.deepEqual(cues.value.map((c) => c.sceneId), ["s1"]);
});

test("引用素材集：visual/narration/keyframe/角色参考全收集，未引用角色不进集", () => {
  const visual = hash("visual");
  const narration = hash("narration");
  const keyframe = hash("keyframe");
  const lastKeyframe = hash("last-keyframe");
  const ref = hash("ref");
  const unusedRef = hash("unused");
  const state = foldLog(meta(), [layerCmd(0, {
    characters: [
      { id: "hero", name: "主角", referenceSet: [ref].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })), promptTemplate: "{prompt}", negativePrompt: "" },
      { id: "ghost", name: "路人", referenceSet: [unusedRef].map((hash, i) => ({ hash, role: "character" as const, primary: i === 0 })), promptTemplate: "{prompt}", negativePrompt: "" },
    ],
    scenes: [{
      id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000,
      visualAsset: visual, visualKind: "image", narrationAsset: narration,
      keyframeAsset: keyframe, lastKeyframeAsset: lastKeyframe,
      generation: { prompt: "p", kind: "image", characterIds: ["hero"], keyframe: true },
    }],
  })]);
  assert.ok(state.ok);
  const scenes = projectScenes(state.value);
  assert.ok(scenes.ok);
  const refs = collectReferencedAssets(state.value, scenes.value);
  assert.ok(refs.ok);
  assert.deepEqual(
    refs.value.map((r) => `${r.role}:${r.hash}`).sort(),
    [
      `character-reference:${ref}`, `keyframe:${keyframe}`,
      `last-keyframe:${lastKeyframe}`,
      `narration:${narration}`, `visual:${visual}`,
    ].sort(),
  );
  // 引用不存在的角色显式报错
  const bad = foldLog(meta(), [layerCmd(0, {
    scenes: [{
      id: "s1", title: "一", subtitle: "字幕", narration: "旁白", durationTicks: 600000,
      generation: { prompt: "p", kind: "image", characterIds: ["nope"], keyframe: false },
    }],
  })]);
  assert.ok(bad.ok);
  const badScenes = projectScenes(bad.value);
  assert.ok(badScenes.ok);
  assert.equal(collectReferencedAssets(bad.value, badScenes.value).ok, false);
});

test("最近一次渲染预估集：只取最后一批 render-scene，不累加历史", () => {
  const entry = (
    actionKind: string, wall: number, outcome: LedgerEntry["outcome"] = "succeeded",
  ): LedgerEntry => ({
    id: `${actionKind}-${wall}-${outcome}`, actionKind, providerId: "p",
    estimate: { currencyMinor: 0, quotaUnits: 0, wallClockMs: wall },
    actual: { currencyMinor: 0, quotaUnits: 0, wallClockMs: wall },
    estimateSource: "provider-estimate", outcome, recordedAtMs: 1,
  });
  const ledger = [
    entry("render-scene", 1000), entry("render-scene", 1000),
    entry("concat", 7000), entry("qa", 1000),
    entry("render-scene", 3000), entry("concat", 7000), entry("qa", 1000),
    entry("render-scene", 0, "cached"), entry("qa", 0, "cached"),
  ];
  assert.equal(lastRenderSceneEstimate(ledger).wallClockMs, 3000);
  // 中途失败未到 qa：取尾批
  assert.equal(
    lastRenderSceneEstimate([...ledger, entry("render-scene", 500, "failed")]).wallClockMs,
    500,
  );
  assert.equal(lastRenderSceneEstimate([]).wallClockMs, 0);
});
