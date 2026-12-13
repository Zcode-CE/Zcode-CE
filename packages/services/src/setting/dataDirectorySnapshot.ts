/**
 * 离线迁移契约：调用方停写 → 只读扫描 .zcode/v2 → 排他写入空暂存目录 → 复核源清单。
 * 源尚未创建等同空目录；不迁移顶层启动设置及其同族、锁、写入临时文件与活动诊断日志。
 * 凭据与私有密钥按原字节复制。SQLite 仅在暂存区合入已提交的 WAL，验完整性后可脱离副文件读取。
 * 链接、特殊文件、冲突、撕裂、业务数据变化或 I/O 失败均中止。调用方负责清理、密钥验证与发布。
 */
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import type * as Sqlite from "node:sqlite";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0");
const PROVIDER_CACHE = join("runtime", "provider");
const DATA_FILE = /^(tasks-index\.sqlite|credential-secret|credential-source|credentials\.json)$/;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function excluded(parent: string, name: string): boolean {
  if (name.endsWith(".lock")) return true;
  if (!parent) {
    // Main 停写业务后仍可能写日志，日志轮转与建锁不影响业务快照。
    return (
      name === "logs" ||
      name === "perf" ||
      name === "locks" ||
      name === "bots-runtime-locks" ||
      name === "credentials.json.keyring" ||
      name === "setting.json" ||
      name.startsWith("setting.json.") ||
      /^\.?(setting\.json|credentials\.json|credential-secret|credential-source)\..+\.tmp$/.test(
        name,
      )
    );
  }
  if (parent === "crash" && name === "live") return true;
  return (
    (parent === PROVIDER_CACHE || parent.startsWith(PROVIDER_CACHE + sep)) &&
    /^\.?zcode-builtin(?:-refresh)?\.json\..+\.tmp$/.test(name)
  );
}

export async function inspectDataPath(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertUnchanged(before: BigIntStats | undefined, now: BigIntStats): void {
  // 目录按身份与子项清单复核，不能把排除项的增删所改变的目录时间戳算作业务写入。
  if (
    !before ||
    before.dev !== now.dev ||
    before.ino !== now.ino ||
    before.birthtimeNs !== now.birthtimeNs ||
    before.mode !== now.mode ||
    (now.isFile() &&
      (before.size !== now.size ||
        before.mtimeNs !== now.mtimeNs ||
        before.ctimeNs !== now.ctimeNs))
  ) {
    throw new Error("Data changed during snapshot");
  }
}

function assertDirectory(info: BigIntStats): void {
  if (info.isSymbolicLink()) throw new Error("Cannot snapshot a symbolic link");
  if (!info.isDirectory()) throw new Error("Expected a data directory");
}

export function containsDataPath(root: string, child: string): boolean {
  const path = relative(root, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/** 文件同步不包含所在目录的目录项。Windows 的 Node 无法按目录句柄执行 fsync。 */
export async function syncDataDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = await open(path, READ_FLAGS | constants.O_DIRECTORY);
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function scan(
  root: string,
  visit: (path: string, info: BigIntStats) => void,
  mode: "source" | "verify-stage" = "source",
  parent = "",
): Promise<void> {
  const dir = join(root, parent);
  const key = pathKey(parent);
  for (const name of await readdir(dir)) {
    if (mode === "source" && excluded(key, pathKey(name))) continue;
    const path = join(parent, name);
    const file = await lstat(join(root, path), { bigint: true });
    if (file.isSymbolicLink()) throw new Error("Cannot snapshot a symbolic link");
    if (!file.isFile() && (!file.isDirectory() || DATA_FILE.test(pathKey(path)))) {
      throw new Error("Expected a regular file in the data directory");
    }
    visit(path, file);
    if (file.isDirectory()) await scan(root, visit, mode, path);
  }
  // 复核暂存区时自底向上同步，不能在子文件创建前就刷目录，也不应触碰源目录。
  if (mode === "verify-stage") await syncDataDirectory(dir);
}

async function readFully(file: FileHandle, buffer: Buffer, length: number, position: number) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("Source data changed during snapshot");
    offset += bytesRead;
  }
}

async function copyRegular(from: string, to: string, info: BigIntStats, buffer: Buffer) {
  const input = await open(from, READ_FLAGS);
  try {
    assertUnchanged(info, await input.stat({ bigint: true }));
    const output = await open(to, "wx", 0o600 | Number(info.mode & 0o100n));
    let sqlite = false;
    let written: BigIntStats;
    try {
      const size = Number(info.size);
      for (let offset = 0; offset < size; offset += buffer.length) {
        const length = Math.min(buffer.length, size - offset);
        await readFully(input, buffer, length, offset);
        if (!offset && length >= SQLITE_HEADER.length) {
          sqlite = buffer.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER);
        }
        await output.writeFile(buffer.subarray(0, length));
      }
      if (!sqlite && process.platform !== "win32" && !(info.mode & 0o200n)) {
        await output.chmod(Number(info.mode & 0o700n));
      }
      // 主库还要合并 WAL，最终在封库后同步。
      if (!sqlite) await output.sync();
      written = await output.stat({ bigint: true });
      if (written.size !== info.size) throw new Error("Incomplete snapshot file");
    } finally {
      await output.close();
    }
    // Windows 可能直到最后一个写句柄关闭才更新时间，不能把自己的关闭误判为外部修改。
    if (process.platform === "win32") {
      const closed = await lstat(to, { bigint: true });
      if (!closed.isFile() || closed.ino !== written.ino || closed.size !== written.size) {
        throw new Error("Staging file changed during snapshot");
      }
      written = closed;
    }
    return { sqlite, written };
  } finally {
    await input.close();
  }
}

