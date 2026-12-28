// quality：视频生成质感检查表（docs/10.8，ADR-021）。教训：提示词
// 形容词自觉必漂移（「缓缓回眸+缓推」→魅惑慢舞）。质感升为模型：
// 生成镜必填 ShotQuality，编译自动注入正/负面词，QA 逐项判定。
// 【炫技标注】检查表 as const 单一事实源派生 item 联合类型，编译
// 负面词与 QA 校验共用同一份表，消灭「表一份、校验一份」漂移类别。
import { err, ok, type Result } from "@aircreach/air-reel-core";

/** 质感检查表十项（id 稳定，QA 记录与编译共用）。 */
export const QUALITY_ITEMS = [
  { id: "action-vocabulary", label: "动作词表具体化（舞步名/方向/速度/节拍）" },
  { id: "expression-tone", label: "表情基调（优雅含蓄禁魅惑/弹跳）" },
  { id: "full-body-framing", label: "全身构图头脚完整" },
  { id: "subject-scale-position", label: "人物位置大小一致" },
  { id: "camera-discipline", label: "固定/明确运镜禁无意推镜" },
  { id: "lighting-color", label: "光线色温统一" },
  { id: "wardrobe-hair-anchor", label: "服装发型锚点" },
  { id: "hands-integrity", label: "手部完整" },
  { id: "background-restraint", label: "背景不抢戏无乱码文字" },
  { id: "cut-on-apex", label: "动作顶点切点" },
] as const;
export type QualityItemId = (typeof QUALITY_ITEMS)[number]["id"];
export const isQualityItemId = (v: unknown): v is QualityItemId =>
  typeof v === "string" && QUALITY_ITEMS.some((i) => i.id === v);

export type ExpressionTone =
  | "elegant-demure" | "joyful" | "neutral" | "serious" | "melancholic";
export type MovementSpeed = "brisk" | "moderate" | "slow";
export type MovementDirection =
  | "left" | "right" | "forward" | "backward" | "in-place" | "spin";
/** 动作词表：具体舞步/动作名 + 方向 + 速度 + 落拍数，禁空词。 */
export interface MovementSpec {
  readonly name: string;
  readonly direction: MovementDirection;
  readonly speed: MovementSpeed;
  /** 动作占拍数（主时钟节拍网格）。 */
  readonly beats: number;
  readonly description: string;
}
export type BodyFraming = "full-body" | "upper-body" | "close-up" | "not-applicable";
export interface ShotQuality {
  readonly movement: MovementSpec;
  readonly tone: ExpressionTone;
  readonly bodyFraming: BodyFraming;
  /** 人物占画面高度千分比 100..1000（相邻镜大小一致的可比对量）。 */
  readonly subjectHeightPermille: number;
  readonly lighting: {
    readonly description: string;
    readonly colorTempK?: number;
  };
  /** 本镜追加负面词（标准负面词表之外）。 */
  readonly negativeTerms: readonly string[];
}

const TONE_ZH: Readonly<Record<ExpressionTone, string>> = {
  "elegant-demure": "优雅含蓄的表情基调：低头浅笑、眼神按拍调度偶尔抬眼看镜头，害羞俏皮不夸张",
  joyful: "明朗欢快的表情基调",
  neutral: "平静自然的表情基调",
  serious: "严肃专注的表情基调",
  melancholic: "忧郁沉静的表情基调",
};
/** 按基调的标准负面词：elegant-demure 明禁魅惑/弹跳/手势舞系漂移（ADR-022）。 */
const TONE_NEGATIVES: Readonly<Record<ExpressionTone, readonly string[]>> = {
  "elegant-demure": ["魅惑表情", "扭胯", "身体波浪", "慢动作抒情", "回眸凝视", "摸头发", "性感姿态",
    "弹跳", "跳跃", "手势舞", "直臂僵硬", "抓团裙布", "提裙不等高", "平掌落地", "锁膝", "夸张大笑"],
  joyful: ["阴郁表情", "呆滞"],
  neutral: ["夸张表情"],
  serious: ["嬉笑", "卖萌"],
  melancholic: ["嬉笑", "夸张笑容"],
};
/** 通用标准负面词（手部/背景/锚点/运镜纪律），编译自动注入。 */
export const STANDARD_NEGATIVE_TERMS: readonly string[] = [
  "多余手指", "手部畸变", "手消失", "肢体畸变",
  "乱码文字", "假招牌文字", "水印", "背景喧宾夺主", "路人抢镜",
  "换装", "发型变化", "换脸",
  "无意推镜", "画面漂移", "人物大小跳变", "头脚被裁切",
];
const SPEED_ZH: Readonly<Record<MovementSpeed, string>> = {
  brisk: "轻快", moderate: "匀速", slow: "缓慢",
};
const DIRECTION_ZH: Readonly<Record<MovementDirection, string>> = {
  left: "向左", right: "向右", forward: "向前", backward: "向后",
  "in-place": "原地", spin: "旋转",
};
const BODY_ZH: Readonly<Record<BodyFraming, string>> = {
  "full-body": "全身入镜、头顶到鞋完整不裁切",
  "upper-body": "上半身入镜、头顶完整",
  "close-up": "面部特写构图",
  "not-applicable": "无人物构图要求",
};

