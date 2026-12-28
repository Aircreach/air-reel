// Remotion 入口：composition 规格（尺寸/帧率/时长）由 props 经
// calculateMetadata 派生——同一 composition 采样任意规格（多规格派生）。
import React from "react";
import { Composition, registerRoot } from "remotion";
import { CodeScene, type CodeSceneProps } from "./CodeScene";

const defaultProps: CodeSceneProps = {
  sceneId: "scene",
  title: "AirReel",
  subtitle: "",
  durationTicks: 360000,
  width: 1280,
  height: 720,
  fpsNum: 30,
  fpsDen: 1,
  layout: {
    titleFontPx: 76,
    titlePaddingPx: 79,
    barWidthPx: 480,
    gapPx: 28,
    subtitleFontPx: 34,
    subtitleBottomPx: 52,
    subtitleSidePx: 79,
  },
};

const Root: React.FC = () => (
  <Composition
    id="code-scene"
    component={CodeScene}
    durationInFrames={90}
    fps={30}
    width={1280}
    height={720}
    defaultProps={defaultProps}
    calculateMetadata={({ props }) => {
      const fps = props.fpsNum / props.fpsDen;
      return {
        durationInFrames: Math.max(1, Math.round((props.durationTicks / 120000) * fps)),
        fps,
        width: props.width,
        height: props.height,
      };
    }}
  />
);

registerRoot(Root);
