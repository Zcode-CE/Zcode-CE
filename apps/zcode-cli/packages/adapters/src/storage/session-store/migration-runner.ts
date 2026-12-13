// Modified by ZCode: 自上游 zai-org/ZCode v3.18.2 (fec97590, Apache-2.0) 并入本波数据完整性与
// 内容块顺序修复（会话行逐行降级 / blockIndex / 迁移 0023–0026 / schema_too_new 守卫）。
import {
  assertSchemaNotTooNew,
  classifyDatabaseStartupError,
  databaseMigrationIdSchema,
  databaseStartupErrorDetails,
  SqliteSchemaTooNewError,
  type DatabaseMigrationFacts,
} from "@zcode/shared";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteSessionMigrationError } from "./errors.js";
import {
  backupSessionDatabaseBeforeMigration,
  type SessionDatabaseBackupOutcome,
} from "./migration-backup.js";
import { SQLITE_MIGRATIONS } from "./migrations.js";
import type { SchemaMigrationRow } from "./rows.js";

const SCHEMA_MIGRATION_LEDGER_TABLE = "schema_migration";
const KNOWN_MIGRATION_IDS = SQLITE_MIGRATIONS.map((migration) => migration.id);
const MIGRATION_PLAN = SQLITE_MIGRATIONS.map((migration, completed) => ({
  migration,
  completed,
  checksum: createHash("sha256").update(migration.sql.trim()).digest("hex"),
}));

export const DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS = 5_000;

const SQLITE_BUSY = 5;
const WAL_RETRY_INITIAL_DELAY_MS = 10;
const WAL_RETRY_MAX_DELAY_MS = 200;
const waitBuffer = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

export type SqliteMigrationPhase =
  | "checking"
  | "waiting_for_lock"
  | "migrating"
  | "committing"
  | "ready"
  | "failed";

export interface SqliteMigrationProgress {
  phase: SqliteMigrationPhase;
  migration?: DatabaseMigrationFacts;
  elapsedMs: number;
  migrationId?: string;
  completed?: number;
  total?: number;
  errorCode?: string;
  sqliteCode?: number;
  systemCode?: string;
}

export interface SqliteSessionMigrationRunOptions {
  /** 备份根目录；生产用 `~/.zcode/backup`，测试与桌面 Host 可覆盖。 */
  backupRootDir?: string;
  /** 成功或内存库的通知；备份失败直接走启动错误通道。 */
  onBackupOutcome?: (outcome: SessionDatabaseBackupOutcome) => void;
}

export interface AsyncSqliteMigrationOptions extends SqliteSessionMigrationRunOptions {
  lockWaitTimeoutMs?: number;
  onProgress?: (progress: SqliteMigrationProgress) => Promise<void>;
}

const DEFAULT_SQLITE_MIGRATION_WAIT_MS = 60 * 60_000;
const ASYNC_NATIVE_BUSY_TIMEOUT_MS = 25;
type MigrationStep = SqliteMigrationProgress | { delayMs: number };

export function runSqliteSessionMigrations(
  db: DatabaseSync,
  dbPath: string,
  lockTimeoutMs = DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS,
  runOptions: SqliteSessionMigrationRunOptions = {},
): void {
  for (const step of migrationSteps(db, dbPath, lockTimeoutMs, runOptions)) {
    if ("delayMs" in step) waitSync(step.delayMs);
  }
}

export async function runSqliteSessionMigrationsAsync(
  db: DatabaseSync,
  dbPath: string,
  options: AsyncSqliteMigrationOptions = {},
): Promise<void> {
  // 同步 SQLite 仅短暂等待一次；真正的启动等待让出事件循环，通知可以先 flush。
  // 业务连接不能继承升级的一小时等待预算。迁移结束（含失败）恢复原有 5 秒策略。
  db.exec(`pragma busy_timeout = ${ASYNC_NATIVE_BUSY_TIMEOUT_MS}`);
  const steps = migrationSteps(
    db,
    dbPath,
    options.lockWaitTimeoutMs ?? DEFAULT_SQLITE_MIGRATION_WAIT_MS,
    options,
  );
  let cleanupError: unknown;
  try {
    for (const step of steps) {
      if ("delayMs" in step)
        await new Promise<void>((resolve) => setTimeout(resolve, step.delayMs));
      else if (step.phase === "failed") {
        try {
          await options.onProgress?.(step);
        } catch {
          /* 错误通知失败不能覆盖原数据库异常。 */
        }
      } else await options.onProgress?.(step);
    }
  } finally {
    // 通知传输失败也会关闭 generator 的事务，不能将半迁移连接交给业务。
    try {
      steps.return();
      db.exec(`pragma busy_timeout = ${DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS}`);
    } catch (error) {
      cleanupError = error;
    }
  }
  // 仅在迁移成功后传播清理异常，不能覆盖原始的备份、SQL 或通知错误。
  if (cleanupError) throw cleanupError;
}

