// layout：画布 + 字幕安全区意见 → 代码镜头布局数值（docs/02）。
// 被全部代码镜头解释器（HyperFrames/Remotion）与视觉镜头字幕共用一份，
// 双通道同题渲染才可比；禁止某个解释器自带第二份布局常量。
import type { Canvas, SubtitleSafeArea } from "@aircreach/air-reel-domain";

export interface SceneLayout {
  readonly titleFontPx: number;
  readonly titlePaddingPx: number;
  readonly barWidthPx: number;
  readonly gapPx: number;
  readonly subtitleFontPx: number;
  readonly subtitleBottomPx: number;
  readonly subtitleSidePx: number;
}

/**
 * 布局派生：标题按短边缩放（竖屏不爆宽），字幕按安全区意见缩放。
 * 1280x720 + 默认安全区复现一期排版（标题 76 / 字幕 34 / 底距 52）。
 */
export function layoutFor(canvas: Canvas, subtitle: SubtitleSafeArea): SceneLayout {
  const shortSide = Math.min(canvas.width, canvas.height);
  return {
    titleFontPx: Math.max(20, Math.round((shortSide * 106) / 1000)),
    titlePaddingPx: Math.round((canvas.width * 62) / 1000),
    barWidthPx: Math.round((canvas.width * 375) / 1000),
    gapPx: Math.max(12, Math.round((shortSide * 39) / 1000)),
    subtitleFontPx: Math.max(14, Math.round((canvas.height * subtitle.fontPermille) / 1000)),
    subtitleBottomPx: Math.round((canvas.height * subtitle.bottomPermille) / 1000),
    subtitleSidePx: Math.round((canvas.width * subtitle.sidePermille) / 1000),
  };
}