async function checkWal(path: string, size: number, log: number, pageSize: number) {
  // SQLite 恢复会无声丢弃校验失败的尾帧；仅检查合入后的主库会把丢掉新提交的旧库判为完整。
  const frameSize = 24 + pageSize;
  const end = 32 + log * frameSize;
  if (log <= 0 || size < end || (size - end) % frameSize) throw new Error("Incomplete SQLite WAL");
  if (size === end) return;

  // RESTART 后 WAL 原地循环复用，下一帧若属于旧一代（两段 salt 均已变化），不能误判为撕裂。
  const file = await open(path, READ_FLAGS);
  try {
    const header = Buffer.allocUnsafe(24);
    await readFully(file, header, 24, 0);
    const salt1 = header.readUInt32BE(16);
    const salt2 = header.readUInt32BE(20);
    await readFully(file, header, 24, end);
    if (salt1 === header.readUInt32BE(8) || salt2 === header.readUInt32BE(12)) {
      throw new Error("Unverified SQLite WAL tail");
    }
  } finally {
    await file.close();
  }
}

async function sealDatabase(path: string, main: BigIntStats, wal?: BigIntStats): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const file = await inspectDataPath(path + suffix);
    if (suffix === "-wal" && wal && file) assertUnchanged(wal, file);
    else if (file || (suffix === "-wal" && wal)) throw new Error("Conflicting SQLite sidecar");
  }
  assertUnchanged(main, await lstat(path, { bigint: true }));
  // 即使 readOnly 连接也可能在源目录创建 WAL/SHM。只让 SQLite 打开排他创建的副本，
  // 重建 WAL 索引并在副本上完成检查点，无须第二份整库或对源库执行 checkpoint。
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof Sqlite;
  const db = new DatabaseSync(path);
  try {
    const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    if (Number(main.size) % pageSize !== 0) throw new Error("Incomplete SQLite page");
    if (wal) {
      const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      if (row?.busy !== 0 || typeof row.log !== "number" || row.log !== row.checkpointed) {
        throw new Error("Incomplete SQLite WAL checkpoint");
      }
      await checkWal(`${path}-wal`, Number(wal.size), row.log, pageSize);
    }
    if (
      db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete" ||
      db.prepare("PRAGMA page_count").get()?.page_count === 0 ||
      db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok"
    ) {
      throw new Error("SQLite integrity check failed");
    }
  } finally {
    db.close();
  }
}

interface SnapshotEntry {
  path: string;
  info: BigIntStats;
  staged?: BigIntStats;
}

