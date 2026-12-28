// store：本地文件 blob/日志/快照存储。禁止业务规则进存储层。
// 跨边界输入（落盘文件）一律运行时解析校验。
// 完整性：JSON 登记表/blob/cache/snapshot 一律原子写（同目录 tmp +
// fsync + rename），崩溃不留半截文件；JSONL 只追加并 fsync。
import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  err,
  hashBytes,
  ok,
  type AssetHash,
  type JsonValue,
  type ProjectId,
  type Result,
} from "@aircreach/air-reel-core";
import {
  assetSchema,
  commandSchema,
  parseLedgerEntry,
  projectMetaSchema,
  type Asset,
  type Command,
  type LedgerEntry,
  type ProjectMeta,
  type Proposal,
  parseProposal,
  parseFulfillmentRecord,
  type FulfillmentRecord,
  bibleHash,
  parseContinuityCheck,
  parseSeriesBible,
  parseTakeSet,
  type ContinuityCheck,
  type SeriesBible,
  type TakeSet,
} from "@aircreach/air-reel-domain";
import { DEFAULT_LOCK_TIMEOUT_MS, withProjectWriteLock } from "./lock.js";

/** 动作缓存信封版本：形状变更 bump，旧缓存自动 miss 重跑。 */
export const CACHE_SCHEMA_VERSION = 1;

const ioErr = <T>(e: unknown): Result<T> =>
  (e as NodeJS.ErrnoException)?.code === "ENOENT"
    ? err({ kind: "not-found", message: e instanceof Error ? e.message : String(e) })
    : err({ kind: "io", message: e instanceof Error ? e.message : String(e) });

/**
 * 原子写：同目录 tmp 文件写满 + fsync 后 rename 覆盖，再 fsync 目录。
 * 同目录保证 rename 同文件系统原子；读者永远只看到旧版或新版全文。
 */
async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(tmp, "wx");
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
    const dir = await open(dirname(path), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch (e) {
    await unlink(tmp).catch(() => undefined);
    throw e;
  }
}

/**
 * JSONL 追加写 + fsync。追加前做尾行恢复：崩溃半写的尾行（JSON 解析
 * 失败、从未被确认落盘）截断后追加，否则半行与新行并成中段损坏；
 * 尾行是完整 JSON 只是缺换行则补换行保留。读侧容忍见 readJsonl。
 */
