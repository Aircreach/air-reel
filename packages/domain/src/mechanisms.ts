// mechanisms：docs/12 现在做四件的领域模型（ADR-030）——剪辑
// 救场时间重映射、失败分类与重试策略、seed 复现声明。参考图组
// 在 bible.ts。领域零 IO 纯函数；策略表可注入不写死通道脾气。
// 【炫技标注】失败分类判别联合消灭「503 与动作垮混在重抽里」
// 的策略误判；时间重映射分段线性 tick→tick 使变速曲线是
// composition 的一部分（预览即导出），不是导出时修正。
import { err, ok, type Result } from "@aircreach/air-reel-core";

const bad = (message: string): Result<never> => err({ kind: "validation", message });
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

// ---- ① 剪辑救场：时间重映射 + handle + 补帧 ----
export interface TimeRemapPoint {
  /** 源素材 tick（生成单元内，含 handle 区）。 */
  readonly sourceTicks: number;
  /** 时间轴 tick（镜头内）。 */
  readonly targetTicks: number;
}
export interface TimeRemap {
  /** 分段线性控制点：source/target 均严格升序，首点 target=0。 */
  readonly points: readonly TimeRemapPoint[];
  /** 生成时前后预留余量 tick（剪辑可吃余量对齐，不重抽）。 */
  readonly handleBeforeTicks: number;
  readonly handleAfterTicks: number;
  /** 补帧：none=原帧率采样，minterpolate=ffmpeg 光流补帧。 */
  readonly interpolate: "none" | "minterpolate";
}
/** 默认 handle：前后各 0.5 秒（社区共识预留裁剪余量）。 */
export const DEFAULT_HANDLE_TICKS = 60000;
/** 变速斜率界：0.5×–2× 之外肉眼必察，拒绝并提示重抽/拆段。 */
export const MIN_REMAP_SLOPE_PERMILLE = 500;
export const MAX_REMAP_SLOPE_PERMILLE = 2000;

export function parseTimeRemap(raw: unknown, where = "timeRemap"): Result<TimeRemap> {
  if (!isRecord(raw)) return bad(`${where} 必须是对象 {points,handleBeforeTicks,handleAfterTicks,interpolate}`);
  if (!Array.isArray(raw["points"]) || raw["points"].length < 2) {
    return bad(`${where}.points 至少 2 个控制点（分段线性变速曲线）`);
  }
  const points: TimeRemapPoint[] = [];
  for (const [i, item] of raw["points"].entries()) {
    if (!isRecord(item) || !isInt(item["sourceTicks"]) || !isInt(item["targetTicks"]) ||
        (item["sourceTicks"] as number) < 0 || (item["targetTicks"] as number) < 0) {
      return bad(`${where}.points[${i}] 须含非负整数 sourceTicks/targetTicks`);
    }
    points.push({ sourceTicks: item["sourceTicks"], targetTicks: item["targetTicks"] });
  }
  if ((points[0] as TimeRemapPoint).targetTicks !== 0) {
    return bad(`${where}.points[0].targetTicks 必须为 0（镜头入点）`);
  }
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1] as TimeRemapPoint;
    const cur = points[i] as TimeRemapPoint;
    if (cur.sourceTicks <= prev.sourceTicks || cur.targetTicks <= prev.targetTicks) {
      return bad(`${where}.points 必须 source/target 双严格升序（第 ${i} 点）`);
    }
    const slopePermille = Math.round(
      ((cur.sourceTicks - prev.sourceTicks) * 1000) / (cur.targetTicks - prev.targetTicks),
    );
    if (slopePermille < MIN_REMAP_SLOPE_PERMILLE || slopePermille > MAX_REMAP_SLOPE_PERMILLE) {
      return bad(
        `${where}.points 第 ${i} 段变速 ${slopePermille}‰ 超 ${MIN_REMAP_SLOPE_PERMILLE}–${MAX_REMAP_SLOPE_PERMILLE}‰ 界` +
        `（肉眼必察）：出路改控制点或重抽，不靠极端变速救场`,
      );
    }
  }
  for (const f of ["handleBeforeTicks", "handleAfterTicks"] as const) {
    if (!isInt(raw[f]) || (raw[f] as number) < 0 || (raw[f] as number) > 600000) {
      return bad(`${where}.${f} 必须是 0..600000 整数 tick（handle 余量，默认 ${DEFAULT_HANDLE_TICKS}）`);
    }
  }
  if (raw["interpolate"] !== "none" && raw["interpolate"] !== "minterpolate") {
    return bad(`${where}.interpolate 必须是 none|minterpolate（补帧算子）`);
  }
  return ok({
    points,
    handleBeforeTicks: raw["handleBeforeTicks"] as number,
    handleAfterTicks: raw["handleAfterTicks"] as number,
    interpolate: raw["interpolate"],
  });
}
/** target tick → source tick（分段线性，整数舍入；界外钳制端点）。 */
export function remapSourceTicks(remap: TimeRemap, targetTicks: number): number {
  const pts = remap.points;
  if (targetTicks <= 0) return (pts[0] as TimeRemapPoint).sourceTicks;
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1] as TimeRemapPoint;
    const cur = pts[i] as TimeRemapPoint;
    if (targetTicks <= cur.targetTicks) {
      const ratio = (targetTicks - prev.targetTicks) / (cur.targetTicks - prev.targetTicks);
      return Math.round(prev.sourceTicks + ratio * (cur.sourceTicks - prev.sourceTicks));
    }
  }
  return (pts[pts.length - 1] as TimeRemapPoint).sourceTicks;
}
/**
 * ffmpeg setpts 表达式：分段线性 PTS 重映射（T=源秒，输出目标秒）。
 * 纯字符串构建可测；补帧由调用方在 fps 前插 minterpolate。
 */
