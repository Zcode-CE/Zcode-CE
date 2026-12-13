// Modified by ZCode: Windows 建锁权限竞争复用等待预算，Linux 区分复用的 PID。
import { ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE } from "../errors.js";
import { mkdir, readFile, readdir, rmdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createLockInstanceObserver, type ObserveLockInstance } from "./lockInstanceObserver.js";

const MAX_LOCK_METADATA_CLOCK_SKEW_MS = 5 * 60_000;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isPermissionError(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM";
}

interface FileLockMetadata {
  createdAt: number | null;
  pid: number | null;
  startTicks?: number;
}

// 崩溃重启后同一 PID 可能已属于其他进程。/proc 的第 22 个字段为启动时刻，
// 进程名可含空格或右括号；取不到时保留仅凭 PID 判断的旧语义。
async function readLinuxStartTicks(pid: number): Promise<number | undefined> {
  const record = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined);
  if (!record) return undefined;
  const end = record.lastIndexOf(")");
  if (end < 0) return undefined;
  const ticks = Number(record.slice(end + 2).split(" ", 20)[19]);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : undefined;
}

let ownStartTicks: Promise<number | undefined> | undefined;

function parseLockTimestamp(value: unknown, observedAt: number): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= observedAt + MAX_LOCK_METADATA_CLOCK_SKEW_MS
    ? value
    : null;
}

function parseLockMetadata(raw: string, observedAt: number): FileLockMetadata {
  try {
    const parsed = JSON.parse(raw) as { createdAt?: unknown; pid?: unknown; startTicks?: unknown };
    return {
      startTicks:
        typeof parsed.startTicks === "number" &&
        Number.isSafeInteger(parsed.startTicks) &&
        parsed.startTicks >= 0
          ? parsed.startTicks
          : undefined,
      // 非有限、负数或明显未来的 createdAt 会让 ownerless 锁永久达不到 stale。
      // 元数据非法时交给调用方回退到同样受校验的文件 mtime。
      createdAt: parseLockTimestamp(parsed.createdAt, observedAt),
      // 0、负数、小数或非有限 PID 传给 process.kill 后可能被误判为活进程，
      // 导致损坏锁永久无法回收。只有操作系统可用的正安全整数才具有 owner 语义。
      pid:
        typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : null,
    };
  } catch {
    return { createdAt: null, pid: null };
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return getErrorCode(error) !== "ESRCH";
  }
}

interface LockRemovalAttempt {
  removed: boolean;
  error?: unknown;
}

async function isOwnerFileReclaimable(
  ownerFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
): Promise<boolean> {
  const observedAt = Date.now();
  const raw = await readFile(ownerFile, "utf-8");
  const metadata = parseLockMetadata(raw, observedAt);
  if (metadata.pid !== null) {
    if (!isProcessAlive(metadata.pid)) return true;
    if (metadata.startTicks === undefined || process.platform !== "linux") return false;
    const ticks = await readLinuxStartTicks(metadata.pid);
    return ticks !== undefined && ticks !== metadata.startTicks;
  }

  let createdAt = metadata.createdAt;
  if (createdAt === null) {
    const ownerStat = await stat(ownerFile);
    createdAt =
      parseLockTimestamp(ownerStat.mtimeMs, observedAt) ??
      observeLockInstance(ownerFile, ownerStat, observedAt);
  }
  return observedAt - createdAt >= ownerlessGraceMs;
}

async function removeAbandonedLock(
  lockFile: string,
  ownerlessGraceMs: number,
  observeLockInstance: ObserveLockInstance,
): Promise<LockRemovalAttempt> {
  try {
    const lockStat = await stat(lockFile);
    if (lockStat.isDirectory()) {
      const entries = await readdir(lockFile);
      const owners = entries.filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (owners.length === 1) {
        const ownerFile = join(lockFile, owners[0]!);
        if (!(await isOwnerFileReclaimable(ownerFile, ownerlessGraceMs, observeLockInstance))) {
          return { removed: false };
        }

        // 按唯一 owner 文件删除相当于所有权校验。旧锁目录被替换后，新 owner 的
        // 文件名不同，当前 rm 不会命中新锁；随后 rmdir 也会因目录非空而拒绝删除。
        await rm(ownerFile, { force: true });
        await rmdir(lockFile);
        return { removed: true };
      }

      const observedAt = Date.now();
      const directoryTimestamp =
        parseLockTimestamp(lockStat.mtimeMs, observedAt) ??
        observeLockInstance(lockFile, lockStat, observedAt);
      if (observedAt - directoryTimestamp < ownerlessGraceMs) {
        return { removed: false };
      }
      for (const owner of owners) {
        if (
          !(await isOwnerFileReclaimable(
            join(lockFile, owner),
            ownerlessGraceMs,
            observeLockInstance,
          ))
        ) {
          return { removed: false };
        }
      }

      // mkdir 成功后、owner 文件落盘前崩溃会留下空目录；损坏目录也可能
      // 包含多个 owner。只清理 stale 时观察到的条目，后来 owner 新增会让 rmdir 失败。
      await Promise.all(entries.map((entry) => rm(join(lockFile, entry), { force: true })));
      await rmdir(lockFile);
      return { removed: true };
    }

    const raw = await readFile(lockFile, "utf-8");
    if (!(await isOwnerFileReclaimable(lockFile, ownerlessGraceMs, observeLockInstance))) {
      return { removed: false };
    }

    // 兼容升级前遗留的单文件锁。新实现创建的是非空目录，旧路径删除无法移除新 owner。
    if ((await readFile(lockFile, "utf-8")) !== raw) {
      return { removed: false };
    }
    await rm(lockFile, { force: true });
    return { removed: true };
  } catch (error) {
    if (getErrorCode(error) === "ENOENT" || getErrorCode(error) === "ENOTEMPTY") {
      return { removed: false };
    }
    return { removed: false, error };
  }
}

