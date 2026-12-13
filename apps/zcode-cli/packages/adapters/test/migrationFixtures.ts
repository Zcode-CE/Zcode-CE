import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_MIGRATIONS } from "../src/storage/session-store/migrations.js";

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "zcode-migration-0023-"));
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql.trim()).digest("hex");
}

/** 按冻结清单搭建旧结构与账本；不代替用旧发行版读者验收。 */
export function createDatabaseAt(dbPath: string, count: number): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "create table schema_migration (id text primary key, checksum text not null, " +
        "app_version text, time_applied integer not null)",
    );
    db.exec("begin immediate");
    for (const migration of SQLITE_MIGRATIONS.slice(0, count)) {
      if (migration.apply) migration.apply(db);
      else db.exec(migration.sql);
      db.prepare(
        "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
      ).run(migration.id, checksum(migration.sql), migration.appVersion, Date.now());
    }
    db.exec("commit");
  } finally {
    db.close();
  }
}

export function ledgerIds(db: DatabaseSync): string[] {
  return db
    .prepare("select id from schema_migration order by id")
    .all()
    .map((row) => String(row.id));
}
