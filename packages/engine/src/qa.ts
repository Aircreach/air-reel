// qa：检查定义、判定逻辑、结论数据模型。执行（抽帧/测响度）在 L3。
// 【炫技标注】defineCheck 泛型门面消灭检查注册样板与结论形状漂移。
// 响度用 LUFS（EBU R128 集成响度）而非 dBFS 均值：平台规范以 LUFS 计，
// dBFS 均值与感知响度脱钩，留着只会误判（零兼容，直接替换）。
export interface QaVerdict {
  readonly checkId: string;
  readonly pass: boolean;
  readonly detail: string;
  readonly measured: string;
  readonly threshold: string;
}
export interface QaCheck<Input> {
  readonly id: string;
  readonly judge: (input: Input) => QaVerdict;
}
export function defineCheck<Input>(check: QaCheck<Input>): QaCheck<Input> {
  return check;
}

/** 响度目标：集成响度 LUFS×100 与真峰值上限 dBTP×100，整数避免浮点进结论。 */
export interface LoudnessTarget {
  readonly integratedLufsX100: number;
  readonly truePeakMaxDbX100: number;
}
/** 网络视频常用目标 -14 LUFS / -1 dBTP（YouTube 等平台规范量级）。 */
export const defaultLoudnessTarget: LoudnessTarget = {
  integratedLufsX100: -1400,
  truePeakMaxDbX100: -100,
};

export interface QaMeasurements {
  readonly durationTicks: number;
  readonly expectedDurationTicks: number;
  readonly width: number;
  readonly height: number;
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  /** EBU R128 集成响度 LUFS×100 整数（ffmpeg loudnorm/ebur128 实测）。 */
  readonly integratedLufsX100: number;
  /** 真峰值 dBTP×100 整数。 */
  readonly truePeakDbX100: number;
  readonly loudnessTarget: LoudnessTarget;
  readonly subtitleCueCount: number;
  readonly sceneCount: number;
  readonly assetsWithProvenance: number;
  readonly assetCount: number;
}

const fmtX100 = (v: number): string => (v / 100).toFixed(2);

export const durationCheck = defineCheck<QaMeasurements>({
  id: "duration",
  judge: (m) => {
    const diff = Math.abs(m.durationTicks - m.expectedDurationTicks);
    const tolerance = 4000; // 1 帧 @30fps
    return {
      checkId: "duration",
      pass: diff <= tolerance,
      detail: "成片时长与时间轴总时长差",
      measured: `${diff} ticks`,
      threshold: `<= ${tolerance} ticks`,
    };
  },
});
export const resolutionCheck = defineCheck<QaMeasurements>({
  id: "resolution",
  judge: (m) => ({
    checkId: "resolution",
    pass: m.width === m.expectedWidth && m.height === m.expectedHeight,
    detail: "成片分辨率与画布一致",
    measured: `${m.width}x${m.height}`,
    threshold: `${m.expectedWidth}x${m.expectedHeight}`,
  }),
});
export const loudnessCheck = defineCheck<QaMeasurements>({
  id: "loudness-lufs",
  judge: (m) => {
    const deviation = Math.abs(m.integratedLufsX100 - m.loudnessTarget.integratedLufsX100);
    const tolerance = 100; // ±1.00 LU（loudnorm 两遍归一化后应远小于此）
    return {
      checkId: "loudness-lufs",
      pass: deviation <= tolerance && m.truePeakDbX100 <= m.loudnessTarget.truePeakMaxDbX100,
      detail: "集成响度 LUFS 与目标差、真峰值不超限",
      measured: `${fmtX100(m.integratedLufsX100)} LUFS, TP ${fmtX100(m.truePeakDbX100)} dBTP`,
      threshold: `${fmtX100(m.loudnessTarget.integratedLufsX100)} ±1.00 LUFS, TP <= ${fmtX100(m.loudnessTarget.truePeakMaxDbX100)} dBTP`,
    };
  },
});
export const subtitleCoverageCheck = defineCheck<QaMeasurements>({
  id: "subtitle-coverage",
  judge: (m) => ({
    checkId: "subtitle-coverage",
    pass: m.subtitleCueCount >= m.sceneCount,
    detail: "每场景至少一条字幕",
    measured: `${m.subtitleCueCount} cues / ${m.sceneCount} scenes`,
    threshold: "cues >= scenes",
  }),
});
export const provenanceCheck = defineCheck<QaMeasurements>({
  id: "provenance",
  judge: (m) => ({
    checkId: "provenance",
    pass: m.assetsWithProvenance === m.assetCount,
    detail: "全部素材有出处/许可（铁律 9）",
    measured: `${m.assetsWithProvenance}/${m.assetCount}`,
    threshold: "全部",
  }),
});

export const defaultChecks: readonly QaCheck<QaMeasurements>[] = [
  durationCheck,
  resolutionCheck,
  loudnessCheck,
  subtitleCoverageCheck,
  provenanceCheck,
];
export const judgeAll = (m: QaMeasurements): readonly QaVerdict[] =>
  defaultChecks.map((c) => c.judge(m));
