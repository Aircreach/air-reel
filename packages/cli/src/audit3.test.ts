import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  loudnormNormalize,
  measureLoudness,
  parseFfmpegVersion,
  parseLoudnormMeasurement,
  probe,
  runFfmpeg,
  runSubprocess,
} from "@aircreach/air-reel-providers-ffmpeg";

test("子进程：已 abort 立即拒绝且不启动进程", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-proc-"));
  try {
    const marker = join(root, "started");
    const controller = new AbortController();
    controller.abort();
    const result = await runSubprocess(
      "/bin/sh",
      ["-c", `touch ${marker}`],
      { signal: controller.signal },
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.kind, "capability");
    await assert.rejects(access(marker));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("子进程：超时杀进程组（含孙进程），不残留", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-proc-"));
  try {
    const pidFile = join(root, "grandchild.pid");
    const started = Date.now();
    const result = await runSubprocess(
      "/bin/sh",
      ["-c", `sleep 30 & echo $! > ${pidFile}; wait`],
      { timeoutMs: 300, killGraceMs: 200 },
    );
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, /超时/);
    assert.ok(Date.now() - started < 10000, "超时应迅速返回而非等满 sleep");
    const grandchildPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    // 孙进程应随进程组被杀（轮询至多 3 秒）。
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "孙进程残留");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("子进程：abort 中途终止并报 capability", async () => {
  const controller = new AbortController();
  const promise = runSubprocess("/bin/sh", ["-c", "sleep 30"], {
    signal: controller.signal,
    timeoutMs: 60000,
    killGraceMs: 200,
  });
  setTimeout(() => controller.abort(), 150);
  const result = await promise;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind, "capability");
});

test("loudnorm 解析：input_i=-inf 为静音测量，正常值照常解析", () => {
  const silent = parseLoudnormMeasurement(
    'noise {"input_i":"-inf","input_tp":"-inf","input_lra":"0.00","input_thresh":"-inf","target_offset":"inf"}',
  );
  assert.ok(silent.ok);
  assert.equal(silent.value.silent, true);
  const normal = parseLoudnormMeasurement(
    '{"input_i":"-23.50","input_tp":"-3.20","input_lra":"7.10","input_thresh":"-34.00","target_offset":"9.50"}',
  );
  assert.ok(normal.ok);
  assert.equal(normal.value.silent, false);
  assert.equal(normal.value.integratedLufsX100, -2350);
  assert.equal(parseLoudnormMeasurement("no json here").ok, false);
});

test("ffmpeg 版本指纹解析", () => {
  assert.equal(
    parseFfmpegVersion("ffmpeg version 6.1.1 Copyright (c) the FFmpeg developers"),
    "ffmpeg-6.1.1",
  );
  assert.equal(parseFfmpegVersion("ffprobe version 6.1.1"), null);
});

test("静音成片：测量 silent、跳过归一化直出、产物可探针", async () => {
  const root = await mkdtemp(join(tmpdir(), "air-reel-silent-"));
  try {
    const silentMp4 = join(root, "silent.mp4");
    const made = await runFfmpeg([
      "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=1",
      "-f", "lavfi", "-t", "1", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", silentMp4,
    ]);
    assert.ok(made.ok, made.ok ? "" : made.error.message);
    const target = { integratedLufsX100: -1400, truePeakMaxDbX100: -100 };
    const measured = await measureLoudness(silentMp4, target);
    assert.ok(measured.ok, measured.ok ? "" : measured.error.message);
    assert.equal(measured.value.silent, true);
    const out = join(root, "out.mp4");
    const normalized = await loudnormNormalize(silentMp4, out, target, measured.value);
    assert.ok(normalized.ok, normalized.ok ? "" : normalized.error.message);
    const probed = await probe(out);
    assert.ok(probed.ok);
    assert.equal(probed.value.width, 320);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("同项目并行渲染隔离 + 静音成片 QA 通过（无配音视觉镜头）", async () => {
  const { spawnSync } = await import("node:child_process");
  const { readdir } = await import("node:fs/promises");
  const { frameRate, hashBytes, parseLayerId, parseProjectId, parseSeed } =
    await import("@aircreach/air-reel-core");
  const { CommandBus, FileStore } = await import("@aircreach/air-reel-platform");
  const { renderProject } = await import("./render.js");
  const root = await mkdtemp(join(tmpdir(), "air-reel-parallel-"));
  try {
    const imgPath = join(root, "frame.png");
    const made = spawnSync("ffmpeg", [
      "-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=green:s=640x360",
      "-frames:v", "1", imgPath,
    ], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const imgBytes = await readFile(imgPath);
    const store = new FileStore(root);
    const bus = new CommandBus(store);
    const id = parseProjectId("p-parallel");
    const seed = parseSeed("seed-1");
    const rate = frameRate(30, 1);
    const layerId = parseLayerId("structure");
    assert.ok(id.ok && seed.ok && rate.ok && layerId.ok);
    assert.ok((await bus.createProject({
      id: id.value, title: "Demo", seed: seed.value,
      canvas: { width: 640, height: 360, frameRate: rate.value },
    })).ok);
    assert.ok((await bus.dispatch(id.value, {
      id: "cmd-0" as never, expectedRevision: 0, author: "air", reason: "结构",
      scope: "structure", reversibility: "reversible",
      body: {
        kind: "add-layer",
        layer: {
          id: layerId.value, strength: 10, scope: "structure", author: "air",
          locksScope: false,
          opinions: {
            scenes: [{
              id: "s1", title: "一", subtitle: "字幕", narration: "",
              durationTicks: 240000,
              visualAsset: hashBytes(imgBytes), visualKind: "image",
            }],
          },
        },
      },
    })).ok);
    assert.ok((await store.putBlob(imgBytes)).ok);
    assert.ok((await bus.registerAsset(id.value, {
      hash: hashBytes(imgBytes), mediaType: "image/png", byteLength: imgBytes.length,
      provenance: {
        source: "test", license: "test", rights: "unknown",
        cost: { currencyMinor: 0, quotaUnits: 0, wallClockMs: 0 },
      },
    })).ok);
    const [a, b] = await Promise.all([
      renderProject(store, bus, id.value, join(root, "a.mp4")),
      renderProject(store, bus, id.value, join(root, "b.mp4")),
    ]);
    assert.ok(a.ok, a.ok ? "" : a.error.message);
    assert.ok(b.ok, b.ok ? "" : b.error.message);
    // 静音响度项按静音通过并标注，整片 QA 通过。
    assert.equal(a.value.qaPass, true);
    const loudness = a.value.verdicts.find((v) => v.checkId === "loudness-lufs");
    assert.equal(loudness?.pass, true);
    assert.match(loudness?.detail ?? "", /静音/);
    // workDir 按 job 隔离：两个独立目录。
    const workDirs = await readdir(join(root, "work", "p-parallel", "base"));
    assert.equal(workDirs.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
