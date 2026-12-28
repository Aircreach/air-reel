// schema：抽象接口与派生规则。具体实现（组合子）在 domain 边缘（docs/01）。
// 【炫技标注】Schema<T> 幻影参数把"解析后类型"绑在定义上，
// 消灭手写第二份类型与校验漂移；JSON Schema 由同一定义派生。
import type { JsonValue, Result } from "./kernel.js";

export interface Schema<T> {
  readonly parse: (raw: unknown) => Result<T>;
  readonly toJsonSchema: () => JsonValue;
}
/** 从 Schema 定义反推值类型：type X = Infer<typeof xSchema>。 */
export type Infer<S> = S extends Schema<infer T> ? T : never;

export function defineSchema<T>(
  parse: (raw: unknown) => Result<T>,
  toJsonSchema: () => JsonValue,
): Schema<T> {
  return { parse, toJsonSchema };
}