export function remapSetptsExpression(remap: TimeRemap): string {
  const sec = (ticks: number): string => (ticks / 120000).toFixed(6);
  let expr = sec((remap.points[remap.points.length - 1] as TimeRemapPoint).targetTicks);
  for (let i = remap.points.length - 1; i >= 1; i--) {
    const prev = remap.points[i - 1] as TimeRemapPoint;
    const cur = remap.points[i] as TimeRemapPoint;
    const slope = (cur.targetTicks - prev.targetTicks) / (cur.sourceTicks - prev.sourceTicks);
    const seg = `${sec(prev.targetTicks)}+(T-${sec(prev.sourceTicks)})*${slope.toFixed(6)}`;
    expr = `if(lt(T,${sec(cur.sourceTicks)}),${seg},${expr})`;
  }
  return `setpts='(${expr})/TB'`;
}

// ---- ③ 失败分类与自动重试策略 ----
export type FailureClass =
  | { readonly kind: "transport"; readonly detail: string }
  | { readonly kind: "quota"; readonly detail: string }
  | { readonly kind: "policy"; readonly detail: string }
  | { readonly kind: "quality"; readonly failedItems: readonly string[]; readonly detail: string }
  | { readonly kind: "continuity"; readonly detail: string }
  | { readonly kind: "unknown"; readonly detail: string };
export type RetryAction =
  | "retry-backoff" | "switch-provider" | "revise-prompt"
  | "rescue-edit" | "escalate-human" | "wait-quota";
export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly actions: Readonly<Record<FailureClass["kind"], RetryAction>>;
}
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 5000,
  actions: {
    transport: "retry-backoff",
    quota: "wait-quota",
    policy: "revise-prompt",
    quality: "rescue-edit",
    continuity: "revise-prompt",
    unknown: "escalate-human",
  },
};
/** 错误文本/状态码 → 失败分类（503/超时 transport，配额/限流 quota，
 * 内容拦截 policy，其余 unknown 上报人不猜）。 */
export function classifyFailure(detail: string, statusCode?: number): FailureClass {
  const text = detail.toLowerCase();
  if (statusCode === 429 || /quota|rate.?limit|配额|限流|余额/.test(text)) {
    return { kind: "quota", detail };
  }
  if (statusCode !== undefined && statusCode >= 500 ||
      /503|502|504|timeout|timed out|econnreset|network|服务不可用|超时/.test(text)) {
    return { kind: "transport", detail };
  }
  if (/policy|safety|content.?filter|审核|拦截|违规|blocked/.test(text)) {
    return { kind: "policy", detail };
  }
  return { kind: "unknown", detail };
}
/** 策略判定：超 maxAttempts 一律上报人；transport 指数退避。 */
export function retryDecision(
  failure: FailureClass,
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): { readonly action: RetryAction; readonly delayMs: number } {
  if (attempt >= policy.maxAttempts) return { action: "escalate-human", delayMs: 0 };
  const action = policy.actions[failure.kind];
  return {
    action,
    delayMs: action === "retry-backoff" ? policy.baseDelayMs * 2 ** attempt : 0,
  };
}
export function parseFailureClass(raw: unknown, where = "failure"): Result<FailureClass> {
  if (!isRecord(raw) || typeof raw["detail"] !== "string") {
    return bad(`${where} 必须是 {kind,detail} 失败分类`);
  }
  const detail = raw["detail"];
  switch (raw["kind"]) {
    case "transport": case "quota": case "policy":
    case "continuity": case "unknown":
      return ok({ kind: raw["kind"], detail });
    case "quality":
      if (!Array.isArray(raw["failedItems"]) ||
          !raw["failedItems"].every((i) => typeof i === "string")) {
        return bad(`${where}.failedItems 必须是字符串数组（不合格动态项定位）`);
      }
      return ok({ kind: "quality", failedItems: raw["failedItems"] as string[], detail });
    default:
      return bad(`${where}.kind 必须是 transport|quota|policy|quality|continuity|unknown`);
  }
}

// ---- ④ seed/参数复现声明 ----
/** none=通道无 seed 可控（聊天中介），declared=可声明但不保证，
 * enforced=同 seed+同参数可复现。不承诺跨通道复现。 */
export type SeedControl = "none" | "declared" | "enforced";
export const isSeedControl = (v: unknown): v is SeedControl =>
  v === "none" || v === "declared" || v === "enforced";
