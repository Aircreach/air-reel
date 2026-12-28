// Remotion composition：与 HyperFrames 场景同一 composition 语义
// （标题入场 0.15s 起 0.8s、进度条 0.9s 起线性、字幕安全区定位），
// 布局数值由 engine/layout 派生后经 props 注入，解释器不自带常量。
// props 形状与 engine CodeSceneInput 对齐（浏览器包不 import 引擎，
// 形状契约由 providers-remotion 契约测试锁定键集）。
import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";

export interface CodeSceneProps {
  readonly sceneId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly durationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly fpsNum: number;
  readonly fpsDen: number;
  readonly layout: {
    readonly titleFontPx: number;
    readonly titlePaddingPx: number;
    readonly barWidthPx: number;
    readonly gapPx: number;
    readonly subtitleFontPx: number;
    readonly subtitleBottomPx: number;
    readonly subtitleSidePx: number;
  };
}

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;
// power3.out 的等价缓动（与 GSAP 场景同曲线，双通道可比）。
const power3Out = (x: number): number => 1 - Math.pow(1 - x, 3);

export const CodeScene: React.FC<CodeSceneProps> = (props) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;
  const durationSeconds = props.durationTicks / 120000;
  const titleProgress = power3Out(
    interpolate(t, [0.15, 0.95], [0, 1], clamp),
  );
  const barWidth = interpolate(
    t,
    [0.9, 0.9 + Math.max(0.5, durationSeconds - 1.2)],
    [0, props.layout.barWidthPx],
    clamp,
  );
  return (
    <AbsoluteFill
      style={{
        backgroundColor: "#0b1020",
        fontFamily: "sans-serif",
        color: "#fff",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: props.layout.gapPx,
        }}
      >
        <div
          style={{
            fontSize: props.layout.titleFontPx,
            fontWeight: 700,
            letterSpacing: "-0.02em",
            textAlign: "center",
            padding: `0 ${props.layout.titlePaddingPx}px`,
            lineHeight: 1.25,
            opacity: titleProgress,
            transform: `translateY(${50 * (1 - titleProgress)}px)`,
          }}
        >
          {props.title}
        </div>
        <div
          style={{
            width: barWidth,
            height: 8,
            backgroundColor: "#6ee7ff",
            borderRadius: 4,
          }}
        />
      </div>
      <div
        style={{
          position: "absolute",
          left: props.layout.subtitleSidePx,
          right: props.layout.subtitleSidePx,
          bottom: props.layout.subtitleBottomPx,
          textAlign: "center",
          fontSize: props.layout.subtitleFontPx,
          lineHeight: 1.35,
        }}
      >
        <span
          style={{
            backgroundColor: "rgba(0,0,0,.65)",
            padding: "10px 28px",
            borderRadius: 10,
          }}
        >
          {props.subtitle}
        </span>
      </div>
    </AbsoluteFill>
  );
};