/** quality 规格 → 编译正面描述（动作词表/基调/构图/光线）。 */
export function qualityPromptText(q: ShotQuality): string {
  const m = q.movement;
  return [
    `动作「${m.name}」${DIRECTION_ZH[m.direction]}${SPEED_ZH[m.speed]}执行、占 ${m.beats} 拍：${m.description}`,
    TONE_ZH[q.tone],
    `${BODY_ZH[q.bodyFraming]}，人物占画面高度约 ${q.subjectHeightPermille}‰、位置大小全程一致`,
    `光线：${q.lighting.description}` +
      (q.lighting.colorTempK !== undefined ? `，色温约 ${q.lighting.colorTempK}K 全程统一` : ""),
  ].join("。");
}
/** quality 规格 → 标准负面词（通用 + 基调 + 本镜追加，去重）。 */
export function qualityNegativeTerms(q: ShotQuality): readonly string[] {
  return [...new Set([
    ...STANDARD_NEGATIVE_TERMS, ...TONE_NEGATIVES[q.tone], ...q.negativeTerms,
  ])];
}

// ---- QA 逐项判定 ----
export type QualityVerdict = "pending" | "pass" | "drift" | "fail";
export interface QualityItemVerdict {
  readonly item: QualityItemId;
  readonly verdict: QualityVerdict;
}
/** 任一项 drift/fail 即需重抽（与连续性总判定同口径）。 */
export const qualityNeedsRetake = (items: readonly QualityItemVerdict[]): boolean =>
  items.some((i) => i.verdict === "drift" || i.verdict === "fail");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string): Result<never> => err({ kind: "validation", message });

/** QA 逐项判定跨边界解析：非空、item 在表内、不重复。 */
export function parseQualityItemVerdicts(raw: unknown): Result<readonly QualityItemVerdict[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return bad("qualityItems 必须是非空数组（质感逐项判定，docs/10.8）");
  }
  const out: QualityItemVerdict[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || !isQualityItemId(entry["item"]) ||
        !["pending", "pass", "drift", "fail"].includes(entry["verdict"] as string)) {
      return bad(`qualityItems 项不合法（item 须在检查表内、verdict pending|pass|drift|fail）: ${JSON.stringify(entry)}`);
    }
    if (seen.has(entry["item"])) return bad(`qualityItems 项重复: ${entry["item"]}`);
    seen.add(entry["item"]);
    out.push({ item: entry["item"], verdict: entry["verdict"] as QualityVerdict });
  }
  return ok(out);
}

/** 工具面字符串形 "item:verdict" → 逐项判定（domain 解析校验）。 */
export function parseQualityItemStrings(
  raw: readonly string[],
): Result<readonly QualityItemVerdict[]> {
  return parseQualityItemVerdicts(raw.map((s) => {
    const [item, verdict] = s.split(":");
    return { item, verdict };
  }));
}

/** ShotQuality 跨边界解析（生成镜必填，调用方决定必填/禁止）。 */
export function parseShotQuality(raw: unknown, where: string): Result<ShotQuality> {
  if (!isRecord(raw)) return bad(`${where}.quality 必须是对象（生成镜质感规格必填，docs/10.8）`);
  const m = raw["movement"];
  if (!isRecord(m) || typeof m["name"] !== "string" || m["name"] === "" ||
      typeof m["description"] !== "string" || m["description"] === "" ||
      !["left", "right", "forward", "backward", "in-place", "spin"].includes(m["direction"] as string) ||
      !["brisk", "moderate", "slow"].includes(m["speed"] as string) ||
      typeof m["beats"] !== "number" || !Number.isInteger(m["beats"]) || m["beats"] < 1) {
    return bad(`${where}.quality.movement 必须是 {name, direction, speed:brisk|moderate|slow, beats:正整数, description}（动作词表具体化）`);
  }
  if (!["elegant-demure", "joyful", "neutral", "serious", "melancholic"].includes(raw["tone"] as string)) {
    return bad(`${where}.quality.tone 必须是 elegant-demure|joyful|neutral|serious|melancholic`);
  }
  if (!["full-body", "upper-body", "close-up", "not-applicable"].includes(raw["bodyFraming"] as string)) {
    return bad(`${where}.quality.bodyFraming 必须是 full-body|upper-body|close-up|not-applicable`);
  }
  const height = raw["subjectHeightPermille"];
  if (typeof height !== "number" || !Number.isInteger(height) || height < 100 || height > 1000) {
    return bad(`${where}.quality.subjectHeightPermille 必须是 100..1000 整数`);
  }
  const lighting = raw["lighting"];
  if (!isRecord(lighting) || typeof lighting["description"] !== "string" || lighting["description"] === "" ||
      (lighting["colorTempK"] !== undefined &&
        (typeof lighting["colorTempK"] !== "number" || !Number.isInteger(lighting["colorTempK"]) ||
          lighting["colorTempK"] < 1000 || lighting["colorTempK"] > 12000))) {
    return bad(`${where}.quality.lighting 必须是 {description, colorTempK?:1000..12000}`);
  }
  if (!Array.isArray(raw["negativeTerms"]) ||
      !raw["negativeTerms"].every((t) => typeof t === "string" && t !== "")) {
    return bad(`${where}.quality.negativeTerms 必须是字符串数组（可空，标准负面词自动注入）`);
  }
  return ok({
    movement: {
      name: m["name"], direction: m["direction"] as MovementDirection,
      speed: m["speed"] as MovementSpeed, beats: m["beats"], description: m["description"],
    },
    tone: raw["tone"] as ExpressionTone,
    bodyFraming: raw["bodyFraming"] as BodyFraming,
    subjectHeightPermille: height,
    lighting: {
      description: lighting["description"],
      ...(lighting["colorTempK"] !== undefined ? { colorTempK: lighting["colorTempK"] as number } : {}),
    },
    negativeTerms: raw["negativeTerms"] as string[],
  });
}
