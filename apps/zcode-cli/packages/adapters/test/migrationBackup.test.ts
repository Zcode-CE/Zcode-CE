import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  backupSessionDatabaseBeforeMigration,
  readSessionDatabaseBackupManifest,
  SESSION_DATABASE_BACKUP_RETENTION,
} from "../src/storage/session-store/migration-backup.js";
import { SQLITE_MIGRATIONS } from "../src/storage/session-store/migrations.js";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { createDatabaseAt, ledgerIds, tempDir } from "./migrationFixtures.js";

function paths(t: TestContext) {
  const root = tempDir();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return {
    dbPath: join(root, "cli", "db", "db.sqlite"),
    backupRootDir: join(root, "backup's"),
  };
}

function readTitle(db: DatabaseSync) {
  return db.prepare("select title from session where id = 'wal-session'").get()?.title;
}

test("旧读事务钉住 WAL 时，自动快照包含最后提交的会话和 0022 账本，不混入新版写入", async (t) => {
  const options = paths(t);
  const { dbPath, backupRootDir } = options;
  createDatabaseAt(dbPath, 22);
  using writer = new DatabaseSync(dbPath);
  const oldLedger = ledgerIds(writer);
  writer.exec("pragma journal_mode = wal; pragma wal_autocheckpoint = 0");
  using reader = new DatabaseSync(dbPath, { readOnly: true });
  reader.exec("begin");
  assert.equal(readTitle(reader), undefined);
  writer.exec(`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
    values ('wal-session', 'project', 'slug', 'workspace', 'committed', 'old', 1, 1)`);
  assert.equal(writer.prepare("pragma wal_checkpoint(passive)").get()?.checkpointed, 0);
  assert.ok(statSync(`${dbPath}-wal`).size > 0);
  const store = await SqliteSessionStore.openStartup(options);
  try {
    assert.equal(store.debugMigrationIds().at(-1), SQLITE_MIGRATIONS.at(-1)?.id);
    assert.equal((await store.listSessions())[0]?.title, "committed");
    writer.exec("update session set title = 'after-upgrade'");
    assert.equal(readTitle(reader), undefined);
  } finally {
    store.close();
  }
  const backups = readdirSync(backupRootDir);
  assert.equal(backups.length, 1);
  const directory = join(backupRootDir, backups[0]!);
  assert.deepEqual(readdirSync(directory).sort(), ["db.sqlite", "manifest.json"]);
  const manifest = readSessionDatabaseBackupManifest(directory);
  assert.deepEqual(manifest?.migrations, oldLedger);
  using snapshot = new DatabaseSync(join(directory, "db.sqlite"), { readOnly: true });
  assert.equal(readTitle(snapshot), "committed");
  assert.deepEqual(ledgerIds(snapshot), oldLedger);
  assert.equal(snapshot.prepare("pragma integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(snapshot.prepare("pragma foreign_key_check").all(), []);
  assert.equal(readTitle(writer), "after-upgrade");
});

test("另一窗口在预检后完成升级，等待者不重复备份、不挤掉旧库快照", async (t) => {
  const options = paths(t);
  createDatabaseAt(options.dbPath, 22);
  let otherOpened = false;
  const store = await SqliteSessionStore.openStartup(options, {
    onProgress: async ({ phase, migration }) => {
      if (phase !== "checking" || !migration || otherOpened) return;
      otherOpened = true;
      new SqliteSessionStore(options).close();
    },
  });
  store.close();
  assert.equal(otherOpened, true);
  const directories = readdirSync(options.backupRootDir);
  assert.equal(directories.length, 1);
  const manifest = readSessionDatabaseBackupManifest(join(options.backupRootDir, directories[0]!));
  assert.equal(manifest?.migrations.at(-1), "0022_backfilled_session_reasoning");
});

test("预检后出现更高版本在锁内拒写，不生成或轮换任何备份", async (t) => {
  const options = paths(t);
  createDatabaseAt(options.dbPath, 22);
  using other = new DatabaseSync(options.dbPath);
  const migrationId = "9999_unknown";
  await assert.rejects(
    SqliteSessionStore.openStartup(options, {
      onProgress: async ({ phase, migration }) => {
        if (phase === "checking" && migration) {
          other
            .prepare("insert into schema_migration values (?, 'future', 'new', 1)")
            .run(migrationId);
        }
      },
    }),
    { kind: "schema_too_new", migrationId },
  );
  assert.equal(ledgerIds(other).length, 23);
  assert.equal(existsSync(options.backupRootDir), false);
});

test("已有数据表但没有账本的旧库先备份，历史快照不能带新建空账本", (t) => {
  const options = paths(t);
  mkdirSync(dirname(options.dbPath), { recursive: true });
  using source = new DatabaseSync(options.dbPath);
  source.exec("create table legacy (title text); insert into legacy values ('retained')");
  new SqliteSessionStore(options).close();
  const [backup] = readdirSync(options.backupRootDir);
  const directory = join(options.backupRootDir, backup!);
  assert.deepEqual(readSessionDatabaseBackupManifest(directory)?.migrations, []);
  using snapshot = new DatabaseSync(join(directory, "db.sqlite"), { readOnly: true });
  assert.equal(snapshot.prepare("select title from legacy").get()?.title, "retained");
  assert.equal(
    snapshot.prepare("select 1 from sqlite_master where name='schema_migration'").get(),
    undefined,
  );
});

test("备份输出不可用时整次升级失败，清除障碍后可从原账本重试", async (t) => {
  const options = paths(t);
  createDatabaseAt(options.dbPath, 22);
  writeFileSync(options.backupRootDir, "not a directory");
  await assert.rejects(SqliteSessionStore.openStartup(options), { kind: "io_error" });
  using source = new DatabaseSync(options.dbPath, { readOnly: true });
  assert.equal(ledgerIds(source).length, 22);
  assert.equal(
    source.prepare("select 1 from pragma_table_info('session') where name='time_deleted'").get(),
    undefined,
  );
  assert.equal(readFileSync(options.backupRootDir, "utf8"), "not a directory");
  rmSync(options.backupRootDir);
  new SqliteSessionStore(options).close();
  assert.equal(ledgerIds(source).length, SQLITE_MIGRATIONS.length);
});

test("备份成功后执行 DDL 失败，旧账本和结构回滚，不替用户覆盖旧库", async (t) => {
  const options = paths(t);
  createDatabaseAt(options.dbPath, 22);
  using db = new DatabaseSync(options.dbPath);
  const oldLedger = ledgerIds(db);
  db.exec("drop table dwf_run");
  await assert.rejects(SqliteSessionStore.openStartup(options), {
    kind: "sql_failed",
    migrationId: "0025_session_permanent_deletion",
  });
  assert.deepEqual(ledgerIds(db), oldLedger);
  assert.equal(
    db.prepare("select 1 from pragma_table_info('session') where name='time_deleted'").get(),
    undefined,
  );
  const [backup] = readdirSync(options.backupRootDir);
  const directory = join(options.backupRootDir, backup!);
  assert.deepEqual(readSessionDatabaseBackupManifest(directory)?.migrations, oldLedger);
});

test("⑤ manifest + sha256 + quick_check，按源库保留最近两份，不轮换损坏清单或同名异库", (t) => {
  const { dbPath, backupRootDir } = paths(t);
  createDatabaseAt(dbPath, 22);
  using db = new DatabaseSync(dbPath);
  const appliedMigrationIds = ledgerIds(db);
  function backup(source: DatabaseSync) {
    const result = backupSessionDatabaseBeforeMigration(source, backupRootDir);
    assert.equal(result.kind, "created");
    return result.directory;
  }
  const first = backup(db);
  const manifest = readSessionDatabaseBackupManifest(first);
  assert.ok(manifest, "manifest 必须可解析");
  assert.equal(manifest.databaseLabel, basename(dirname(dirname(dbPath))));
  assert.deepEqual(manifest.migrations, appliedMigrationIds);
  const bytes = readFileSync(join(first, "db.sqlite"));
  assert.equal(manifest.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(manifest.databaseBytes, bytes.length);
  assert.ok(manifest.databaseBytes > 0);
  {
    using copy = new DatabaseSync(join(first, "db.sqlite"), { readOnly: true });
    assert.equal(copy.prepare("pragma quick_check").get()?.quick_check, "ok");
  }
  const second = backup(db);
  const otherPath = join(dirname(dbPath), "other.sqlite");
  createDatabaseAt(otherPath, 22);
  using other = new DatabaseSync(otherPath);
  const otherBackup = backup(other);
  assert.ok(existsSync(first));
  const third = backup(db);
  assert.equal(existsSync(first), false);
  assert.ok(existsSync(second));
  const manifestPath = join(third, "manifest.json");
  for (const sha256 of [undefined, "", "bad", "0".repeat(64)]) {
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, sha256 }));
    assert.equal(readSessionDatabaseBackupManifest(third), undefined);
  }
  for (let index = 0; index < SESSION_DATABASE_BACKUP_RETENTION; index++) backup(db);
  assert.ok(existsSync(otherBackup));
  assert.ok(existsSync(third));
  assert.equal(readdirSync(backupRootDir).length, SESSION_DATABASE_BACKUP_RETENTION + 2);
});

test("快照摘要只覆盖主文件，恢复前发现额外 WAL 或 SHM 时不可接受该副本", (t) => {
  const { dbPath, backupRootDir } = paths(t);
  createDatabaseAt(dbPath, 22);
  using db = new DatabaseSync(dbPath);
  const backup = backupSessionDatabaseBeforeMigration(db, backupRootDir);
  assert.equal(backup.kind, "created");
  for (const suffix of ["wal", "shm", "journal"]) {
    const path = join(backup.directory, `db.sqlite-${suffix}`);
    writeFileSync(path, "unrelated newer log");
    assert.equal(readSessionDatabaseBackupManifest(backup.directory), undefined);
    assert.equal(readFileSync(path, "utf8"), "unrelated newer log");
    rmSync(path);
  }
  assert.ok(readSessionDatabaseBackupManifest(backup.directory));
});
