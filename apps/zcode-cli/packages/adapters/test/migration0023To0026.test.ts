import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CreateSessionInput, ProjectId, SessionId } from "@zcode/contracts";
import { checksum, createDatabaseAt, ledgerIds, tempDir } from "./migrationFixtures.js";
import {
  DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS,
  runSqliteSessionMigrations,
  type SqliteSessionMigrationRunOptions,
} from "../src/storage/session-store/migration-runner.js";
import { SQLITE_MIGRATIONS } from "../src/storage/session-store/migrations.js";
import { applySessionSoftDeleteOutcomeMigration } from "../src/storage/session-store/migrations/0023-session-soft-delete-outcome.js";
import { applySessionPermanentDeletionMigration } from "../src/storage/session-store/migrations/0025-session-permanent-deletion.js";
import { SESSION_DELETING_ERROR_CODE } from "../src/storage/session-store/session-deleting.js";
import {
  createSqliteSessionStore,
  SqliteSessionStore,
} from "../src/storage/session-store/sqlite-session-store.js";

/**
 * 会话库迁移 0023 起的结构、schema_too_new 守卫和删除凭据可解释错误。
 *
 * 每条用例都对应一个只会在真实用户库上暴露的失效形态：
 * ① 一条迁移写错 ⇒ 新库建不起来（启动即失败）；
 * ② 已是最新库被重复记账/重复备份 ⇒ 每次启动都写盘，多窗口互相等锁；
 * ③ 库比程序新却继续写 ⇒ 在「不理解的结构」上写坏数据（旧版最危险的失效）；
 * ④ 结构已在、账本未记账（官方开发构建或中断） ⇒ 重复 alter/建表直接失败，库打不开；
 * ⑤ 迁移快照与回退边界见 migrationBackup.test.ts；
 * ⑥ 官方正在彻底删除某会话 ⇒ 用户看到 SQLite 触发器原文 session-data.deleting。
 */

const KNOWN_MAX_ID = SQLITE_MIGRATIONS.at(-1)?.id ?? "";

function ensureParentDirectory(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true });
}

function runMigrations(dbPath: string, runOptions: SqliteSessionMigrationRunOptions = {}): void {
  ensureParentDirectory(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    runSqliteSessionMigrations(db, dbPath, DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS, runOptions);
  } finally {
    db.close();
  }
}

