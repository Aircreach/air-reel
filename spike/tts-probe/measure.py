#!/usr/bin/env python3
"""实测: 每句时长 (ffprobe/解码采样/WordBoundary 三口径) -> tick 量化 -> 镜头时长表
-> 闭环验证 (逐镜头补静音到量化时长后拼接, 总采样数须等于量化总和; 字幕句与镜头 1:1)。
tick=120000/s, 30fps 网格 => 每帧 4000 tick, 镜头时长向上取整到帧。"""
import json, math, pathlib, subprocess

HERE = pathlib.Path(__file__).parent
AUDIO = HERE / "audio"
TICK_PER_S, FPS = 120_000, 30
TICK_PER_FRAME = TICK_PER_S // FPS  # 4000

def probe(path: pathlib.Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "quiet", "-print_format", "json",
                          "-show_format", "-show_streams", str(path)],
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)

def decoded_samples(path: pathlib.Path) -> tuple[int, int]:
    """解码为 s16le 单声道原始采样计数 = 时间线放置的地面真相。"""
    p = probe(path)["streams"][0]
    sr = int(p["sample_rate"])
    raw = subprocess.run(["ffmpeg", "-v", "quiet", "-i", str(path),
                          "-f", "s16le", "-ac", "1", "-ar", str(sr), "-"],
                         capture_output=True, check=True).stdout
    return len(raw) // 2, sr

def srt_ts(s: float) -> str:
    ms = round(s * 1000)
    return f"{ms//3600000:02d}:{ms//60000%60:02d}:{ms//1000%60:02d},{ms%1000:03d}"

prov = json.loads((AUDIO / "provenance.json").read_text())
rows, cursor_tick, srt = [], 0, []
for shot in prov["shots"]:
    path = AUDIO / shot["file"]
    info = probe(path)
    stream, fmt = info["streams"][0], info["format"]
    samples, sr = decoded_samples(path)
    dur_decoded = samples / sr
    bounds = shot["boundaries"]
    first_off = bounds[0]["offset_100ns"] / 1e7
    last_end = (bounds[-1]["offset_100ns"] + bounds[-1]["duration_100ns"]) / 1e7
    frames = math.ceil(dur_decoded * FPS)
    shot_tick = frames * TICK_PER_FRAME
    shot_s = shot_tick / TICK_PER_S
    rows.append({
        "shot": shot["shot"], "text": shot["text"], "file": shot["file"],
        "codec": stream["codec_name"], "sample_rate": sr,
        "channels": stream["channels"], "bit_rate": int(stream["bit_rate"]),
        "ffprobe_format_duration_s": float(fmt["duration"]),
        "decoded_samples": samples, "decoded_duration_s": dur_decoded,
        "boundary_count": len(bounds), "boundary_first_offset_s": first_off,
        "boundary_last_end_s": last_end,
        "trailing_after_last_word_s": dur_decoded - last_end,
        "frames_30fps": frames, "shot_tick": shot_tick, "shot_duration_s": shot_s,
        "quant_error_ms": (shot_s - dur_decoded) * 1000,
        "start_tick": cursor_tick, "start_s": cursor_tick / TICK_PER_S,
        "end_s": (cursor_tick + shot_tick) / TICK_PER_S,
        "wall_s": shot["wall_s"], "sha256": shot["sha256"],
    })
    srt.append(f"{shot['shot']}\n{srt_ts(cursor_tick/TICK_PER_S)} --> "
               f"{srt_ts((cursor_tick+shot_tick)/TICK_PER_S)}\n{shot['text']}\n")
    cursor_tick += shot_tick

# 闭环: 每镜头音频补静音到量化时长 (24000Hz 下每帧恰 800 采样), 拼接后验总采样
padded = []
for r in rows:
    out = AUDIO / f"shot-{r['shot']:02d}.padded.wav"
    target = r["frames_30fps"] * 800  # 24000/30
    subprocess.run(["ffmpeg", "-v", "quiet", "-y", "-i", str(AUDIO / r["file"]),
                    "-af", f"apad,atrim=end_sample={target}",
                    "-ar", "24000", "-ac", "1", str(out)], check=True)
    padded.append(out)
concat_list = AUDIO / "concat.txt"
concat_list.write_text("".join(f"file '{p.name}'\n" for p in padded))
timeline = AUDIO / "narration-timeline.wav"
subprocess.run(["ffmpeg", "-v", "quiet", "-y", "-f", "concat", "-safe", "0",
                "-i", str(concat_list), "-c", "copy", str(timeline)], check=True)
tl_samples, tl_sr = decoded_samples(timeline)
expected_samples = sum(r["frames_30fps"] * 800 for r in rows)
(AUDIO / "subtitles.srt").write_text("\n".join(srt))

summary = {
    "tick_per_s": TICK_PER_S, "fps": FPS, "tick_per_frame": TICK_PER_FRAME,
    "shots": rows,
    "total_audio_s": sum(r["decoded_duration_s"] for r in rows),
    "total_shot_s": cursor_tick / TICK_PER_S, "total_tick": cursor_tick,
    "total_frames": sum(r["frames_30fps"] for r in rows),
    "max_quant_error_ms": max(r["quant_error_ms"] for r in rows),
    "mean_quant_error_ms": sum(r["quant_error_ms"] for r in rows) / len(rows),
    "closed_loop": {"timeline_file": timeline.name, "timeline_samples": tl_samples,
                    "expected_samples": expected_samples,
                    "exact": tl_samples == expected_samples,
                    "timeline_duration_s": tl_samples / tl_sr,
                    "subtitle_cues": len(srt), "shots": len(rows),
                    "subtitle_shot_1to1": len(srt) == len(rows)},
}
(HERE / "measure.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2))
for r in rows:
    print(f"shot{r['shot']} dec={r['decoded_duration_s']:.4f}s ({r['decoded_samples']}@{r['sample_rate']}) "
          f"ffprobe={r['ffprobe_format_duration_s']:.4f} bound_n={r['boundary_count']} "
          f"first={r['boundary_first_offset_s']:.3f} last_end={r['boundary_last_end_s']:.3f} "
          f"trail={r['trailing_after_last_word_s']*1000:.0f}ms frames={r['frames_30fps']} "
          f"shot={r['shot_duration_s']:.4f}s err={r['quant_error_ms']:.2f}ms "
          f"[{r['start_s']:.3f},{r['end_s']:.3f})")
print(f"total audio={summary['total_audio_s']:.4f}s shot={summary['total_shot_s']:.4f}s "
      f"tick={cursor_tick} frames={summary['total_frames']} "
      f"max_err={summary['max_quant_error_ms']:.2f}ms mean_err={summary['mean_quant_error_ms']:.2f}ms")
print("closed_loop:", summary["closed_loop"])
print("codec/sr/ch/br:", rows[0]["codec"], rows[0]["sample_rate"], rows[0]["channels"], rows[0]["bit_rate"])