function createFileLockTimeoutError(
  filePath: string,
  lockFile: string,
  waitedMs: number,
  cause?: unknown,
): NodeJS.ErrnoException {
  const error = new Error(
    `Timed out after ${waitedMs}ms waiting for the ZCode file lock: ${lockFile}`,
  ) as NodeJS.ErrnoException & { cause?: unknown };
  error.code = ZCODE_FILE_LOCK_TIMEOUT_ERROR_CODE;
  error.path = filePath;
  error.syscall = "mkdir";
  error.cause = cause;
  return error;
}

export async function acquireFileLock(
  filePath: string,
  retryDelaysMs: readonly number[],
  ownerlessGraceMs: number,
  maxWaitMs: number,
): Promise<() => Promise<void>> {
  const lockFile = `${filePath}.lock`;
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const ownerFile = join(lockFile, `owner-${token}.json`);
  const payload = `${JSON.stringify({
    pid: process.pid,
    startTicks:
      process.platform === "linux"
        ? await (ownStartTicks ??= readLinuxStartTicks(process.pid))
        : undefined,
    createdAt: Date.now(),
    token,
  })}\n`;
  const startedAt = Date.now();
  const effectiveOwnerlessGraceMs = Math.min(
    Math.max(ownerlessGraceMs, 0),
    Math.max(Math.floor(maxWaitMs / 2), 0),
  );
  const observeLockInstance = createLockInstanceObserver();
  let lastRemovalError: unknown;

  for (let attempt = 0; ; attempt += 1) {
    let createdLock = false;
    try {
      await mkdir(lockFile);
      createdLock = true;
      const createdLockStat = await stat(lockFile);
      await writeFile(ownerFile, payload, { encoding: "utf-8", flag: "wx" });
      const currentLockStat = await stat(lockFile);
      const currentOwners = (await readdir(lockFile)).filter(
        (entry) => entry.startsWith("owner-") && entry.endsWith(".json"),
      );
      if (
        currentLockStat.dev !== createdLockStat.dev ||
        currentLockStat.ino !== createdLockStat.ino ||
        currentOwners.length !== 1 ||
        currentOwners[0] !== `owner-${token}.json`
      ) {
        throw Object.assign(new Error("ZCode file lock ownership changed during acquire"), {
          code: "EEXIST",
        });
      }
      return async () => {
        // 只删除本 writer 的唯一 owner 文件；锁已被接管时不会碰到后来 writer 的 token。
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {
          // best-effort cleanup
        });
      };
    } catch (error) {
      if (createdLock) {
        await rm(ownerFile, { force: true }).catch(() => {});
        await rmdir(lockFile).catch(() => {});
      }
      const code = getErrorCode(error);
      // Windows 的目录删除尚未完成时，mkdir 可能暂报权限错误。
      // 这不能证明原锁失效，也不能把登记 owner 时的真实权限错误当作竞争。
      const pendingDelete = !createdLock && process.platform === "win32" && isPermissionError(code);
      if (!pendingDelete && code !== "EEXIST" && !(createdLock && code === "ENOENT")) {
        throw error;
      }

      // 等待时间不代表当前锁的年龄。到期后禁止再回收，避免误删后来写入方的新锁。
      if (!pendingDelete && Date.now() - startedAt < maxWaitMs) {
        const removal = await removeAbandonedLock(
          lockFile,
          effectiveOwnerlessGraceMs,
          observeLockInstance,
        );
        if (removal.removed) continue;
        if (removal.error) lastRemovalError = removal.error;
      }

      const elapsedMs = Date.now() - startedAt;
      const remainingMs = maxWaitMs - elapsedMs;
      if (retryDelaysMs.length === 0 || remainingMs <= 0) {
        if (pendingDelete) throw error;
        if (isPermissionError(getErrorCode(lastRemovalError))) throw lastRemovalError;
        throw createFileLockTimeoutError(filePath, lockFile, elapsedMs, lastRemovalError ?? error);
      }

      const retryDelayMs =
        retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? remainingMs;
      await sleep(Math.min(retryDelayMs, remainingMs));
    }
  }
}
