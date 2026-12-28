// kernel：品牌类型、Result、错误分类、规范编码与内容哈希。
// 【炫技标注】品牌/幻影类型消灭 ID 串位与单位混用；判别联合 Result
// 消灭"抛裸异常跨模块"；规范编码消灭缓存键因键序/浮点漂移而误判。

declare const brand: unique symbol;
/** 品牌类型：裸 string/number 不能冒充领域标识。 */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type ProjectId = Brand<string, "ProjectId">;
export type LayerId = Brand<string, "LayerId">;
export type CommandId = Brand<string, "CommandId">;
export type ProposalId = Brand<string, "ProposalId">;
export type AssetHash = Brand<string, "AssetHash">;
export type ActionId = Brand<string, "ActionId">;
export type Seed = Brand<string, "Seed">;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

/** ID 形状谓词：与品牌 ID 同一规则，供未品牌化的标识（如 scene id）边界校验。 */
export function isIdString(raw: unknown): raw is string {
  return typeof raw === "string" && ID_PATTERN.test(raw);
}

function parseId<B extends string>(raw: unknown, what: string): Result<Brand<string, B>> {
  if (typeof raw !== "string" || !ID_PATTERN.test(raw)) {
    return err({ kind: "validation", message: `${what} 不合法: ${String(raw)}` });
  }
  return ok(raw as Brand<string, B>);
}
export const parseProjectId = (raw: unknown): Result<ProjectId> => parseId(raw, "ProjectId");
export const parseLayerId = (raw: unknown): Result<LayerId> => parseId(raw, "LayerId");
export const parseCommandId = (raw: unknown): Result<CommandId> => parseId(raw, "CommandId");
export const parseProposalId = (raw: unknown): Result<ProposalId> => parseId(raw, "ProposalId");
export const parseActionId = (raw: unknown): Result<ActionId> => parseId(raw, "ActionId");
export const parseSeed = (raw: unknown): Result<Seed> => parseId(raw, "Seed");
export function parseAssetHash(raw: unknown): Result<AssetHash> {
  if (typeof raw !== "string" || !HASH_PATTERN.test(raw)) {
    return err({ kind: "validation", message: `AssetHash 不合法: ${String(raw)}` });
  }
  return ok(raw as AssetHash);
}

/** 错误分类学：跨模块只传分类错误，不抛裸异常。 */
export type CoreError =
  | { readonly kind: "validation"; readonly message: string }
  | { readonly kind: "conflict"; readonly message: string }
  | { readonly kind: "not-found"; readonly message: string }
  | { readonly kind: "capability"; readonly message: string }
  | { readonly kind: "provider"; readonly message: string }
  | { readonly kind: "io"; readonly message: string };

export type Result<T, E = CoreError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T>(error: CoreError): Result<T> => ({ ok: false, error });

export function mapResult<T, U>(r: Result<T>, f: (v: T) => U): Result<U> {
  return r.ok ? ok(f(r.value)) : r;
}
export function flatMapResult<T, U>(r: Result<T>, f: (v: T) => Result<U>): Result<U> {
  return r.ok ? f(r.value) : r;
}
/** 穷尽断言：新增联合变体时编译器逼改所有处理点。 */
export function assertNever(x: never): never {
  throw new Error(`unreachable: ${JSON.stringify(x)}`);
}

/** 规范 JSON 值：只允许整数数值，浮点进不了规范编码（消灭哈希漂移）。 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export function isJsonValue(v: unknown): v is JsonValue {
  if (v === null || typeof v === "boolean" || typeof v === "string") return true;
  if (typeof v === "number") return Number.isInteger(v);
  if (Array.isArray(v)) return v.every(isJsonValue);
  if (typeof v === "object") return Object.values(v).every(isJsonValue);
  return false;
}

/** 规范编码：键排序、整数、Unicode NFC。内容寻址的前提（docs/03）。 */
export function canonicalEncode(v: JsonValue): string {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`规范编码拒绝非整数: ${v}`);
    return String(v);
  }
  if (typeof v === "string") return JSON.stringify(v.normalize("NFC"));
  if (Array.isArray(v)) return `[${v.map(canonicalEncode).join(",")}]`;
  const record = v as { readonly [key: string]: JsonValue };
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k.normalize("NFC"))}:${canonicalEncode(record[k] as JsonValue)}`)
    .join(",")}}`;
}

// ---- 纯 TS SHA-256（L0 零依赖零 IO，不借 node:crypto）----
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

export function sha256Hex(bytes: Uint8Array): string {
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6));
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bitLen >>> 0);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15] as number, 7) ^ rotr(w[i - 15] as number, 18) ^ ((w[i - 15] as number) >>> 3);
      const s1 = rotr(w[i - 2] as number, 17) ^ rotr(w[i - 2] as number, 19) ^ ((w[i - 2] as number) >>> 10);
      w[i] = ((w[i - 16] as number) + s0 + (w[i - 7] as number) + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + (K[i] as number) + (w[i] as number)) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = ((h[0] as number) + a) >>> 0; h[1] = ((h[1] as number) + b) >>> 0;
    h[2] = ((h[2] as number) + c) >>> 0; h[3] = ((h[3] as number) + d) >>> 0;
    h[4] = ((h[4] as number) + e) >>> 0; h[5] = ((h[5] as number) + f) >>> 0;
    h[6] = ((h[6] as number) + g) >>> 0; h[7] = ((h[7] as number) + hh) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}

const encoder = new TextEncoder();
export const hashJson = (v: JsonValue): AssetHash =>
  sha256Hex(encoder.encode(canonicalEncode(v))) as AssetHash;
export const hashBytes = (bytes: Uint8Array): AssetHash => sha256Hex(bytes) as AssetHash;

/** 确定性种子派生：子种子 = H(父种子, 路径)【消灭并行生成随机串扰】。 */
export function deriveSeed(parent: Seed, path: string): Seed {
  return sha256Hex(encoder.encode(`${parent}/${path}`)).slice(0, 32) as Seed;
}
