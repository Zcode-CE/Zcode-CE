import type { DatabaseSync } from "node:sqlite";
import {
  areTasksDatabaseMigrationsApplied,
  runTasksDatabaseMigrations,
} from "#src/session/tasksDatabase/migrations.js";
import { taskIndexTransaction } from "./taskIndexRows.js";
// 仅当前进程的启动交接凭据；不落盘、不代替 SQLite 账本，不影响不同路径的新库。
const prepared = new Set<string>();
export function beginTasksStorageMaintenance(path: string): void {
  prepared.delete(path);
}
export function markTasksStoragePrepared(path: string): void {
  prepared.add(path);
}

/** 三个 Repo 均可独立打开任务库。路径交接只省略重复维护，不豁免校验或授权写入。 */
export function prepareTasksRepository(
  path: string,
  db: DatabaseSync,
  maintain?: (db: DatabaseSync) => void,
): void {
  const migrated = taskIndexTransaction(db, "read", areTasksDatabaseMigrationsApplied);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  if (migrated && prepared.has(path)) return;
  if (!migrated) runTasksDatabaseMigrations(db);
  if (!maintain) return;
  taskIndexTransaction(db, "write", () => {
    // 维护和迁移不是同一个事务，等待写锁期间其它版本仍可能改动账本。
    if (!areTasksDatabaseMigrationsApplied(db))
      throw new Error("Task database migrations changed before maintenance");
    maintain(db);
  });
}