function withReadOnlyDatabase<T>(dbPath: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function schemaDump(db: DatabaseSync): string[] {
  return db
    .prepare("select type, name, sql from sqlite_master order by type, name")
    .all()
    .map((row) => JSON.stringify(row));
}

function readState(dbPath: string): { ledgerIds: string[]; schema: string[] } {
  return withReadOnlyDatabase(dbPath, (db) => ({
    ledgerIds: ledgerIds(db),
    schema: schemaDump(db),
  }));
}

function snapshotLedger(dbPath: string): Array<{ id: string; checksum: string }> {
  return withReadOnlyDatabase(dbPath, (db) =>
    db
      .prepare("select id, checksum from schema_migration order by id")
      .all()
      .map((row) => ({ id: String(row.id), checksum: String(row.checksum) })),
  );
}

function sessionColumns(dbPath: string): string[] {
  return withReadOnlyDatabase(dbPath, (db) =>
    db
      .prepare("pragma table_info(session)")
      .all()
      .map((row) => String(row.name)),
  );
}

function countTriggers(db: DatabaseSync, prefix: string): number {
  const row = db
    .prepare("select count(*) as n from sqlite_master where type = ? and name like ?")
    .get("trigger", `${prefix}%`) as { n?: unknown } | undefined;
  return Number(row?.n ?? 0);
}

function hasSchemaObject(db: DatabaseSync, type: string, name: string): boolean {
  return Boolean(
    db.prepare("select name from sqlite_master where type = ? and name = ?").get(type, name),
  );
}

function sessionInput(id: string): CreateSessionInput {
  return {
    id: id as SessionId,
    projectID: "project-1" as ProjectId,
    slug: id,
    directory: "/tmp/workspace",
    title: id,
    version: "0.0.0-test",
  };
}

test("① 空库从 0 连续迁到最新：软删列、删除表与 74 条触发器、父会话索引一次建齐", () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    runMigrations(dbPath, { backupRootDir });
    const ids = withReadOnlyDatabase(dbPath, (db) => ledgerIds(db));
    assert.equal(ids.at(-1), KNOWN_MAX_ID);
    assert.ok(ids.includes("0026_dwf_run_parent_session_index"));
    assert.equal(ids.length, SQLITE_MIGRATIONS.length);
    withReadOnlyDatabase(dbPath, (db) => {
      // 0025 的 74 条触发器是「官方删除中」屏障的全部内容；少一条就有一条写路径漏过。
      assert.equal(countTriggers(db, "session_purge"), 74);
      assert.ok(
        hasSchemaObject(db, "index", "dwf_run_parent_session_idx"),
        "0026 的父会话索引必须存在",
      );
      assert.ok(hasSchemaObject(db, "table", "zcode_database_identity"), "0024 的库身份表必须存在");
    });
    const columns = sessionColumns(dbPath);
    assert.ok(columns.includes("time_deleted"), "0023 的 time_deleted 必须存在");
    assert.ok(columns.includes("last_outcome"), "0023 的 last_outcome 必须存在");
    // 新库没有可丢的数据：不复制备份文件（否则每次安装都多占一份全库体积）。
    assert.equal(existsSync(backupRootDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("② 最新库再打开不改账本、不做备份", () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    runMigrations(dbPath, { backupRootDir });
    const before = snapshotLedger(dbPath);
    const outcomes: string[] = [];
    runMigrations(dbPath, {
      backupRootDir,
      onBackupOutcome: (outcome) => outcomes.push(outcome.kind),
    });
    assert.deepEqual(snapshotLedger(dbPath), before);
    // 没有待执行迁移时连备份都不做：多窗口启动不会各自复制一份多 GB 会话库。
    assert.deepEqual(outcomes, []);
    assert.equal(existsSync(backupRootDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("③ 账本里有更高未知 id ⇒ 抛 schema_too_new，且一行 DDL 都没发生", () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    // 只到 0022 的库：若守卫缺失，runner 会顺手执行后续迁移。
    createDatabaseAt(dbPath, 22);
    const injector = new DatabaseSync(dbPath);
    try {
      injector
        .prepare(
          "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
        )
        .run("0028_future_migration", "unknown-checksum", "9.9.9", Date.now());
      assert.equal(ledgerIds(injector).length, 23);
    } finally {
      injector.close();
    }
    const before = readState(dbPath);
    const originalFile = readFileSync(dbPath);
    assert.throws(
      () => runMigrations(dbPath, { backupRootDir }),
      (error: unknown) => {
        const migrationError = error as { kind?: string; migrationId?: string };
        assert.equal(migrationError.kind, "schema_too_new");
        assert.equal(migrationError.migrationId, "0028_future_migration");
        return true;
      },
    );
    // 切换到 WAL 本身也会改写数据库头，拒绝升级时连这一步都不能执行。
    assert.deepEqual(readFileSync(dbPath), originalFile);
    assert.equal(existsSync(backupRootDir), false);
    const after = readState(dbPath);
    // 账本没多一行、sqlite_master 没多一个对象：守卫 rollback 后等价于「没打开过」。
    assert.deepEqual(after.ledgerIds, before.ledgerIds);
    assert.deepEqual(after.schema, before.schema);
    assert.equal(after.ledgerIds.includes("0023_session_soft_delete_outcome"), false);
    assert.equal(sessionColumns(dbPath).includes("time_deleted"), false, "失败路径不得留下软删列");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("已记账的上游 0027 校验和与 CE 互认，不补写或备份", () => {
  const root = tempDir();
  const dbPath = join(root, "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    createDatabaseAt(dbPath, 26);
    const db = new DatabaseSync(dbPath);
    try {
      const sql = ["session", "session_purge"]
        .map((table) => `alter table ${table} add column owner_project_path text;`)
        .join("\n          ");
      db.exec(sql);
      db.prepare(
        "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
      ).run("0027_session_owner_project_path", checksum(sql), "0.17.3", Date.now());
    } finally {
      db.close();
    }
    const before = readState(dbPath);
    runMigrations(dbPath, { backupRootDir });
    assert.deepEqual(readState(dbPath), before);
    assert.equal(existsSync(backupRootDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("③b 账本里是 ≤ 本版最大 id 的未知别名（官方开发构建）⇒ 放行，不误伤", () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    createDatabaseAt(dbPath, 22);
    const injector = new DatabaseSync(dbPath);
    try {
      injector
        .prepare(
          "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
        )
        .run("0020_session_soft_delete_outcome", "alias-checksum", "0.16.9", Date.now());
    } finally {
      injector.close();
    }
    runMigrations(dbPath, { backupRootDir });
    const ids = snapshotLedger(dbPath).map((row) => row.id);
    assert.equal(ids.at(-1), KNOWN_MAX_ID);
    assert.ok(ids.includes("0020_session_soft_delete_outcome"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("④ 0023/0025 半结构（结构已在、账本未记账）⇒ apply 补齐而非报错", () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    createDatabaseAt(dbPath, 22);
    const preparer = new DatabaseSync(dbPath);
    try {
      // 模拟「结构已建、账本没记」：先执行 0023/0025 的结构，再把账本留在 0022。
      applySessionSoftDeleteOutcomeMigration(preparer);
      applySessionPermanentDeletionMigration(preparer);
    } finally {
      preparer.close();
    }
    const before = readState(dbPath);
    assert.equal(before.ledgerIds.includes("0023_session_soft_delete_outcome"), false);
    assert.ok(sessionColumns(dbPath).includes("time_deleted"), "半结构前提：列已经在了");
    const outcomes: string[] = [];
    runMigrations(dbPath, {
      backupRootDir,
      onBackupOutcome: (outcome) => outcomes.push(outcome.kind),
    });
    const after = readState(dbPath);
    assert.equal(after.ledgerIds.at(-1), KNOWN_MAX_ID);
    assert.equal(after.ledgerIds.length, SQLITE_MIGRATIONS.length);
    // 半结构库属于 upgrade：迁移前必须先留一份备份（否则「迁完才发现不对」无路可退）。
    assert.equal(outcomes[0], "created");
    withReadOnlyDatabase(dbPath, (db) => {
      assert.equal(countTriggers(db, "session_purge"), 74);
    });
    // 列只加一次：重复 alter 会抛 duplicate column name。
    const columns = sessionColumns(dbPath);
    assert.equal(columns.filter((name) => name === "time_deleted").length, 1);
    assert.equal(columns.filter((name) => name === "last_outcome").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("⑥ 官方删除凭据在库时，写入抛可解释的 SESSION_DELETING 而不是触发器原文", async () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  try {
    runMigrations(dbPath, { backupRootDir: join(root, "backup") });
    const targetSessionId = "sess_official_purging";
    const seeding = new DatabaseSync(dbPath);
    try {
      const mark = seeding.prepare(
        "insert into session_purge (session_id, root_id, operation_id, retained_artifacts, workspace_path, state) values (?, ?, ?, ?, ?, ?)",
      );
      mark.run(targetSessionId, targetSessionId, "op-1", "[]", root, "deleting");
      mark.run("deleted", "deleted", "op-2", "[]", root, "deleted");
      seeding.exec(`create trigger another_guard before insert on session when new.id='other'
        begin select raise(abort, 'other session-data.deleting-hint'); end`);
    } finally {
      seeding.close();
    }
    const store = createSqliteSessionStore({ dbPath, backupRootDir: join(root, "backup") });
    try {
      const deletionError = (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal("code" in error && error.code, SESSION_DELETING_ERROR_CODE);
        assert.equal("reasonCode" in error && error.reasonCode, SESSION_DELETING_ERROR_CODE);
        assert.match(error.message, /new session/i);
        assert.doesNotMatch(error.message, /session-data\.deleting/);
        assert.ok(error.cause instanceof Error && error.cause.message === "session-data.deleting");
        return true;
      };
      for (const id of [targetSessionId, "deleted"]) {
        await assert.rejects(() => store.createSession(sessionInput(id)), deletionError);
        assert.equal(await store.getSession(id as SessionId), null);
      }
      // 工作流追加事件用 INSERT … RETURNING 取回序号；跨会话产物引用也会触发 0025。
      const journal = store.workflowJournalStore();
      const runId = "run-unrelated";
      journal.createRun({ runId, status: "running", caps: { maxConcurrency: 1 }, spentTokens: 0 });
      assert.throws(
        () =>
          journal.appendEvent(runId, {
            type: "log",
            message: `zcode-artifact://${targetSessionId}/output`,
          }),
        deletionError,
      );
      assert.deepEqual(journal.listEvents(runId), []);
      assert.equal(journal.appendEvent(runId, { type: "log", message: "ok" }).sequence, 0);
      // 其他触发器恰好含相近字样，不能谎报删除。
      await assert.rejects(() => store.createSession(sessionInput("other")), {
        code: "ERR_SQLITE_ERROR",
        message: "other session-data.deleting-hint",
      });
      const created = await store.createSession(sessionInput("sess_unrelated"));
      assert.equal(created.id, "sess_unrelated");
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("⑦ 异步启动路径（openStartup，Desktop Host/CLI 带进度）同样迁到最新并报告 ready", async () => {
  const root = tempDir();
  const dbPath = join(root, "cli", "db", "db.sqlite");
  const backupRootDir = join(root, "backup");
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
    const phases: string[] = [];
    const store = await SqliteSessionStore.openStartup(
      { dbPath, backupRootDir },
      { onProgress: async (progress) => void phases.push(progress.phase) },
    );
    try {
      assert.equal(store.debugMigrationIds().at(-1), KNOWN_MAX_ID);
    } finally {
      store.close();
    }
    assert.equal(phases.at(-1), "ready");
    assert.ok(phases.includes("migrating"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