export async function snapshotDataDirectory(sourceDir: string, stagingDir: string): Promise<void> {
  const stage = await lstat(stagingDir, { bigint: true });
  assertDirectory(stage);
  if ((await readdir(stagingDir)).length)
    throw new Error("Snapshot staging directory must be empty");
  const source = await inspectDataPath(sourceDir);
  if (!source) return;
  assertDirectory(source);
  const from = await realpath(sourceDir);
  const to = await realpath(stagingDir);
  if (containsDataPath(from, to) || containsDataPath(to, from))
    throw new Error("Snapshot directories overlap");

  assertUnchanged(source, await lstat(from, { bigint: true }));
  assertUnchanged(stage, await lstat(to, { bigint: true }));
  const entries = new Map<string, SnapshotEntry>();
  await scan(from, (path, info) => {
    const key = pathKey(path);
    if (entries.has(key)) throw new Error("Conflicting data directory entries");
    entries.set(key, { path, info });
  });

  // 主文件在同名前缀的副文件之前处理；只有实际的 SQLite 库才接管这些副文件。
  const databases = new Set<string>();
  let buffer: Buffer | undefined;
  let stagedCount = 0;
  for (const key of [...entries.keys()].sort()) {
    const entry = entries.get(key)!;
    const { path, info } = entry;
    const target = join(to, path);
    const main = key.replace(/-(wal|shm|journal)$/, "");
    if (main !== key) {
      if (databases.has(main)) continue;
      if (/\.(sqlite3?|db)$/i.test(main)) throw new Error("SQLite sidecar has no valid database");
    }
    stagedCount++;
    if (info.isDirectory()) {
      await mkdir(target, { mode: 0o700 });
      entry.staged = await lstat(target, { bigint: true });
      assertDirectory(entry.staged);
      continue;
    }
    buffer ??= Buffer.allocUnsafe(128 * 1024);
    const { sqlite, written } = await copyRegular(join(from, path), target, info, buffer);
    entry.staged = written;
    if (sqlite) {
      databases.add(key);
      const wal = entries.get(`${key}-wal`);
      const shm = entries.get(`${key}-shm`);
      const journal = entries.get(`${key}-journal`);
      if (wal?.info.isDirectory() || shm?.info.isDirectory() || journal?.info.isDirectory()) {
        throw new Error("Invalid SQLite sidecar");
      }
      // 热回滚日志可能还引用源目录中的多库事务，不能忽略或在迁移时替源库执行恢复。
      if (journal?.info.size) {
        const file = await open(join(from, journal.path), READ_FLAGS);
        try {
          assertUnchanged(journal.info, await file.stat({ bigint: true }));
          await readFully(file, buffer, 1, 0);
          // PERSIST 提交后保留文件但将日志头清零。
          if (buffer[0]) throw new Error("Unresolved SQLite rollback journal");
        } finally {
          await file.close();
        }
      }
      const walCopy = wal?.info.size
        ? await copyRegular(join(from, wal.path), `${target}-wal`, wal.info, buffer)
        : undefined;
      await sealDatabase(target, written, walCopy?.written);
      // WAL 合入后的最终主库和权限才是要发布的快照；Windows 同步要求可写句柄。
      const sealed = await open(target, process.platform === "win32" ? "r+" : READ_FLAGS);
      try {
        const current = await sealed.stat({ bigint: true });
        if (current.dev !== written.dev || current.ino !== written.ino || !current.isFile()) {
          throw new Error("SQLite snapshot changed during verification");
        }
        if (process.platform !== "win32" && !(info.mode & 0o200n)) {
          await sealed.chmod(Number(info.mode & 0o700n));
          entry.staged = await sealed.stat({ bigint: true });
        } else {
          entry.staged = current;
        }
        await sealed.sync();
      } finally {
        await sealed.close();
      }
    } else if (key === "tasks-index.sqlite") {
      throw new Error("Invalid SQLite task database");
    }
  }

  assertUnchanged(stage, await lstat(to, { bigint: true }));
  await scan(
    to,
    (path, info) => {
      assertUnchanged(entries.get(pathKey(path))?.staged, info);
      stagedCount--;
    },
    "verify-stage",
  );
  if (stagedCount) throw new Error("Staging directory changed during snapshot");
  assertUnchanged(source, await lstat(from, { bigint: true }));
  await scan(from, (path, info) => {
    const key = pathKey(path);
    assertUnchanged(entries.get(key)?.info, info);
    entries.delete(key);
  });
  if (entries.size) throw new Error("Source data changed during snapshot");
}
