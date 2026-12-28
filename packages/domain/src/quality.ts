// quality：视频生成质感检查表 + 动作节拍表（docs/10.8/11.1/11.2，
// ADR-021/023）。教训：提示词形容词自觉必漂移（「缓缓回眸+缓推」
// →魅惑慢舞；一镜一动作摊满全拍→提裙小心走路）。质感与动作升为
// 模型：生成镜必填 ShotQuality，动作是结构化 ActionCue 节拍表
// （拍位/重音/身体参与），编译自动注入正/负面词，QA 逐项判定。
// 【炫技标注】检查表 as const 单一事实源派生 item 联合类型与动态项
// 子集，编译注入与 QA 覆盖校验共用同一份表，消灭「表一份、校验
// 一份」漂移类别；ActionCue 定义在此（quality 编译 cues 序列，
// script-ir 引用）避免 quality↔script-ir 循环依赖。
import { err, ok, type Result } from "@aircreach/air-reel-core";

/** 质感检查表十五项（id 稳定，QA 记录与编译共用；dynamic=动态项，
 * 生成镜 QA 必须全覆盖，docs/11.2）。 */
export const QUALITY_ITEMS = [
  { id: "action-vocabulary", kind: "static", label: "动作词表具体化（舞步名/方向/节拍表 cues）" },
  { id: "expression-tone", kind: "static", label: "表情基调（优雅含蓄禁魅惑）" },
  { id: "full-body-framing", kind: "static", label: "全身构图头脚完整" },
  { id: "subject-scale-position", kind: "static", label: "人物位置大小一致" },
  { id: "camera-discipline", kind: "static", label: "固定/明确运镜禁无意推镜" },
  { id: "lighting-color", kind: "static", label: "光线色温统一" },
  { id: "wardrobe-hair-anchor", kind: "static", label: "服装发型锚点" },
  { id: "hands-integrity", kind: "static", label: "手部完整" },
  { id: "background-restraint", kind: "static", label: "背景不抢戏无乱码文字" },
  { id: "cut-on-apex", kind: "static", label: "动作顶点切点" },
  { id: "action-density", kind: "dynamic", label: "动作密度（每镜动作点数达标，cues 数）" },
  { id: "beat-accent", kind: "dynamic", label: "重音/停顿卡拍（非匀速滑行）" },
  { id: "upper-body", kind: "dynamic", label: "上身参与（肩/头/眼神调度，非上身冻结）" },
  { id: "cloth-physics", kind: "dynamic", label: "衣摆/裙摆/发丝惯性滞后与幅度" },
  { id: "anchor-pose-keyframe", kind: "dynamic", label: "锚帧姿态正确（首锚开头姿势/动势、尾锚 hold 落点，非摆幅顶点）" },
] as const;
export type QualityItemId = (typeof QUALITY_ITEMS)[number]["id"];
export const isQualityItemId = (v: unknown): v is QualityItemId =>
  typeof v === "string" && QUALITY_ITEMS.some((i) => i.id === v);
/** 动态五项 id（单一事实源派生）：生成镜 QA 覆盖校验口径。 */
export const DYNAMIC_QUALITY_ITEM_IDS: readonly QualityItemId[] =
  QUALITY_ITEMS.filter((i) => i.kind === "dynamic").map((i) => i.id);

export type ExpressionTone =
  | "elegant-demure" | "joyful" | "neutral" | "serious" | "melancholic";
/** 节奏语义（替代旧 speed 速度枚举，ADR-023）：干脆落拍/流动连贯/
 * 定格为主。编译用节奏动词，不用优雅形容词（slow=缓慢已删除）。 */
export type MotionTempo = "crisp" | "flowing" | "held";
export type ActionDirection =
  | "left" | "right" | "forward" | "backward" | "in-place" | "spin";
/** 重音：accent=落拍定点，flow=流动过渡，hold=停顿定格。 */
export type CueAccent = "accent" | "flow" | "hold";
/** 身体参与部位：至少一项，消灭「只有脚在动」。 */
export type CueBodyPart =
  | "feet" | "skirt" | "arms" | "shoulders" | "head" | "gaze";
/**
 * 动作节拍点（docs/11.1）：一镜多 cue 组成节拍表，舞蹈的「点」
 * 进模型。atBeat 本镜内拍位（music 主时钟网格 0 起；narration
 * 时钟下为顺序位不绑网格），beats 占拍数 ≥1。
 */
