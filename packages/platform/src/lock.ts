// lock：项目级写锁。读-改-写（日志/提案/登记表/幂等/履约）必须串行，
// 否则并发写互相覆盖。两层：进程内 promise 队列（同进程多实例共享）+
// 跨进程 lockfile（open 'wx' 独占创建，含 pid/时间/token）。
// 锁只加一层：bus 公开写方法与 service 写工具入口都经此锁，
// 同一 async 上下文内重入（service→bus、apply→dispatch）不重复加锁；
// 渲染执行本身不持锁，只登记写持锁（job 异步体须退出重入上下文）。
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { err, type ProjectId, type Result } from "@aircreach/air-reel-core";

/** 陈旧回收门槛：锁文件 mtime 超此年龄且 pid 已不存在才回收（保守判定）。 */
export const STALE_LOCK_MS = 30_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const RETRY_MS = 25;

/** 当前 async 上下文已持有的锁键集（重入判定）。 */
const held = new AsyncLocalStorage<ReadonlySet<string>>();
/** 进程内队列：键 = store 根 + projectId，跨 FileStore 实例共享。 */
const queues = new Map<string, Promise<void>>();

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // ESRCH = 进程不存在；EPERM = 存在但无权发信号；其余保守视为存活。
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * 陈旧判定（保守）：mtime 超 STALE_LOCK_MS 且锁内 pid 可解析且已不存在
 * 才可回收。pid 解析不了（持锁者写一半）或仍存活，一律不回收——
 * 宁可等到超时报错，也不抢活锁。
 */
async function reclaimIfStale(lockPath: string): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    if (Date.now() - info.mtimeMs <= STALE_LOCK_MS) return false;
    const raw: unknown = JSON.parse(await readFile(lockPath, "utf8"));
    const pid = (raw as Record<string, unknown>)["pid"];
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
    if (pidAlive(pid)) return false;
    await unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

async function acquireLockFile(
  lockPath: string,
  timeoutMs: number,
): Promise<Result<string>> {
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  await mkdir(dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAtMs: Date.now(), token }),
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
      return { ok: true, value: token };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        return err({
          kind: "io",
          message: `项目写锁创建失败: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    if (await reclaimIfStale(lockPath)) continue;
    if (Date.now() >= deadline) {
      return err({
        kind: "conflict",
        message: `项目写锁等待超时（${timeoutMs}ms）: ${lockPath} 被其他进程持有`,
      });
    }
    await sleep(RETRY_MS);
  }
}

async function releaseLockFile(lockPath: string, token: string): Promise<void> {
  try {
    const raw: unknown = JSON.parse(await readFile(lockPath, "utf8"));
    // 只删自己的锁：若已被陈旧回收且他人重建，token 不符则不动。
    if ((raw as Record<string, unknown>)["token"] === token) await unlink(lockPath);
  } catch {
    // 锁文件已消失/不可读：释放即完成，不掩盖业务结果。
  }
}

/**
 * 在项目写锁内执行 fn。同一 async 上下文已持有该锁时直接重入执行
 * （锁只加一层，防 service→bus 死锁）；注意在持锁区内并行派生的
 * 异步体共享同一持有上下文，属同一临界区——渲染 job 这类脱离
 * 临界区的异步体必须经 runOutsideProjectLocks 退出后再自行加锁。
 */
export async function withProjectWriteLock<T>(
  root: string,
  projectId: ProjectId,
  timeoutMs: number,
  fn: () => Promise<Result<T>>,
): Promise<Result<T>> {
  const key = `${root}\n${projectId}`;
  if (held.getStore()?.has(key)) return fn();
  const previous = queues.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const mine = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.then(() => mine);
  queues.set(key, tail);
  await previous;
  const lockPath = join(root, "locks", `${projectId}.lock`);
  try {
    const acquired = await acquireLockFile(lockPath, timeoutMs);
    if (!acquired.ok) return acquired;
    try {
      const nextHeld = new Set(held.getStore() ?? []);
      nextHeld.add(key);
      return await held.run(nextHeld, fn);
    } finally {
      await releaseLockFile(lockPath, acquired.value);
    }
  } finally {
    releaseQueue();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

/** 退出全部项目锁重入上下文（渲染 job 异步体专用：其登记写须真加锁）。 */
export function runOutsideProjectLocks<T>(fn: () => T): T {
  return held.run(new Set(), fn);
}
