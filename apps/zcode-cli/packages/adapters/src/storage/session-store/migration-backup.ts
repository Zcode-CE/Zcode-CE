// 整链事务能回滚失败的迁移；迁移成功后若需回到旧版，只能另行核验、隔离恢复升级前快照。
import { classifyDatabaseStartupError, readMigrationLedgerIds, ZCODE_VERSION } from "@zcode/shared";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { SqliteSessionMigrationError } from "./errors.js";

export const SESSION_DATABASE_BACKUP_RETENTION = 2;
export const DEFAULT_SESSION_DATABASE_BACKUP_ROOT = join(homedir(), ".zcode", "backup");

const BACKUP_FILE_NAME = "db.sqlite";
const BACKUP_MANIFEST_NAME = "manifest.json";
const BACKUP_MANIFEST_SCHEMA_VERSION = 1;
const HASH_BUFFER_SIZE = 128 * 1024;

export type SessionDatabaseBackupOutcome =
  | { kind: "created"; directory: string; bytes: number }
  | { kind: "skipped"; reason: "memory_database" };

const manifestSchema = z.strictObject({
  schemaVersion: z.literal(BACKUP_MANIFEST_SCHEMA_VERSION),
  tool: z.literal("zcode-ce"),
  toolVersion: z.string().min(1),
  reason: z.literal("pre_migration"),
  createdAt: z.iso.datetime(),
  databaseLabel: z.string().min(1),
  databasePath: z.string().refine(isAbsolute),
  databaseBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  migrations: z.array(z.string().min(1)),
});
type SessionDatabaseBackupManifest = z.infer<typeof manifestSchema>;

