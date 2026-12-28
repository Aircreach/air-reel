#!/usr/bin/env bash
# 程序生成占位素材（无第三方版权）：渐变图 + 渐变视频，供 visualAsset 混排验收。
# 出处在 manifest.json 的 visual.source/license 中如实声明为程序生成占位。
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p assets
ffmpeg -hide_banner -y \
  -f lavfi -i "gradients=s=1280x720:c0=0x0b1020:c1=0x1d4ed8:c2=0x0ea5e9:c3=0x111827:x0=0:y0=0:x1=1280:y1=720" \
  -frames:v 1 assets/placeholder.png
ffmpeg -hide_banner -y \
  -f lavfi -i "gradients=s=1280x720:r=30:d=8:c0=0x111827:c1=0x7c3aed:c2=0x0ea5e9:c3=0x0b1020:speed=0.02" \
  -c:v libx264 -pix_fmt yuv420p -crf 23 -an assets/placeholder.mp4
ls -la assets/
