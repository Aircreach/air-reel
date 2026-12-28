// AirReel 零期探针：tick + 意见层 + 命令日志最小原型（可丢弃）
// 验证：加/撤意见、强意见胜出、日志回放哈希相等（规范编码）
import { createHash } from "node:crypto";

// ---- Time：整数 tick，120000/s ----
const TICKS_PER_SECOND = 120000;
type Tick = number & { readonly __brand: "Tick" };
const tick = (seconds: number): Tick => {
  const t = seconds * TICKS_PER_SECOND;
  if (!Number.isInteger(t)) throw new Error(`not on tick grid: ${seconds}s`);
  return t as Tick;
};
const frameTick = (frame: number, fpsNum: number, fpsDen: number): Tick => {
  const t = (frame * TICKS_PER_SECOND * fpsDen) / fpsNum;
  if (!Number.isInteger(t)) throw new Error(`frame not on tick grid: ${frame}@${fpsNum}/${fpsDen}`);
  return t as Tick;
};

// ---- Opinion / Layer：强意见胜出，读取时解析 ----
type OpinionValue = string | number | boolean;
interface Layer {
  readonly id: string;
  readonly strength: number; // 越大越强
  readonly opinions: Readonly<Record<string, OpinionValue>>;
}
const resolve = (layers: readonly Layer[]): Record<string, OpinionValue> => {
  const out: Record<string, OpinionValue> = {};
  for (const layer of [...layers].sort((a, b) => a.strength - b.strength)) {
    Object.assign(out, layer.opinions);
  }
  return out;
};

// ---- Command：只加/撤意见；日志是历史，层栈是状态 ----
type Command =
  | { readonly kind: "add-layer"; readonly layer: Layer }
  | { readonly kind: "remove-layer"; readonly layerId: string };
const fold = (log: readonly Command[]): Layer[] => {
  const layers = new Map<string, Layer>();
  for (const cmd of log) {
    if (cmd.kind === "add-layer") layers.set(cmd.layer.id, cmd.layer);
    else layers.delete(cmd.layerId);
  }
  return [...layers.values()];
};

// ---- 规范编码：键排序、数值整数化、Unicode NFC ----
const canonical = (v: unknown): string => {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`non-integer in canonical encoding: ${v}`);
    return String(v);
  }
  if (typeof v === "string") return JSON.stringify(v.normalize("NFC"));
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") {
    const keys = Object.keys(v as object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  throw new Error(`unencodable: ${typeof v}`);
};
const hash = (v: unknown): string => createHash("sha256").update(canonical(v)).digest("hex");

// ---- 测试 ----
let pass = 0;
const check = (name: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) process.exitCode = 1;
  else pass++;
};

// tick 网格：所有标准帧率整除
for (const [num, den] of [[24, 1], [25, 1], [30, 1], [50, 1], [60, 1], [30000, 1001], [24000, 1001]] as const) {
  check(`frame tick ${num}/${den}`, frameTick(1, num, den) > 0, `${frameTick(1, num, den)} ticks/frame`);
}
check("tick(1.5s)=180000", tick(1.5) === 180000);

// 意见层：模板 < 结构 < 人工修正
const log: Command[] = [
  { kind: "add-layer", layer: { id: "template", strength: 0, opinions: { "title.text": "默认标题", "title.size": 72, "scene1.durationTicks": tick(10) } } },
  { kind: "add-layer", layer: { id: "structure", strength: 10, opinions: { "title.text": "AirReel 探针" } } },
  { kind: "add-layer", layer: { id: "agent-proposal", strength: 20, opinions: { "title.size": 84 } } },
  { kind: "add-layer", layer: { id: "human-fix", strength: 30, opinions: { "title.text": "AirReel 零期探针" } } },
];
const state = resolve(fold(log));
check("强意见胜出 title.text", state["title.text"] === "AirReel 零期探针", String(state["title.text"]));
check("弱层未被覆盖项保留 title.size", state["title.size"] === 84);
check("tick 值进状态", state["scene1.durationTicks"] === 1200000);

// 撤层 = 撤销提案
const log2: Command[] = [...log, { kind: "remove-layer", layerId: "agent-proposal" }];
check("撤层后 title.size 回落", resolve(fold(log2))["title.size"] === 72);

// 回放哈希：同一日志折叠两次 + 键序打乱后规范编码一致
const h1 = hash(resolve(fold(log)));
const h2 = hash(resolve(fold([...log])));
check("日志回放哈希相等", h1 === h2, h1.slice(0, 16));
const shuffled = Object.fromEntries(Object.entries(state).reverse());
check("规范编码与键序无关", hash(shuffled) === h1);
// 日志本身序列化往返后回放仍相等
const revived = JSON.parse(JSON.stringify(log)) as Command[];
check("日志 JSON 往返回放哈希相等", hash(resolve(fold(revived))) === h1);

console.log(`\n${pass} checks passed, state hash ${h1}`);