export interface ActionCue {
  readonly atBeat: number;
  readonly beats: number;
  /** 动作名（舞步/动作词表，禁空词）。 */
  readonly name: string;
  readonly accent: CueAccent;
  readonly body: readonly CueBodyPart[];
  readonly direction: ActionDirection;
  readonly description: string;
  /** 跨乐句声明（ADR-027）：有 beatMap 时 cue 整段须落同一乐句，
   * 跨乐句/落乐句外须显式声明 true；声明了却未跨解析期拒绝。 */
  readonly crossPhrase?: boolean;
}
export type BodyFraming = "full-body" | "upper-body" | "close-up" | "not-applicable";
export interface ShotQuality {
  /** 本镜节奏语义；动作本体在 beats 的 action cues，不在此重复。 */
  readonly tempo: MotionTempo;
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

/** 舞蹈全身镜人物占比推荐带（‰）：留白让裙摆展开（docs/11.2）。 */
export const DANCE_SUBJECT_HEIGHT_RECOMMENDED = { min: 600, max: 700 } as const;
/**
 * 景别警告带：全身镜占比 <500 或 >800 时编译/QA 标注风险，不硬拒
 * （特写/上半身镜占比大合法，只对 full-body 标注）。
 */
export function subjectHeightWarning(q: ShotQuality): string | null {
  if (q.bodyFraming !== "full-body") return null;
  const h = q.subjectHeightPermille;
  if (h >= 500 && h <= 800) return null;
  return `景别风险：人物占画面高度 ${h}‰ 在警告带（<500 或 >800），` +
    `舞蹈全身镜推荐 ${DANCE_SUBJECT_HEIGHT_RECOMMENDED.min}–${DANCE_SUBJECT_HEIGHT_RECOMMENDED.max}‰` +
    (h > 800 ? "，人物太满、裙摆展开留白不足" : "，人物太小、脚步与裙摆细节丢失");
}

const TONE_ZH: Readonly<Record<ExpressionTone, string>> = {
  "elegant-demure": "优雅含蓄的表情基调：低头浅笑、眼神按拍调度偶尔抬眼看镜头，害羞俏皮不夸张",
  joyful: "明朗欢快的表情基调",
  neutral: "平静自然的表情基调",
  serious: "严肃专注的表情基调",
  melancholic: "忧郁沉静的表情基调",
};
/** 按基调的标准负面词：elegant-demure 只禁真雷区（魅惑/扭胯/慢动作
 * 抒情系，ADR-023 瘦身）——弹跳/手势舞等禁活力词已删，活力由
 * cues 正面定义，不靠负面词围堵。 */
const TONE_NEGATIVES: Readonly<Record<ExpressionTone, readonly string[]>> = {
  "elegant-demure": ["魅惑表情", "扭胯", "身体波浪", "慢动作抒情", "回眸凝视", "摸头发", "性感姿态",
    "直臂僵硬", "抓团裙布", "提裙不等高", "平掌落地", "锁膝", "夸张大笑"],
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
const TEMPO_ZH: Readonly<Record<MotionTempo, string>> = {
  crisp: "节奏干脆落拍（on the beat）：重音点 accent and hold 定点停住再起势，不匀速滑行",
  flowing: "节奏流动连贯（on the beat）：重音处 accent and hold 短停、随即流动过渡，不匀速滑行",
  held: "节奏以定格为主（accent and hold）：落拍后停住再起势（on the beat），不匀速滑行",
};
const DIRECTION_ZH: Readonly<Record<ActionDirection, string>> = {
  left: "向左", right: "向右", forward: "向前", backward: "向后",
  "in-place": "原地", spin: "旋转",
};
const ACCENT_ZH: Readonly<Record<CueAccent, string>> = {
  accent: "重音落拍", flow: "流动过渡", hold: "停顿定格",
};
const BODY_PART_ZH: Readonly<Record<CueBodyPart, string>> = {
  feet: "脚步", skirt: "裙摆", arms: "手臂",
  shoulders: "肩部起伏", head: "头部倾转", gaze: "眼神调度",
};
const BODY_ZH: Readonly<Record<BodyFraming, string>> = {
  "full-body": "全身入镜、头顶到鞋完整不裁切",
  "upper-body": "上半身入镜、头顶完整",
  "close-up": "面部特写构图",
  "not-applicable": "无人物构图要求",
};

/**
 * quality 规格 + 本镜 cues → 编译正面描述：动作节拍表序列（拍位/
 * 重音/身体参与，动态项 action-density/beat-accent/upper-body
 * 注入）、节奏词、柔性物体物理（cloth-physics，裙摆参与时）、
 * 基调/构图（含景别警告标注）/光线。
 */
export function qualityPromptText(
  q: ShotQuality,
  cues: readonly ActionCue[],
): string {
  const parts: string[] = [];
  if (cues.length > 0) {
    const sequence = cues.map((cue) => {
      const span = cue.beats > 1
        ? `第 ${cue.atBeat + 1}–${cue.atBeat + cue.beats} 拍`
        : `第 ${cue.atBeat + 1} 拍`;
      const body = cue.body.map((part) => BODY_PART_ZH[part]).join("/");
      return `${span}「${cue.name}」${DIRECTION_ZH[cue.direction]}` +
        `（${ACCENT_ZH[cue.accent]}，${body}参与）：${cue.description}`;
    }).join("；");
    parts.push(`动作节拍表：${sequence}`);
    const bodyUnion = [...new Set(cues.flatMap((cue) => cue.body))];
    const upper = bodyUnion.filter(
      (part) => part === "arms" || part === "shoulders" || part === "head" || part === "gaze",
    );
    if (upper.length > 0) {
      parts.push(
        `上身参与：${upper.map((part) => BODY_PART_ZH[part]).join("/")}随节拍调度，上身不冻结`,
      );
    }
    if (bodyUnion.includes("skirt")) {
      parts.push("衣摆裙摆发丝带重量与惯性、滞后身体半拍摆动，摆幅随重音放大");
    }
  }
  parts.push(TEMPO_ZH[q.tempo]);
  parts.push(TONE_ZH[q.tone]);
  const warning = subjectHeightWarning(q);
  parts.push(
    `${BODY_ZH[q.bodyFraming]}，人物占画面高度约 ${q.subjectHeightPermille}‰、位置大小全程一致` +
    (warning ? `（${warning}）` : ""),
  );
  parts.push(
    `光线：${q.lighting.description}` +
    (q.lighting.colorTempK !== undefined ? `，色温约 ${q.lighting.colorTempK}K 全程统一` : ""),
  );
  return parts.join("。");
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
/** 动态项覆盖缺口：生成镜 QA 缺任一动态项即拒绝（docs/11.2，
 * 不能只查静态项交差）；空数组 = 覆盖齐全。 */
export function missingDynamicQualityItems(
  items: readonly QualityItemVerdict[],
): readonly QualityItemId[] {
  const present = new Set(items.map((i) => i.item));
  return DYNAMIC_QUALITY_ITEM_IDS.filter((id) => !present.has(id));
}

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

const CUE_BODY_PARTS: readonly CueBodyPart[] =
  ["feet", "skirt", "arms", "shoulders", "head", "gaze"];

/** ActionCue 跨边界解析（单 cue 形状；序列/时钟校验在 script-ir）。 */
export function parseActionCue(raw: unknown, where: string): Result<ActionCue> {
  if (!isRecord(raw)) {
    return bad(`${where}.cue 必须是对象（动作节拍点，docs/11.1）`);
  }
  const atBeat = raw["atBeat"];
  const beats = raw["beats"];
  if (typeof atBeat !== "number" || !Number.isInteger(atBeat) || atBeat < 0) {
    return bad(`${where}.cue.atBeat 必须是非负整数（本镜内拍位 0 起）`);
  }
  if (typeof beats !== "number" || !Number.isInteger(beats) || beats < 1) {
    return bad(`${where}.cue.beats 必须是正整数（占拍数）`);
  }
  if (typeof raw["name"] !== "string" || raw["name"] === "" ||
      typeof raw["description"] !== "string" || raw["description"] === "") {
    return bad(`${where}.cue.name/description 必须是非空字符串（动作词表具体化，禁空词）`);
  }
  if (!["accent", "flow", "hold"].includes(raw["accent"] as string)) {
    return bad(`${where}.cue.accent 必须是 accent|flow|hold（重音落拍/流动过渡/停顿定格）`);
  }
  const body = raw["body"];
  if (!Array.isArray(body) || body.length === 0 ||
      !body.every((part) => (CUE_BODY_PARTS as readonly string[]).includes(part as string)) ||
      new Set(body).size !== body.length) {
    return bad(`${where}.cue.body 必须是非空不重复数组，项为 feet|skirt|arms|shoulders|head|gaze（身体参与）`);
  }
  if (!["left", "right", "forward", "backward", "in-place", "spin"].includes(raw["direction"] as string)) {
    return bad(`${where}.cue.direction 必须是 left|right|forward|backward|in-place|spin`);
  }
  if (raw["crossPhrase"] !== undefined && typeof raw["crossPhrase"] !== "boolean") {
    return bad(`${where}.cue.crossPhrase 必须是布尔（跨乐句显式声明，ADR-027）`);
  }
  return ok({
    atBeat, beats,
    name: raw["name"], accent: raw["accent"] as CueAccent,
    body: body as CueBodyPart[],
    direction: raw["direction"] as ActionDirection,
    description: raw["description"],
    ...(raw["crossPhrase"] !== undefined
      ? { crossPhrase: raw["crossPhrase"] as boolean }
      : {}),
  });
}

/** ShotQuality 跨边界解析（生成镜必填，调用方决定必填/禁止）。 */
export function parseShotQuality(raw: unknown, where: string): Result<ShotQuality> {
  if (!isRecord(raw)) return bad(`${where}.quality 必须是对象（生成镜质感规格必填，docs/10.8）`);
  if (raw["movement"] !== undefined) {
    return bad(
      `${where}.quality.movement 已删除（零兼容，ADR-023）：动作改声明 beats 的 action cue 节拍表，quality 只留 tempo 节奏语义`,
    );
  }
  if (!["crisp", "flowing", "held"].includes(raw["tempo"] as string)) {
    return bad(`${where}.quality.tempo 必须是 crisp|flowing|held（节奏语义：干脆落拍/流动连贯/定格为主）`);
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
    tempo: raw["tempo"] as MotionTempo,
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