async function appendLine(path: string, line: string): Promise<void> {
  let prefix = "";
  try {
    const existing = await readFile(path, "utf8");
    if (existing !== "" && !existing.endsWith("\n")) {
      const tailStart = existing.lastIndexOf("\n") + 1;
      const tail = existing.slice(tailStart);
      try {
        JSON.parse(tail) as unknown;
        prefix = "\n";
      } catch {
        const handle = await open(path, "r+");
        try {
          await handle.truncate(Buffer.byteLength(existing.slice(0, tailStart), "utf8"));
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const handle = await open(path, "a");
  try {
    await handle.writeFile(`${prefix}${line}`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** 写工具幂等记录：同键同请求返回原结果，同键异请求冲突（service 层判定）。 */
export interface IdempotencyRecord {
  readonly key: string;
  readonly requestHash: string;
  readonly result: JsonValue;
}
/**
 * qa-failed：渲染完成、产物保留，但 QA 判定不通过——与 succeeded 区分，
 * 状态如实呈现，不把 QA 失败冒充成功（产物路径仍可读）。
 */
export type JobStatus = "running" | "succeeded" | "qa-failed" | "failed" | "cancelled";
export interface JobProgress {
  readonly done: number;
  readonly total: number;
  readonly current: string;
}
export interface JobRecord {
  readonly id: string;
  readonly kind: "render" | "recipe";
  readonly status: JobStatus;
  readonly progress?: JobProgress;
  readonly variant?: string;
  readonly providerId?: string;
  readonly proposalId?: string;
  readonly stage?: string;
  readonly outputPath?: string;
  readonly detail?: string;
  readonly qaPass?: boolean;
  readonly qaVerdicts?: JsonValue;
  readonly finalHash?: string;
  readonly durationTicks?: number;
  readonly executed?: readonly string[];
  readonly cached?: readonly string[];
}

export interface FileStoreOptions {
  /** 项目写锁等待超时（毫秒）；缺省 DEFAULT_LOCK_TIMEOUT_MS。 */
  readonly lockTimeoutMs?: number;
}

export class FileStore {
  readonly root: string;
  private readonly lockTimeoutMs: number;
  constructor(root: string, options: FileStoreOptions = {}) {
    // 绝对化：concat 清单等子进程按相对路径解析会串位（验收实测坑）
    this.root = resolve(root);
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }

  private projectDir(id: ProjectId): string {
    return join(this.root, "projects", id);
  }
  /**
   * 项目级写锁入口：bus 公开写方法与 service 写工具共用同一把锁，
   * 同一 async 上下文重入不重复加锁（见 lock.ts 分层说明）。
   */
  withProjectLock<T>(
    id: ProjectId,
    fn: () => Promise<Result<T>>,
  ): Promise<Result<T>> {
    return withProjectWriteLock(this.root, id, this.lockTimeoutMs, fn);
  }
  async init(): Promise<void> {
    await mkdir(join(this.root, "blobs"), { recursive: true });
    await mkdir(join(this.root, "cache"), { recursive: true });
    await mkdir(join(this.root, "projects"), { recursive: true });
    await mkdir(join(this.root, "locks"), { recursive: true });
  }
  async createProject(meta: ProjectMeta): Promise<Result<void>> {
    try {
      await mkdir(this.projectDir(meta.id), { recursive: true });
      // meta.json 是项目存在标记：已存在即拒绝覆盖（防重复创建清掉日志）。
      if (await this.projectExists(meta.id)) {
        return err({ kind: "conflict", message: `项目已存在: ${meta.id}` });
      }
      const dir = this.projectDir(meta.id);
      await writeAtomic(join(dir, "log.jsonl"), "");
      await writeAtomic(join(dir, "proposals.json"), "[]");
      await writeAtomic(join(dir, "assets.json"), "[]");
      await writeAtomic(join(dir, "idempotency.json"), "[]");
      await writeAtomic(join(dir, "jobs.json"), "[]");
      await writeAtomic(join(dir, "fulfillments.json"), "[]");
      await writeAtomic(join(dir, "takes.json"), "[]");
      await writeAtomic(join(dir, "continuity.json"), "[]");
      await writeAtomic(join(dir, "ledger.jsonl"), "");
      // meta 最后落盘作提交标记：中途崩溃的半成品目录可重新初始化。
      await writeAtomic(join(dir, "meta.json"), JSON.stringify(meta, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async projectExists(id: ProjectId): Promise<boolean> {
    try {
      await access(join(this.projectDir(id), "meta.json"));
      return true;
    } catch {
      return false;
    }
  }
  async readMeta(id: ProjectId): Promise<Result<ProjectMeta>> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.projectDir(id), "meta.json"), "utf8"));
      const parsed = projectMetaSchema.parse(raw);
      if (!parsed.ok) return parsed;
      if (parsed.value.id !== id) {
        return err({
          kind: "validation",
          message: `meta.id ${parsed.value.id} 与项目目录 ${id} 不一致`,
        });
      }
      return parsed;
    } catch (e) {
      return ioErr(e);
    }
  }
  /**
   * JSONL 读取：尾行 JSON 解析失败视为崩溃半写，忽略该行；
   * 其余行解析失败、或任一行（含尾行）形状校验失败，一律 err。
   * 半写只可能发生在追加写的尾部，中段损坏是真损坏，不容忍。
   */
  private async readJsonl<T>(
    id: ProjectId,
    file: string,
    parse: (raw: unknown) => Result<T>,
  ): Promise<Result<readonly T[]>> {
    try {
      const text = await readFile(join(this.projectDir(id), file), "utf8");
      const lines = text.split("\n").filter((l) => l.trim() !== "");
      const out: T[] = [];
      for (const [index, line] of lines.entries()) {
        let raw: unknown;
        try {
          raw = JSON.parse(line) as unknown;
        } catch (e) {
          if (index === lines.length - 1) break;
          return err({
            kind: "validation",
            message: `${file} 第 ${index + 1} 行 JSON 损坏: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
        const parsed = parse(raw);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return ok(out);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readLog(id: ProjectId): Promise<Result<readonly Command[]>> {
    return this.readJsonl(id, "log.jsonl", (raw) => commandSchema.parse(raw));
  }
  async appendCommand(id: ProjectId, command: Command): Promise<Result<void>> {
    try {
      await appendLine(join(this.projectDir(id), "log.jsonl"), `${JSON.stringify(command)}\n`);
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async writeSnapshot(id: ProjectId, snapshot: JsonValue): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "snapshot.json"), JSON.stringify(snapshot, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readProposals(id: ProjectId): Promise<Result<readonly Proposal[]>> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.projectDir(id), "proposals.json"), "utf8"));
      if (!Array.isArray(raw)) return err({ kind: "validation", message: "proposals.json 必须是数组" });
      const out: Proposal[] = [];
      for (const item of raw) {
        const parsed = parseProposal(item);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return ok(out);
    } catch (e) {
      return ioErr(e);
    }
  }
  async writeProposals(id: ProjectId, proposals: readonly Proposal[]): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "proposals.json"), JSON.stringify(proposals, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readAssets(id: ProjectId): Promise<Result<readonly Asset[]>> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.projectDir(id), "assets.json"), "utf8"));
      if (!Array.isArray(raw)) return err({ kind: "validation", message: "assets.json 必须是数组" });
      const out: Asset[] = [];
      for (const item of raw) {
        const parsed = assetSchema.parse(item);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return ok(out);
    } catch (e) {
      return ioErr(e);
    }
  }
  async writeAssets(id: ProjectId, assets: readonly Asset[]): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "assets.json"), JSON.stringify(assets, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  private async readJsonArray(id: ProjectId, file: string): Promise<Result<readonly unknown[]>> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.projectDir(id), file), "utf8"));
      if (!Array.isArray(raw)) return err({ kind: "validation", message: `${file} 必须是数组` });
      return ok(raw);
    } catch (e) {
      // 登记表由 createProject 初始化；缺文件是损坏/未初始化，直接 err
      // （零兼容：不容忍手工目录，旧数据重建）。
      return ioErr(e);
    }
  }
  async readIdempotency(id: ProjectId): Promise<Result<readonly IdempotencyRecord[]>> {
    const raw = await this.readJsonArray(id, "idempotency.json");
    if (!raw.ok) return raw;
    const out: IdempotencyRecord[] = [];
    for (const item of raw.value) {
      const r = item as Record<string, unknown>;
      if (typeof r["key"] !== "string" || typeof r["requestHash"] !== "string" || !("result" in r)) {
        return err({ kind: "validation", message: "idempotency.json 记录形状不合法" });
      }
      out.push({ key: r["key"], requestHash: r["requestHash"], result: r["result"] as JsonValue });
    }
    return ok(out);
  }
  async writeIdempotency(id: ProjectId, records: readonly IdempotencyRecord[]): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "idempotency.json"), JSON.stringify(records, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readJobs(id: ProjectId): Promise<Result<readonly JobRecord[]>> {
    const raw = await this.readJsonArray(id, "jobs.json");
    if (!raw.ok) return raw;
    const out: JobRecord[] = [];
    for (const item of raw.value) {
      const r = item as Record<string, unknown>;
      const statuses: readonly string[] = ["running", "succeeded", "qa-failed", "failed", "cancelled"];
      if (
        typeof r["id"] !== "string" ||
        (r["kind"] !== "render" && r["kind"] !== "recipe") ||
        !statuses.includes(r["status"] as string)
      ) {
        return err({ kind: "validation", message: "jobs.json 记录形状不合法" });
      }
      out.push(item as JobRecord);
    }
    return ok(out);
  }
  async writeJobs(id: ProjectId, jobs: readonly JobRecord[]): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "jobs.json"), JSON.stringify(jobs, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  /** 成本账本追加写（ADR-013）：只追加不改写，审计可回放。 */
  async appendLedger(id: ProjectId, entry: LedgerEntry): Promise<Result<void>> {
    try {
      await appendLine(join(this.projectDir(id), "ledger.jsonl"), `${JSON.stringify(entry)}\n`);
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readLedger(id: ProjectId): Promise<Result<readonly LedgerEntry[]>> {
    // 缺文件 err（零兼容，见 readJsonArray）；尾行半写容忍见 readJsonl。
    return this.readJsonl(id, "ledger.jsonl", parseLedgerEntry);
  }
  /** 生成履约单登记表（生产状态，ADR-015）：读回逐条运行时校验。 */
  async readFulfillments(id: ProjectId): Promise<Result<readonly FulfillmentRecord[]>> {
    const raw = await this.readJsonArray(id, "fulfillments.json");
    if (!raw.ok) return raw;
    const out: FulfillmentRecord[] = [];
    for (const item of raw.value) {
      const parsed = parseFulfillmentRecord(item);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok(out);
  }
  async writeFulfillments(
    id: ProjectId,
    records: readonly FulfillmentRecord[],
  ): Promise<Result<void>> {
    try {
      await writeAtomic(
        join(this.projectDir(id), "fulfillments.json"),
        JSON.stringify(records, null, 2),
      );
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }

  /** 系列圣经注册表（跨项目，docs/10）：root/bibles.json 全版本保留。 */
  async readBibles(): Promise<Result<readonly SeriesBible[]>> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.root, "bibles.json"), "utf8"));
      if (!Array.isArray(raw)) return err({ kind: "validation", message: "bibles.json 必须是数组" });
      const out: SeriesBible[] = [];
      for (const item of raw) {
        const parsed = parseSeriesBible(item);
        if (!parsed.ok) return parsed;
        out.push(parsed.value);
      }
      return ok(out);
    } catch (e) {
      // 注册表不存在 = 尚无圣经（空注册表是合法初始态，非旧数据兼容）。
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok([]);
      return ioErr(e);
    }
  }
  /**
   * 登记圣经版本：同 id 同 version 同内容幂等返回；同 version 异内容
   * 冲突（版本身份不可偷换）；新 version 必须大于既有最大版。
   */
  async putBible(bible: SeriesBible): Promise<Result<{ bible: SeriesBible; created: boolean }>> {
    const existing = await this.readBibles();
    if (!existing.ok) return existing;
    const sameId = existing.value.filter((b) => b.id === bible.id);
    const sameVersion = sameId.find((b) => b.version === bible.version);
    if (sameVersion) {
      return bibleHash(sameVersion) === bibleHash(bible)
        ? ok({ bible: sameVersion, created: false })
        : err({ kind: "conflict", message: `圣经 ${bible.id} v${bible.version} 已登记不同内容（版本不可偷换，递增 version）` });
    }
    const maxVersion = Math.max(0, ...sameId.map((b) => b.version));
    if (bible.version < maxVersion) {
      return err({ kind: "conflict", message: `圣经 ${bible.id} 已有 v${maxVersion}，新版 version 必须递增（得到 v${bible.version}）` });
    }
    try {
      await mkdir(this.root, { recursive: true });
      await writeAtomic(
        join(this.root, "bibles.json"),
        JSON.stringify([...existing.value, bible], null, 2),
      );
      return ok({ bible, created: true });
    } catch (e) {
      return ioErr(e);
    }
  }
  async readTakeSets(id: ProjectId): Promise<Result<readonly TakeSet[]>> {
    const raw = await this.readJsonArray(id, "takes.json");
    if (!raw.ok) return raw;
    const out: TakeSet[] = [];
    for (const item of raw.value) {
      const parsed = parseTakeSet(item);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok(out);
  }
  async writeTakeSets(id: ProjectId, sets: readonly TakeSet[]): Promise<Result<void>> {
    try {
      await writeAtomic(join(this.projectDir(id), "takes.json"), JSON.stringify(sets, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readContinuityChecks(id: ProjectId): Promise<Result<readonly ContinuityCheck[]>> {
    const raw = await this.readJsonArray(id, "continuity.json");
    if (!raw.ok) return raw;
    const out: ContinuityCheck[] = [];
    for (const item of raw.value) {
      const parsed = parseContinuityCheck(item);
      if (!parsed.ok) return parsed;
      out.push(parsed.value);
    }
    return ok(out);
  }
  async writeContinuityChecks(
    id: ProjectId,
    checks: readonly ContinuityCheck[],
  ): Promise<Result<void>> {
    try {
      await writeAtomic(
        join(this.projectDir(id), "continuity.json"),
        JSON.stringify(checks, null, 2),
      );
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async listProjects(): Promise<Result<readonly string[]>> {
    try {
      const names = await readdir(join(this.root, "projects"));
      const out: string[] = [];
      for (const name of names.sort()) {
        try {
          await access(join(this.root, "projects", name, "meta.json"));
          out.push(name);
        } catch {
          // 非项目目录跳过
        }
      }
      return ok(out);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok([]);
      return ioErr(e);
    }
  }
  projectPath(id: ProjectId): string {
    return this.projectDir(id);
  }
  /** 内容寻址写入：同内容同哈希，天然去重；已存在跳过重写。 */
  async putBlob(bytes: Uint8Array): Promise<Result<AssetHash>> {
    const hash = hashBytes(bytes);
    try {
      try {
        await access(this.blobPath(hash));
        return ok(hash);
      } catch {
        // 不存在才写（原子写：并发同内容写互不撕裂）
      }
      await writeAtomic(this.blobPath(hash), bytes);
      return ok(hash);
    } catch (e) {
      return ioErr(e);
    }
  }
  blobPath(hash: AssetHash): string {
    return join(this.root, "blobs", hash);
  }
  async readBlob(hash: AssetHash): Promise<Result<Uint8Array>> {
    try {
      return ok(await readFile(this.blobPath(hash)));
    } catch (e) {
      return ioErr(e);
    }
  }
  /**
   * 动作缓存信封：{schemaVersion, value}。无版本/版本不符/形状不合
   * 一律 miss（零兼容：旧裸值缓存直接作废重跑，不假成功）。
   * value 的动作级形状由 runner 消费处再校验（store 不懂业务）。
   */
  async cacheGet(cacheKey: AssetHash): Promise<JsonValue | null> {
    try {
      const raw: unknown = JSON.parse(
        await readFile(join(this.root, "cache", `${cacheKey}.json`), "utf8"),
      );
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
      const envelope = raw as Record<string, unknown>;
      if (envelope["schemaVersion"] !== CACHE_SCHEMA_VERSION) return null;
      if (!("value" in envelope)) return null;
      return envelope["value"] as JsonValue;
    } catch {
      return null;
    }
  }
  async cachePut(cacheKey: AssetHash, value: JsonValue): Promise<void> {
    await writeAtomic(
      join(this.root, "cache", `${cacheKey}.json`),
      JSON.stringify({ schemaVersion: CACHE_SCHEMA_VERSION, value }),
    );
  }
}
