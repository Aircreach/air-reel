// music-clock 验收（ADR-019）：拍→tick 精确换算、帧对齐、解析拒绝、
// 项目意见投影、音乐轨进引用集。
import assert from "node:assert/strict";
import { test } from "node:test";
import { frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed } from "@aircreach/air-reel-core";
import { foldLog, type Command } from "./command.js";
import type { ProjectMeta } from "./project.js";
import { collectReferencedAssets } from "./generation.js";
import {
  musicShotDurationTicks,
  parseMasterClock,
  projectMusicClock,
  projectMusicTrack,
  ticksPerBeat,
} from "./music-clock.js";
import { projectScenes } from "./projection.js";

test("节拍换算：100BPM×10拍=6s=720000tick，非整数拍/非帧对齐拒绝", () => {
  const perBeat = ticksPerBeat(100);
  assert.ok(perBeat.ok);
  assert.equal(perBeat.value, 72000);
  const rate = frameRate(30, 1);
  assert.ok(rate.ok);
  const duration = musicShotDurationTicks(
    { kind: "music", bpm: 100, beatsPerShot: 10 }, rate.value,
  );
  assert.ok(duration.ok);
  assert.equal(duration.value, 720000);
  // 97 BPM 一拍非整数 tick。
  assert.equal(ticksPerBeat(97).ok, false);
  // 96BPM×1拍=75000tick，30fps 帧长4000，75000/4000 非整帧。
  assert.equal(
    musicShotDurationTicks({ kind: "music", bpm: 96, beatsPerShot: 1 }, rate.value).ok,
    false,
  );
  assert.equal(parseMasterClock(undefined).ok, true);
  assert.equal(parseMasterClock({ kind: "music", bpm: 100, beatsPerShot: 0 }).ok, false);
  assert.equal(parseMasterClock({ kind: "beat" }).ok, false);
});

test("音乐意见投影 + 轨进引用集（权利门判定集含 music）", () => {
  const id = parseProjectId("dance");
  const seed = parseSeed("s");
  const rate = frameRate(30, 1);
  assert.ok(id.ok && seed.ok && rate.ok);
  const meta: ProjectMeta = {
    id: id.value, title: "舞", seed: seed.value,
    canvas: { width: 720, height: 1280, frameRate: rate.value },
  };
  const trackHash = hashBytes(new TextEncoder().encode("music-bytes"));
  const layerId = parseLayerId("music-1");
  assert.ok(layerId.ok);
  const command: Command = {
    id: "cmd-1" as Command["id"], expectedRevision: 0, author: "air",
    reason: "test", scope: "music", reversibility: "reversible",
    body: {
      kind: "add-layer",
      layer: {
        id: layerId.value, strength: 26, scope: "music", author: "air",
        locksScope: false,
        opinions: {
          scenes: [{
            id: "shot1", title: "一", subtitle: "", narration: "",
            durationTicks: 720000,
          }],
          musicClock: { kind: "music", bpm: 100, beatsPerShot: 10 },
          musicTrack: {
            assetHash: trackHash, bpm: 100, offsetTicks: 0, gainPermille: 900,
          },
        },
      },
    },
  };
  const state = foldLog(meta, [command]);
  assert.ok(state.ok);
  const clock = projectMusicClock(state.value);
  assert.ok(clock.ok && clock.value?.bpm === 100);
  const track = projectMusicTrack(state.value);
  assert.ok(track.ok && track.value?.assetHash === trackHash);
  const scenes = projectScenes(state.value);
  assert.ok(scenes.ok);
  const refs = collectReferencedAssets(state.value, scenes.value);
  assert.ok(refs.ok);
  assert.deepEqual(refs.value.map((r) => r.role), ["music"]);
});
