import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cheapestPolicy,
  negotiate,
  validateProviderContract,
} from "@aircreach/air-reel-engine";
import { ffmpegProvider, probe, runFfmpeg } from "./index.js";

test("契约：visual-scene 通道、copyleft 如实声明、validate 通过、execute 异 kind 拒绝", async () => {
  assert.equal(ffmpegProvider.id, "ffmpeg");
  assert.match(ffmpegProvider.version, /^ffmpeg-\d/);
  assert.deepEqual(ffmpegProvider.caps.mediaKinds, ["visual-scene"]);
  assert.equal(ffmpegProvider.caps.license.class, "copyleft");
  assert.match(ffmpegProvider.caps.license.note, /GPL/);
  // 产出权利归素材（硬门查素材 rights），与工具许可分维声明。
  assert.equal(ffmpegProvider.caps.rights, "commercial-confirmed");
  assert.deepEqual(ffmpegProvider.capabilities, ["process", "fs-read", "fs-write"]);
  assert.equal(ffmpegProvider.determinism, "deterministic");
  assert.equal(ffmpegProvider.fulfillment, "automatic-api");
  assert.ok(validateProviderContract(ffmpegProvider).ok);
  assert.equal(typeof ffmpegProvider.execute, "function");
  const wrong = await ffmpegProvider.execute({ kind: "narration", text: "x" });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.error.message, /只支持 visual-scene/);
  const health = await ffmpegProvider.healthCheck();
  assert.equal(health.kind, "healthy");
});

test("协商：permissive-only 硬过滤 copyleft 视觉通道，any 放行", () => {
  const base = {
    mediaKind: "visual-scene" as const,
    width: 1280,
    height: 720,
    rightsRequirement: "any" as const,
  };
  const any = negotiate({ ...base, licenseRequirement: "any" }, [ffmpegProvider], cheapestPolicy);
  assert.deepEqual(any.feasible.map((p) => p.id), ["ffmpeg"]);
  const permissiveOnly = negotiate(
    { ...base, licenseRequirement: "permissive-only" },
    [ffmpegProvider],
    cheapestPolicy,
  );
  assert.equal(permissiveOnly.feasible.length, 0);
  assert.match(permissiveOnly.rejected[0]?.reason ?? "", /copyleft/);
});

test("execute 真执行：图片素材视觉镜头产出可探针 MP4", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-ffmpeg-provider-"));
  try {
    const imgPath = join(root, "frame.png");
    const made = await runFfmpeg([
      "-f", "lavfi", "-i", "color=c=blue:s=640x360",
      "-frames:v", "1", imgPath,
    ]);
    assert.ok(made.ok, made.ok ? "" : made.error.message);
    const outcome = await ffmpegProvider.execute({
      kind: "visual-scene",
      input: {
        assetPath: imgPath,
        visualKind: "image",
        subtitle: "视觉镜头字幕",
        durationTicks: 120000,
        width: 320,
        height: 240,
        fpsNum: 30,
        fpsDen: 1,
        workDir: root,
        sceneId: "s1",
        subtitleFontPx: 20,
        subtitleBottomPx: 24,
      },
    });
    assert.ok(outcome.ok, outcome.ok ? "" : outcome.error.message);
    assert.equal(outcome.value.kind, "visual-scene");
    if (outcome.value.kind !== "visual-scene") return;
    assert.equal(outcome.value.mediaType, "video/mp4");
    assert.ok(outcome.value.bytes.length > 0);
    const outPath = join(root, "out.mp4");
    await writeFile(outPath, outcome.value.bytes);
    const probed = await probe(outPath);
    assert.ok(probed.ok, probed.ok ? "" : probed.error.message);
    assert.equal(probed.value.width, 320);
    assert.equal(probed.value.height, 240);
    assert.ok(Math.abs(probed.value.durationSeconds - 1) < 0.2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("execute 选段裁切：trimStart+焦点+空字幕产出竖屏 MP4", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-ffmpeg-clip-"));
  try {
    const srcPath = join(root, "source.mp4");
    const made = await runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", srcPath,
    ]);
    assert.ok(made.ok, made.ok ? "" : made.error.message);
    const outcome = await ffmpegProvider.execute({
      kind: "visual-scene",
      input: {
        assetPath: srcPath,
        visualKind: "video",
        subtitle: "",
        durationTicks: 240000,
        width: 360,
        height: 640,
        fpsNum: 30,
        fpsDen: 1,
        workDir: root,
        sceneId: "clip1",
        subtitleFontPx: 20,
        subtitleBottomPx: 24,
        trimStartTicks: 120000,
        focusXPermille: 200,
        focusYPermille: 500,
      },
    });
    assert.ok(outcome.ok, outcome.ok ? "" : outcome.error.message);
    if (outcome.value.kind !== "visual-scene") return;
    const outPath = join(root, "clip-out.mp4");
    await writeFile(outPath, outcome.value.bytes);
    const probed = await probe(outPath);
    assert.ok(probed.ok, probed.ok ? "" : probed.error.message);
    assert.equal(probed.value.width, 360);
    assert.equal(probed.value.height, 640);
    assert.ok(Math.abs(probed.value.durationSeconds - 2) < 0.2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