function* migrationSteps(
  db: DatabaseSync,
  dbPath: string,
  lockTimeoutMs: number,
  runOptions: SqliteSessionMigrationRunOptions,
): Generator<MigrationStep, void> {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, lockTimeoutMs);
  let migrationFacts: DatabaseMigrationFacts | undefined;
  const progress = (phase: SqliteMigrationPhase): SqliteMigrationProgress => ({
    phase,
    elapsedMs: Date.now() - startedAt,
    ...(migrationFacts ? { migration: { ...migrationFacts } } : {}),
  });
  let transactionStarted = false;
  function* acquire(operation: () => void): Generator<MigrationStep, void> {
    // 每个拿锁阶段独立报告：预检前的未知等待不能吞掉确认迁移后的等待。
    let waitingReported = false;
    let retryDelayMs = WAL_RETRY_INITIAL_DELAY_MS;
    while (true) {
      try {
        operation();
        return;
      } catch (error) {
        // SQLITE_LOCKED 常指同连接/共享缓存冲突；只重试外部写者竞争的 SQLITE_BUSY。
        if (!isSqliteBusyError(error)) throw error;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw lockTimeoutError(error, dbPath);
        if (!waitingReported) {
          waitingReported = true;
          yield progress("waiting_for_lock");
        }
        yield { delayMs: Math.min(remainingMs, retryDelayMs) };
        retryDelayMs = Math.min(WAL_RETRY_MAX_DELAY_MS, retryDelayMs * 2);
      }
    }
  }
  try {
    yield progress("checking");
    db.exec("pragma foreign_keys = on");
    // 设置 WAL 会持久改写库头，先用只读事务拒绝未来版本。预检不授予写权限。
    yield* acquire(() => {
      db.exec("begin");
      try {
        migrationFacts = {
          kind: inspectMigrationPlan(db, dbPath).kind,
          executedCount: 0,
          committedCount: 0,
        };
      } finally {
        db.exec("rollback");
      }
    });
    yield* acquire(() => {
      const current = readJournalMode(db);
      if (current === "wal" || isMemoryJournalMode(dbPath, current)) return;
      const mode = readJournalMode(db, true);
      if (mode !== "wal" && !isMemoryJournalMode(dbPath, mode)) {
        throw new SqliteSessionMigrationError(
          `SQLite refused WAL journal mode for ${dbPath}; received ${mode}`,
          { dbPath, kind: "sql_failed" },
        );
      }
    });
    yield progress("checking");
    // 预检后其他窗口可能完成升级或提交新数据。必须以写锁内的账本决定是否备份、执行哪些项。
    yield* acquire(() => db.exec("begin immediate"));
    transactionStarted = true;
    const plan = inspectMigrationPlan(db, dbPath);
    if (migrationFacts) {
      if (plan.kind !== "none") migrationFacts.kind = plan.kind;
      const baseline = plan.hasLedger
        ? db.prepare("SELECT id FROM schema_migration ORDER BY id DESC LIMIT 1").get()
        : undefined;
      migrationFacts.lastAppliedMigrationId = baseline
        ? databaseMigrationIdSchema.safeParse(baseline.id).data
        : null;
    }
    if (plan.kind === "upgrade") {
      const outcome = backupSessionDatabaseBeforeMigration(db, runOptions.backupRootDir);
      try {
        runOptions.onBackupOutcome?.(outcome);
      } catch {
        /* 日志/面板通道的问题不是数据库问题。 */
      }
    }
    if (!plan.hasLedger)
      db.exec(`create table schema_migration (
        id text primary key, checksum text not null, app_version text, time_applied integer not null
      )`);
    for (const { migration, completed, checksum } of plan.pending) {
      try {
        yield {
          ...progress("migrating"),
          migrationId: migration.id,
          completed,
          total: SQLITE_MIGRATIONS.length,
        };
        // 已发布的非幂等 DDL 只能靠 apply 做到可重入：改写 SQL 会改 checksum（共用账本）。
        if (migration.apply) migration.apply(db);
        else db.exec(migration.sql);
        if (migrationFacts) migrationFacts.executedCount++;
        db.prepare(
          "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
        ).run(migration.id, checksum, migration.appVersion, Date.now());
      } catch (error) {
        throw normalizeMigrationError(error, dbPath, migration.id);
      }
    }
    yield progress("committing");
    db.exec("commit");
    transactionStarted = false;
    if (migrationFacts) migrationFacts.committedCount = migrationFacts.executedCount;
    yield progress("ready");
  } catch (error) {
    // 先回滚，再通知失败；通知不能让业务看到仍在事务内的 failed。
    if (transactionStarted && db.isTransaction) {
      try {
        db.exec("rollback");
      } catch {
        /* 关闭连接时恢复，保留原始异常。 */
      }
    }
    transactionStarted = false;
    const normalized = normalizeMigrationError(error, dbPath);
    yield {
      ...progress("failed"),
      errorCode: normalized.kind,
      ...databaseStartupErrorDetails(normalized),
      migrationId: normalized.migrationId,
    };
    throw normalized;
  } finally {
    if (transactionStarted && db.isTransaction) {
      try {
        db.exec("rollback");
      } catch {
        /* 调用方关闭连接，保留原始异常。 */
      }
    }
  }
}

function isSqliteBusyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    (error.errcode & 0xff) === SQLITE_BUSY
  );
}

function isMemoryJournalMode(dbPath: string, journalMode: string): boolean {
  return dbPath === ":memory:" && journalMode === "memory";
}

function readJournalMode(db: DatabaseSync, enableWal = false): string {
  const row = db.prepare(enableWal ? "pragma journal_mode = wal" : "pragma journal_mode").get() as
    | Record<string, unknown>
    | undefined;
  const mode = row?.journal_mode;
  return typeof mode === "string" ? mode.toLowerCase() : "unknown";
}

function waitSync(delayMs: number): void {
  Atomics.wait(waitBuffer, 0, 0, Math.max(1, Math.ceil(delayMs)));
}

function normalizeMigrationError(
  error: unknown,
  dbPath: string,
  migrationId?: string,
): SqliteSessionMigrationError {
  if (error instanceof SqliteSessionMigrationError) return error;
  if (isSqliteBusyError(error)) return lockTimeoutError(error, dbPath, migrationId);
  return new SqliteSessionMigrationError(
    migrationId
      ? `SQLite migration ${migrationId} failed for ${dbPath}`
      : `SQLite migration initialization failed for ${dbPath}`,
    {
      cause: error,
      dbPath,
      kind: classifyDatabaseStartupError(error),
      // 版本守卫在逐条迁移之前抛错，越界的那条未知 id 只能从错误本身取，
      // 否则失败进度里不会带出「是哪条未来迁移把库升上去的」。
      migrationId:
        migrationId ?? (error instanceof SqliteSchemaTooNewError ? error.migrationId : undefined),
    },
  );
}

function lockTimeoutError(
  cause: unknown,
  dbPath: string,
  migrationId?: string,
): SqliteSessionMigrationError {
  return new SqliteSessionMigrationError(
    `Timed out waiting for SQLite migration lock at ${dbPath}`,
    { cause, dbPath, kind: "lock_timeout", migrationId },
  );
}

function ensureMigrationChecksum(
  id: string,
  applied: string,
  current: string,
  dbPath: string,
): void {
  if (applied === current) return;
  throw new SqliteSessionMigrationError(
    `SQLite migration checksum mismatch for ${id}. Historical migrations are immutable; add a new migration instead.`,
    {
      dbPath,
      kind: "checksum_mismatch",
      migrationId: id,
    },
  );
}

/** 在同一读快照中先核验完整账本再决定升级；已有业务表但没有账本的旧库同样需要备份。 */
function inspectMigrationPlan(db: DatabaseSync, dbPath: string) {
  const hasLedger = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migration'").get(),
  );
  if (hasLedger)
    assertSchemaNotTooNew(db, {
      ledgerTable: SCHEMA_MIGRATION_LEDGER_TABLE,
      knownMigrationIds: KNOWN_MIGRATION_IDS,
      dbPath,
    });
  const lookup = hasLedger
    ? db.prepare("select id, checksum from schema_migration where id = ?")
    : undefined;
  const pending = [];
  for (const step of MIGRATION_PLAN) {
    const id = step.migration.id;
    const row = lookup?.get(id) as SchemaMigrationRow | undefined;
    if (row) ensureMigrationChecksum(id, row.checksum, step.checksum, dbPath);
    else pending.push(step);
  }
  let kind: DatabaseMigrationFacts["kind"] = "none";
  if (pending.length > 0) {
    const hasDataTables = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT IN ('schema_migration', 'sqlite_sequence') LIMIT 1",
      )
      .get();
    kind = hasDataTables ? "upgrade" : "initialize";
  }
  return { kind, hasLedger, pending };
}
