import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { classifyDatabaseStartupError, type DatabaseMigrationFacts } from "@zcode/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { OffPeakTaskRepo } from "../src/session/offPeakTaskRepo.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";
import { prepareTasksIndexStorage } from "../src/session/tasksDatabase/startup.js";
import { admissionsId, installOfficialTaskGroupAdmissions } from "./taskGroupAdmissionsFixture.js";

/** 任务索引和会话库使用不同账本，启动前分别拒绝无法识别的高版本。 */

function tempDatabasePath(): { root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-tasks-schema-"));
  return { root, dbPath: join(root, "tasks-index.sqlite") };
}

function ledgerIds(db: DatabaseSync): string[] {
  return db
    .prepare("select id from tasks_schema_migration order by id")
    .all()
    .map((row) => String(row.id));
}

function schemaDump(db: DatabaseSync): string[] {
  return db
    .prepare("select type, name, sql from sqlite_master order by type, name")
    .all()
    .map((row) => JSON.stringify(row));
}

function withDatabase<T>(dbPath: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function migrate(dbPath: string): void {
  withDatabase(dbPath, (db) => {
    db.exec("pragma foreign_keys = on");
    runTasksDatabaseMigrations(db);
  });
}

function insertLedgerRow(dbPath: string, id: string): void {
  withDatabase(dbPath, (db) => {
    db.prepare(
      "insert into tasks_schema_migration (id, checksum, time_applied) values (?, ?, ?)",
    ).run(id, "unknown-checksum", Date.now());
  });
}

test("⑤ 任务索引账本出现更高未知 id ⇒ 抛 schema_too_new，且不执行任何版本 SQL", () => {
  const { root, dbPath } = tempDatabasePath();
  try {
    migrate(dbPath);
    insertLedgerRow(dbPath, "0006_task_groups");
    const before = withDatabase(dbPath, (db) => ({
      ids: ledgerIds(db),
      schema: schemaDump(db),
    }));
    assert.equal(before.ids.length, 6);
    assert.throws(
      () => migrate(dbPath),
      (error: unknown) => {
        const migrationError = error as { kind?: string; migrationId?: string };
        assert.equal(migrationError.kind, "schema_too_new");
        assert.equal(migrationError.migrationId, "0006_task_groups");
        return true;
      },
    );
    const after = withDatabase(dbPath, (db) => ({
      ids: ledgerIds(db),
      schema: schemaDump(db),
    }));
    assert.deepEqual(after.ids, before.ids);
    assert.deepEqual(after.schema, before.schema);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("⑤b 任务索引账本里是 ≤ 本版最大 id 的未知别名 ⇒ 放行，不误伤", () => {
  const { root, dbPath } = tempDatabasePath();
  try {
    migrate(dbPath);
    insertLedgerRow(dbPath, "0004_workspace_registry_alias");
    // 不抛错即通过：官方开发构建留下的别名行不能触发「库比程序新」。
    migrate(dbPath);
    const ids = withDatabase(dbPath, (db) => ledgerIds(db));
    assert.ok(ids.includes("0005_workspace_registry_active_session_count"));
    assert.ok(ids.includes("0004_workspace_registry_alias"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const kind of ["schema_too_new", "checksum_mismatch", "corrupt"] as const) {
  test(`任务索引启动预检失败 ${kind} 不先改写 DELETE 模式的库头`, async (t) => {
    const { root, dbPath } = tempDatabasePath();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    migrate(dbPath);
    if (kind === "schema_too_new") {
      insertLedgerRow(dbPath, "0006_task_groups");
    } else if (kind === "checksum_mismatch") {
      withDatabase(dbPath, (db) => db.exec("update tasks_schema_migration set checksum='invalid'"));
    } else {
      // 保留合法库头，只破坏账本的 B 树页；若先切 WAL，SQLite 能改写库头才报错。
      const offset = withDatabase(dbPath, (db) => {
        // 空主键索引可以独立回答所有按 ID 查询，损坏的表页却会在第一次 INSERT 时出错。
        db.exec("delete from tasks_schema_migration");
        const page = db
          .prepare("select rootpage from sqlite_master where name='tasks_schema_migration'")
          .get();
        const pageSize = db.prepare("pragma page_size").get()?.page_size;
        return (Number(page?.rootpage) - 1) * Number(pageSize);
      });
      const bytes = readFileSync(dbPath);
      bytes.writeUInt8(0, offset);
      writeFileSync(dbPath, bytes);
    }
    const before = readFileSync(dbPath);
    await assert.rejects(
      () => prepareTasksIndexStorage(dbPath, () => {}),
      (error: unknown) => {
        assert.equal(classifyDatabaseStartupError(error), kind);
        if (kind === "schema_too_new") {
          assert.ok(error instanceof Error && "migrationId" in error);
          assert.equal(error.migrationId, "0006_task_groups");
        }
        return true;
      },
    );
    assert.deepEqual(readFileSync(dbPath), before);
  });
}

test("预检后另一写入方升级任务索引，锁内仍拒绝未知版本", async (t) => {
  const { root, dbPath } = tempDatabasePath();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await prepareTasksIndexStorage(dbPath, () => {});
  await assert.rejects(
    () =>
      prepareTasksIndexStorage(dbPath, (phase, migration) => {
        if (phase === "checking" && migration) insertLedgerRow(dbPath, "0006_task_groups");
      }),
    { kind: "schema_too_new", migrationId: "0006_task_groups" },
  );
});

const incompatibleAdmissions = [
  [
    "校验和错误",
    `UPDATE tasks_schema_migration SET checksum = 'changed' WHERE id = '${admissionsId}'`,
  ],
  ["缺表", "DROP TABLE task_group_admissions"],
  ["额外列", "ALTER TABLE task_group_admissions ADD COLUMN extra TEXT"],
  ["缺少创建回执", "ALTER TABLE task_group_admissions DROP COLUMN creation_id"],
  ["异名列", "ALTER TABLE task_group_admissions RENAME COLUMN user_organized TO organized"],
  [
    "主键顺序不符",
    `DROP TABLE task_group_admissions;
     CREATE TABLE task_group_admissions (
       workspace_key TEXT NOT NULL, task_id TEXT NOT NULL, system_kind TEXT,
       user_organized INTEGER NOT NULL DEFAULT 0, creation_id TEXT,
       PRIMARY KEY(task_id, workspace_key))`,
  ],
  [
    "整理标记缺省值不符",
    `DROP TABLE task_group_admissions;
     CREATE TABLE task_group_admissions (
       workspace_key TEXT NOT NULL, task_id TEXT NOT NULL, system_kind TEXT,
       user_organized INTEGER NOT NULL DEFAULT 1, creation_id TEXT,
       PRIMARY KEY(workspace_key, task_id))`,
  ],
  [
    "不是独立表",
    `CREATE TRIGGER admissions_side_effect AFTER INSERT ON task_group_admissions
      BEGIN UPDATE tasks SET pinned = 0; END`,
  ],
] as const;

for (const [label, change] of incompatibleAdmissions) {
  test(`官方 0006 ${label}：不切 WAL，也不在锁内按已经迁移处理`, async (t) => {
    const { root, dbPath } = tempDatabasePath();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    migrate(dbPath);
    withDatabase(dbPath, (db) => {
      installOfficialTaskGroupAdmissions(db);
      db.exec(change);
    });
    const before = readFileSync(dbPath);
    const error = { kind: "checksum_mismatch", migrationId: admissionsId };
    await assert.rejects(
      prepareTasksIndexStorage(dbPath, () => {}),
      error,
    );
    assert.throws(() => migrate(dbPath), error);
    assert.deepEqual(readFileSync(dbPath), before);
  });
}

for (const id of ["0006_a", "0006_task_groups", "0007_task_permanent_deletion", "0008_future"]) {
  test(`与官方 0006 并存的 ${id} 仍阻止启动和 Repo 接管`, async (t) => {
    const { root, dbPath } = tempDatabasePath();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    await prepareTasksIndexStorage(dbPath, () => {});
    withDatabase(dbPath, (db) => {
      installOfficialTaskGroupAdmissions(db);
      db.exec("PRAGMA journal_mode = DELETE");
    });
    insertLedgerRow(dbPath, id);
    const before = readFileSync(dbPath);
    const error = { kind: "schema_too_new", migrationId: id };
    await assert.rejects(
      prepareTasksIndexStorage(dbPath, () => {}),
      error,
    );
    for (const Repo of [TaskIndexRepo, AutomationRepo, OffPeakTaskRepo]) {
      const repo = new Repo(dbPath);
      t.after(() => repo.close());
      await assert.rejects(repo.ensureReady(), error);
    }
    assert.deepEqual(readFileSync(dbPath), before);
  });
}

for (const [label, change] of incompatibleAdmissions.slice(0, 3)) {
  test(`预检通过后官方 0006 ${label}：写锁内拒绝待执行的 CE 迁移`, async (t) => {
    const { root, dbPath } = tempDatabasePath();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    migrate(dbPath);
    withDatabase(dbPath, (db) => {
      installOfficialTaskGroupAdmissions(db);
      db.exec(`DELETE FROM tasks_schema_migration WHERE id LIKE '0005_%';
               ALTER TABLE workspace_registry DROP COLUMN active_session_count`);
    });
    await assert.rejects(
      prepareTasksIndexStorage(dbPath, (phase, migration) => {
        if (phase === "checking" && migration) withDatabase(dbPath, (db) => db.exec(change));
      }),
      { kind: "checksum_mismatch", migrationId: admissionsId },
    );
    withDatabase(dbPath, (db) => {
      assert.equal(ledgerIds(db).includes("0005_workspace_registry_active_session_count"), false);
      assert.equal(
        db
          .prepare(
            "SELECT 1 FROM pragma_table_info('workspace_registry') WHERE name='active_session_count'",
          )
          .get(),
        undefined,
      );
    });
  });
}

test("启动迁移后、维护前换入不兼容账本：不能复用路径标记", async (t) => {
  const { root, dbPath } = tempDatabasePath();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  migrate(dbPath);
  withDatabase(dbPath, installOfficialTaskGroupAdmissions);
  await assert.rejects(
    prepareTasksIndexStorage(dbPath, (phase) => {
      if (phase === "maintaining") insertLedgerRow(dbPath, "0006_a");
    }),
    { kind: "schema_too_new", migrationId: "0006_a" },
  );
});

test("预检失败后回滚和关闭也失败，仍返回账本版本错误", async (t) => {
  const { root, dbPath } = tempDatabasePath();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  migrate(dbPath);
  insertLedgerRow(dbPath, "0006_task_groups");
  const { exec, close } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "ROLLBACK") throw new Error("rollback failed");
  });
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    close.call(this);
    throw new Error("close failed");
  });
  await assert.rejects(
    prepareTasksIndexStorage(dbPath, () => {}),
    {
      kind: "schema_too_new",
      migrationId: "0006_task_groups",
    },
  );
});

test("迁移提交后连接关闭失败，保留提交计数且不报告就绪", async (t) => {
  const { root, dbPath } = tempDatabasePath();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const phases: string[] = [];
  const close = DatabaseSync.prototype.close;
  const error = new Error("close failed");
  await assert.rejects(
    prepareTasksIndexStorage(dbPath, (phase) => {
      phases.push(phase);
      if (phase === "maintaining") {
        t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
          close.call(this);
          throw error;
        });
      }
    }),
    (cause: unknown) => cause === error,
  );
  assert.ok("startupMigration" in error);
  const facts = error.startupMigration as DatabaseMigrationFacts;
  assert.ok(facts.executedCount > 0);
  assert.equal(facts.committedCount, facts.executedCount);
  assert.equal(phases.includes("ready"), false);
});

for (const failMaintenance of [true, false]) {
  test(
    failMaintenance
      ? "维护抛出空值时关闭失败不能覆盖首因"
      : "首个维护连接关闭失败仍释放其余连接且不就绪",
    async (t) => {
      const { root, dbPath } = tempDatabasePath();
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const phases: string[] = [];
      if (failMaintenance) {
        t.mock.method(OffPeakTaskRepo.prototype, "ensureReady", async () => {
          throw null;
        });
      }
      const close = TaskIndexRepo.prototype.close;
      const error = new Error("close failed");
      t.mock.method(TaskIndexRepo.prototype, "close", function (this: TaskIndexRepo) {
        close.call(this);
        throw error;
      });
      const automation = t.mock.method(AutomationRepo.prototype, "close");
      const offPeak = t.mock.method(OffPeakTaskRepo.prototype, "close");
      await assert.rejects(
        prepareTasksIndexStorage(dbPath, (phase) => phases.push(phase)),
        (cause: unknown) => cause === (failMaintenance ? null : error),
      );
      assert.equal(automation.mock.callCount(), 1);
      assert.equal(offPeak.mock.callCount(), 1);
      assert.equal(phases.includes("ready"), false);
    },
  );
}
