import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeAll, type QaMeasurements } from "./index.js";

const base: QaMeasurements = {
  durationTicks: 1200000, expectedDurationTicks: 1200000,
  frameRate: { num: 30, den: 1 },
  width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720,
  integratedLufsX100: -1400, truePeakDbX100: -150,
  loudnessTarget: { integratedLufsX100: -1400, truePeakMaxDbX100: -100 }, silent: false,
  subtitleCueCount: 2, subtitledSceneCount: 2, emptySubtitleSceneIds: [],
  sceneCount: 2, referencedWithProvenance: 1, referencedCount: 1,
};
const verdict = (m: QaMeasurements, id: string) =>
  judgeAll(m).find((v) => v.checkId === id);

test("QA 字幕：非空 cue 覆盖有字幕场景，空字幕场景标注不强求", () => {
  const okVerdict = verdict(
    { ...base, subtitleCueCount: 1, subtitledSceneCount: 1, emptySubtitleSceneIds: ["s2"] },
    "subtitle-coverage",
  );
  assert.equal(okVerdict?.pass, true);
  assert.match(okVerdict?.detail ?? "", /s2/);
  const missing = verdict(
    { ...base, subtitleCueCount: 1, subtitledSceneCount: 2 },
    "subtitle-coverage",
  );
  assert.equal(missing?.pass, false);
});

test("QA 出处：查引用集；空引用集通过并标注纯代码镜头", () => {
  const empty = verdict(
    { ...base, referencedWithProvenance: 0, referencedCount: 0 }, "provenance");
  assert.equal(empty?.pass, true);
  assert.match(empty?.detail ?? "", /引用素材集为空/);
  const partial = verdict(
    { ...base, referencedWithProvenance: 1, referencedCount: 2 }, "provenance");
  assert.equal(partial?.pass, false);
  assert.match(partial?.measured ?? "", /1\/2/);
});

test("QA 时长容差按帧率：一帧 tick 数随帧率变化", () => {
  // 30fps 一帧 4000 ticks：差 4000 过、4001 不过
  assert.equal(verdict({ ...base, durationTicks: 1204000 }, "duration")?.pass, true);
  assert.equal(verdict({ ...base, durationTicks: 1204001 }, "duration")?.pass, false);
  // 60fps 一帧 2000 ticks：差 3000 在 30fps 下过、60fps 下不过
  assert.equal(
    verdict({ ...base, durationTicks: 1203000, frameRate: { num: 60, den: 1 } }, "duration")?.pass,
    false,
  );
  assert.equal(
    verdict({ ...base, durationTicks: 1202000, frameRate: { num: 60, den: 1 } }, "duration")?.pass,
    true,
  );
});
