// store：本地文件 blob/日志/快照存储。禁止业务规则进存储层。
// 跨边界输入（落盘文件）一律运行时解析校验。
import { mkdir, readFile, writeFile, appendFile, access, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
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
} from "@aircreach/air-reel-domain";

const ioErr = <T>(e: unknown): Result<T> =>
  (e as NodeJS.ErrnoException)?.code === "ENOENT"
    ? err({ kind: "not-found", message: e instanceof Error ? e.message : String(e) })
    : err({ kind: "io", message: e instanceof Error ? e.message : String(e) });

/** 写工具幂等记录：同键同请求返回原结果，同键异请求冲突（service 层判定）。 */
export interface IdempotencyRecord {
  readonly key: string;
  readonly requestHash: string;
  readonly result: JsonValue;
}
export type JobStatus = "running" | "succeeded" | "failed" | "cancelled";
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

export class FileStore {
  readonly root: string;
  constructor(root: string) {
    // 绝对化：concat 清单等子进程按相对路径解析会串位（验收实测坑）
    this.root = resolve(root);
  }

  private projectDir(id: ProjectId): string {
    return join(this.root, "projects", id);
  }
  async init(): Promise<void> {
    await mkdir(join(this.root, "blobs"), { recursive: true });
    await mkdir(join(this.root, "cache"), { recursive: true });
    await mkdir(join(this.root, "projects"), { recursive: true });
  }
  async createProject(meta: ProjectMeta): Promise<Result<void>> {
    try {
      await mkdir(this.projectDir(meta.id), { recursive: true });
      await writeFile(join(this.projectDir(meta.id), "meta.json"), JSON.stringify(meta, null, 2));
      await writeFile(join(this.projectDir(meta.id), "log.jsonl"), "");
      await writeFile(join(this.projectDir(meta.id), "proposals.json"), "[]");
      await writeFile(join(this.projectDir(meta.id), "assets.json"), "[]");
      await writeFile(join(this.projectDir(meta.id), "idempotency.json"), "[]");
      await writeFile(join(this.projectDir(meta.id), "jobs.json"), "[]");
      await writeFile(join(this.projectDir(meta.id), "ledger.jsonl"), "");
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
      return projectMetaSchema.parse(raw);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readLog(id: ProjectId): Promise<Result<readonly Command[]>> {
    try {
      const text = await readFile(join(this.projectDir(id), "log.jsonl"), "utf8");
      const commands: Command[] = [];
      for (const line of text.split("\n").filter((l) => l.trim() !== "")) {
        const parsed = commandSchema.parse(JSON.parse(line) as unknown);
        if (!parsed.ok) return parsed;
        commands.push(parsed.value);
      }
      return ok(commands);
    } catch (e) {
      return ioErr(e);
    }
  }
  async appendCommand(id: ProjectId, command: Command): Promise<Result<void>> {
    try {
      await appendFile(join(this.projectDir(id), "log.jsonl"), `${JSON.stringify(command)}\n`);
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async writeSnapshot(id: ProjectId, snapshot: JsonValue): Promise<Result<void>> {
    try {
      await writeFile(join(this.projectDir(id), "snapshot.json"), JSON.stringify(snapshot, null, 2));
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
      await writeFile(join(this.projectDir(id), "proposals.json"), JSON.stringify(proposals, null, 2));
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
      await writeFile(join(this.projectDir(id), "assets.json"), JSON.stringify(assets, null, 2));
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
      // 文件缺失视为空登记表（新建项目由 createProject 初始化；此处容忍手工建的目录）
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok([]);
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
      await writeFile(join(this.projectDir(id), "idempotency.json"), JSON.stringify(records, null, 2));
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
      const statuses: readonly string[] = ["running", "succeeded", "failed", "cancelled"];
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
      await writeFile(join(this.projectDir(id), "jobs.json"), JSON.stringify(jobs, null, 2));
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  /** 成本账本追加写（ADR-013）：只追加不改写，审计可回放。 */
  async appendLedger(id: ProjectId, entry: LedgerEntry): Promise<Result<void>> {
    try {
      await appendFile(join(this.projectDir(id), "ledger.jsonl"), `${JSON.stringify(entry)}\n`);
      return ok(undefined);
    } catch (e) {
      return ioErr(e);
    }
  }
  async readLedger(id: ProjectId): Promise<Result<readonly LedgerEntry[]>> {
    try {
      const text = await readFile(join(this.projectDir(id), "ledger.jsonl"), "utf8");
      const entries: LedgerEntry[] = [];
      for (const line of text.split("\n").filter((l) => l.trim() !== "")) {
        const parsed = parseLedgerEntry(JSON.parse(line) as unknown);
        if (!parsed.ok) return parsed;
        entries.push(parsed.value);
      }
      return ok(entries);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return ok([]);
      return ioErr(e);
    }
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
      await writeFile(
        join(this.projectDir(id), "fulfillments.json"),
        JSON.stringify(records, null, 2),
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
  /** 内容寻址写入：同内容同哈希，天然去重。 */
  async putBlob(bytes: Uint8Array): Promise<Result<AssetHash>> {
    const hash = hashBytes(bytes);
    try {
      await writeFile(join(this.root, "blobs", hash), bytes);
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
  async cacheGet(cacheKey: AssetHash): Promise<JsonValue | null> {
    try {
      return JSON.parse(await readFile(join(this.root, "cache", `${cacheKey}.json`), "utf8")) as JsonValue;
    } catch {
      return null;
    }
  }
  async cachePut(cacheKey: AssetHash, value: JsonValue): Promise<void> {
    await writeFile(join(this.root, "cache", `${cacheKey}.json`), JSON.stringify(value));
  }
}
