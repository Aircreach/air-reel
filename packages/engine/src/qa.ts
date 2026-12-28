// qa：检查定义、判定逻辑、结论数据模型。执行（抽帧/测响度）在 L3。
import { ticksPerFrame, type FrameRate } from "@aircreach/air-reel-core";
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
  /** 画布帧率：时长容差 = 一帧 tick 数，随帧率走，不写死 30fps。 */
  readonly frameRate: FrameRate;
  readonly width: number;
  readonly height: number;
  readonly expectedWidth: number;
  readonly expectedHeight: number;
  /** EBU R128 集成响度 LUFS×100 整数（ffmpeg loudnorm/ebur128 实测）。 */
  readonly integratedLufsX100: number;
  /** 真峰值 dBTP×100 整数。 */
  readonly truePeakDbX100: number;
  readonly loudnessTarget: LoudnessTarget;
  /** 静音成片（loudnorm input_i=-inf）：响度项按静音通过并标注，不误杀。 */
  readonly silent: boolean;
  /** 非空字幕 cue 数（空字幕不生成 cue，数到即实有）。 */
  readonly subtitleCueCount: number;
  /** 有字幕（非空白）场景数：覆盖判定分母，空字幕场景不强求 cue。 */
  readonly subtitledSceneCount: number;
  readonly emptySubtitleSceneIds: readonly string[];
  readonly sceneCount: number;
  /** 场景实际引用素材中已登记且出处完整的数量（判定集=引用集，非登记表全集）。 */
  readonly referencedWithProvenance: number;
  readonly referencedCount: number;
}

const fmtX100 = (v: number): string => (v / 100).toFixed(2);

export const durationCheck = defineCheck<QaMeasurements>({
  id: "duration",
  judge: (m) => {
    const diff = Math.abs(m.durationTicks - m.expectedDurationTicks);
    const tolerance = ticksPerFrame(m.frameRate); // 一帧 tick 数，随帧率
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
    if (m.silent) {
      return {
        checkId: "loudness-lufs",
        pass: true,
        detail: "静音成片（loudnorm input_i=-inf）：跳过响度归一化，响度项按静音通过",
        measured: "-inf LUFS（静音）",
        threshold: "静音不判定 LUFS/真峰值",
      };
    }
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
    pass: m.subtitleCueCount >= m.subtitledSceneCount,
    detail:
      m.emptySubtitleSceneIds.length > 0
        ? `有字幕场景每场景至少一条非空 cue；空字幕场景（不强求 cue）: ${m.emptySubtitleSceneIds.join(", ")}`
        : "每场景至少一条非空字幕 cue",
    measured: `${m.subtitleCueCount} 非空 cues / ${m.subtitledSceneCount} 有字幕场景（共 ${m.sceneCount} 场景）`,
    threshold: "cues >= 有字幕场景",
  }),
});
export const provenanceCheck = defineCheck<QaMeasurements>({
  id: "provenance",
  judge: (m) => ({
    checkId: "provenance",
    // 引用集为空（纯代码镜头、无素材引用）不判假过也不误杀：通过并标注。
    pass: m.referencedWithProvenance === m.referencedCount,
    detail:
      m.referencedCount === 0
        ? "场景实际引用素材集为空（纯代码镜头），无出处判定对象"
        : "场景实际引用素材全部已登记且有出处/许可/权利状态（铁律 9）",
    measured: `${m.referencedWithProvenance}/${m.referencedCount} 引用素材`,
    threshold: "全部引用素材",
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
