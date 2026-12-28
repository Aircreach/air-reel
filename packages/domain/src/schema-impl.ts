// schema-impl：Schema 抽象的具体实现（L1 边缘，零依赖自研组合子）。
// 【炫技标注】泛型组合子让一份定义同时派生类型、运行时校验、JSON Schema，
// 消灭四处定义漂移。ADR-002 未定项（Zod 或自研）在此定为自研零依赖。
import {
  defineSchema,
  err,
  ok,
  type JsonValue,
  type Result,
  type Schema,
} from "@aircreach/air-reel-core";

const fail = <T>(message: string): Result<T> => err({ kind: "validation", message });

export const sString: Schema<string> = defineSchema(
  (raw) => (typeof raw === "string" ? ok(raw) : fail(`期望 string，得到 ${typeof raw}`)),
  () => ({ type: "string" }),
);
export const sInt: Schema<number> = defineSchema(
  (raw) =>
    typeof raw === "number" && Number.isInteger(raw)
      ? ok(raw)
      : fail(`期望整数，得到 ${String(raw)}`),
  () => ({ type: "integer" }),
);
export const sBool: Schema<boolean> = defineSchema(
  (raw) => (typeof raw === "boolean" ? ok(raw) : fail(`期望 boolean，得到 ${typeof raw}`)),
  () => ({ type: "boolean" }),
);
export function sLiteral<V extends string>(value: V): Schema<V> {
  return defineSchema(
    (raw) => (raw === value ? ok(value) : fail(`期望字面量 ${value}，得到 ${String(raw)}`)),
    () => ({ const: value }),
  );
}
export function sArray<T>(item: Schema<T>): Schema<readonly T[]> {
  return defineSchema(
    (raw) => {
      if (!Array.isArray(raw)) return fail("期望数组");
      const out: T[] = [];
      for (const [i, el] of raw.entries()) {
        const r = item.parse(el);
        if (!r.ok) return fail(`[${i}] ${r.error.message}`);
        out.push(r.value);
      }
      return ok(out);
    },
    () => ({ type: "array", items: item.toJsonSchema() }),
  );
}
export function sOptional<T>(inner: Schema<T>): Schema<T | undefined> {
  return defineSchema(
    (raw) => (raw === undefined ? ok(undefined) : inner.parse(raw)),
    () => inner.toJsonSchema(),
  );
}
type Shape = Record<string, Schema<unknown>>;
type InferShape<S extends Shape> = {
  readonly [K in keyof S]: S[K] extends Schema<infer T> ? T : never;
};
/**
 * 封闭对象：未知字段直接拒绝（additionalProperties: false 语义）。
 * 合法开放对象（opinions 的 JsonValue、provenance.params）走 sRecord，
 * 不经 sObject——拼写错误/多余字段不许静默吞掉（边界执法）。
 */
export function sObject<S extends Shape>(shape: S): Schema<InferShape<S>> {
  return defineSchema(
    (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("期望对象");
      const record = raw as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (!(key in shape)) return fail(`未知字段: ${key}`);
      }
      const out: Record<string, unknown> = {};
      for (const [key, schema] of Object.entries(shape)) {
        const r = schema.parse(record[key]);
        if (!r.ok) return fail(`${key}: ${r.error.message}`);
        if (r.value !== undefined) out[key] = r.value;
      }
      return ok(out as InferShape<S>);
    },
    () => ({
      type: "object",
      properties: Object.fromEntries(
        Object.entries(shape).map(([k, s]) => [k, s.toJsonSchema()]),
      ) as JsonValue,
      additionalProperties: false,
    }),
  );
}
export function sRecord<T>(value: Schema<T>): Schema<Readonly<Record<string, T>>> {
  return defineSchema(
    (raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("期望对象");
      const out: Record<string, T> = {};
      for (const [k, v] of Object.entries(raw)) {
        const r = value.parse(v);
        if (!r.ok) return fail(`${k}: ${r.error.message}`);
        out[k] = r.value;
      }
      return ok(out);
    },
    () => ({ type: "object", additionalProperties: value.toJsonSchema() }),
  );
}
/** 判别联合解析：按 kind 字段分发【消灭漏分支与布尔旗标矛盾】。 */
export function sUnion<Variants extends Record<string, Schema<unknown>>>(
  variants: Variants,
): Schema<Variants[keyof Variants] extends Schema<infer T> ? T : never> {
  return defineSchema(
    (raw) => {
      if (typeof raw !== "object" || raw === null) return fail("期望判别联合对象");
      const kind = (raw as Record<string, unknown>)["kind"];
      if (typeof kind !== "string" || !(kind in variants)) {
        return fail(`未知 kind: ${String(kind)}`);
      }
      return (variants[kind] as Schema<never>).parse(raw);
    },
    () => ({
      oneOf: Object.values(variants).map((s) => s.toJsonSchema()),
    }),
  );
}
export function sMap<T, U>(inner: Schema<T>, f: (v: T) => Result<U>): Schema<U> {
  return defineSchema((raw) => {
    const r = inner.parse(raw);
    return r.ok ? f(r.value) : r;
  }, () => inner.toJsonSchema());
}

export function sEnum<V extends string>(values: readonly V[]): Schema<V> {
  return defineSchema(
    (raw) =>
      typeof raw === "string" && (values as readonly string[]).includes(raw)
        ? ok(raw as V)
        : fail(`期望枚举 ${values.join("|")}，得到 ${String(raw)}`),
    () => ({ enum: [...values] }),
  );
}