/** 调用方已持有 BEGIN IMMEDIATE，且尚未执行任何 DDL 或写入。 */
export function backupSessionDatabaseBeforeMigration(
  db: DatabaseSync,
  backupRootDir = DEFAULT_SESSION_DATABASE_BACKUP_ROOT,
): SessionDatabaseBackupOutcome {
  const dbPath = db.location();
  if (!dbPath) return { kind: "skipped", reason: "memory_database" };
  const databaseLabel = resolveBackupLabel(dbPath);
  const createdAt = new Date().toISOString();
  const timestamp = createdAt.replace(/[:.]/g, "-");
  const directory = join(
    backupRootDir,
    `${databaseLabel}-${timestamp}-${randomUUID().slice(0, 8)}`,
  );
  const backupPath = join(directory, BACKUP_FILE_NAME);
  let created = false;
  try {
    mkdirSync(backupRootDir, { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    created = true;
    writeFileSync(backupPath, "", { flag: "wx", mode: 0o600 });
    // 长读事务可使 checkpoint 返回 busy，单拷主文件即便 quick_check 通过也可能丢掉已提交的会话。
    // VACUUM 不能在事务内执行；另一只读连接看到的正是写锁保护的迁移起点（含 WAL）。
    const source = new DatabaseSync(dbPath, { readOnly: true });
    try {
      source.prepare("vacuum into ?").run(backupPath);
    } finally {
      source.close();
    }
    const bytes = statSync(backupPath).size;
    if (bytes === 0) throw new Error(`Session database backup is empty: ${backupPath}`);
    const migrations = verifyBackupDatabase(backupPath);
    const manifest: SessionDatabaseBackupManifest = {
      schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
      tool: "zcode-ce",
      toolVersion: ZCODE_VERSION,
      reason: "pre_migration",
      createdAt,
      databaseLabel,
      databasePath: dbPath,
      databaseBytes: bytes,
      sha256: databaseDigest(backupPath),
      migrations,
    };
    writeFileSync(join(directory, BACKUP_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    pruneSessionDatabaseBackups(backupRootDir, directory, manifest);
    return { kind: "created", directory, bytes };
  } catch (error) {
    // 启动方不一定监听备份通知，满盘也不能静默跳过并继续升级。
    if (created) removeBackupDirectory(directory);
    const kind = classifyDatabaseStartupError(error);
    throw new SqliteSessionMigrationError(
      `Failed to back up SQLite session database to ${directory}`,
      { cause: error, dbPath, kind: kind === "sql_failed" ? "io_error" : kind },
    );
  }
}

/** 只验证原始快照，不在可能混入新版 WAL 的目录直接打开 SQLite。 */
export function readSessionDatabaseBackupManifest(
  directory: string,
  expectedSource?: string,
): SessionDatabaseBackupManifest | undefined {
  try {
    const files = readdirSync(directory, { withFileTypes: true });
    if (files.length !== 2 || files.some((file) => !file.isFile())) return undefined;
    const manifest = manifestSchema.parse(
      JSON.parse(readFileSync(join(directory, BACKUP_MANIFEST_NAME), "utf8")),
    );
    // 同名不同库的快照不参与本次轮换，也不应在持锁期间额外扫描它们。
    if (expectedSource !== undefined && manifest.databasePath !== expectedSource) return undefined;
    const path = join(directory, BACKUP_FILE_NAME);
    if (statSync(path).size !== manifest.databaseBytes || databaseDigest(path) !== manifest.sha256)
      return undefined;
    return manifest;
  } catch {
    return undefined;
  }
}

function databaseDigest(path: string): string {
  // 不能为多 GB 会话库一次性分配等大的 Buffer。
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_SIZE);
  const file = openSync(path, "r");
  try {
    for (;;) {
      const count = readSync(file, buffer);
      if (count === 0) return hash.digest("hex");
      hash.update(count === buffer.length ? buffer : buffer.subarray(0, count));
    }
  } finally {
    closeSync(file);
  }
}

function verifyBackupDatabase(backupPath: string): string[] {
  const copy = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const result = copy.prepare("pragma quick_check").get()?.quick_check;
    if (result !== "ok")
      throw new Error(`Session database backup failed quick_check: ${String(result)}`);
    // 无账本但有业务表的历史库也需要先备份，不能在源库提前补一张空表。
    const hasLedger = copy
      .prepare("select 1 from sqlite_master where type='table' and name='schema_migration'")
      .get();
    return hasLedger ? readMigrationLedgerIds(copy, "schema_migration").sort() : [];
  } finally {
    copy.close();
  }
}

function pruneSessionDatabaseBackups(
  backupRootDir: string,
  currentDirectory: string,
  current: SessionDatabaseBackupManifest,
): void {
  try {
    const prefix = `${current.databaseLabel}-`;
    const candidates = readdirSync(backupRootDir, { withFileTypes: true }).filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name.startsWith(prefix) &&
        /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[0-9a-f]{8}$/.test(entry.name.slice(prefix.length)),
    );
    if (candidates.length <= SESSION_DATABASE_BACKUP_RETENTION) return;
    // 先按来源和摘要确认，再计数；不能让同名异库或半成品挤掉唯一可恢复的快照。
    let kept = 1;
    candidates.sort((a, b) => b.name.localeCompare(a.name));
    for (const candidate of candidates) {
      const directory = join(backupRootDir, candidate.name);
      if (directory === currentDirectory) continue;
      const manifest = readSessionDatabaseBackupManifest(directory, current.databasePath);
      if (manifest?.databaseLabel !== current.databaseLabel) continue;
      if (kept < SESSION_DATABASE_BACKUP_RETENTION) kept++;
      else removeBackupDirectory(directory);
    }
  } catch {
    // 清理失败只多留备份，不影响当前快照。
  }
}

function removeBackupDirectory(directory: string): void {
  try {
    rmSync(join(directory, BACKUP_MANIFEST_NAME), { force: true });
    rmSync(join(directory, BACKUP_FILE_NAME), { force: true });
    rmdirSync(directory);
  } catch {
    // 不递归删除目录中可能存在的其它文件。
  }
}

function resolveBackupLabel(dbPath: string): string {
  const scope = basename(dirname(dirname(dbPath)));
  const label =
    scope && scope !== "." && scope !== parse(dbPath).root
      ? scope
      : basename(dbPath, extname(dbPath));
  return label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "database";
}
