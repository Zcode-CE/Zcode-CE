import type { DatabaseMigrationFacts } from "@zcode/shared";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
// 与既有 Repo 一致：避免构建器把 node:sqlite 改写成不存在的 npm sqlite 包。
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import { OffPeakTaskRepo } from "#src/session/offPeakTaskRepo.js";
import {
  runTasksDatabaseMigrations,
  inspectTasksMigrationKind,
} from "#src/session/tasksDatabase/migrations.js";
import {
  beginTasksStorageMaintenance,
  markTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";

type TasksStoragePhase =
  | "checking"
  | "waiting_for_lock"
  | "migrating"
  | "maintaining"
  | "committing"
  | "ready";
const LOCK_WAIT_MS = 60 * 60_000;

/** 由 Host Worker 调用，SQL 和迁移后修复与旧 Repo 共用，只有获取写锁异步等待。 */
export async function prepareTasksIndexStorage(
  path: string,
  onProgress: (phase: TasksStoragePhase, migration?: DatabaseMigrationFacts) => void,
): Promise<void> {
  // 回调拿到的是当时事实，不共享后续执行会继续递增的内部对象。
  const report = (phase: TasksStoragePhase, migration?: DatabaseMigrationFacts) =>
    onProgress(phase, migration ? { ...migration } : undefined);
  report("checking");
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // 抛出值可能是 null；用独立标记保留首因，清理失败不能覆盖启动失败。
  let failure: { cause: unknown } | undefined;
  let migration: DatabaseMigrationFacts | undefined;
  try {
    db.exec("PRAGMA busy_timeout = 25");
    db.exec("PRAGMA foreign_keys = ON");
    const deadline = Date.now() + LOCK_WAIT_MS;
    const acquire = async (operation: string | (() => void)) => {
      // 预检前后可分别遇锁；确认迁移后的等待需要重新发布可见状态。
      let waiting = false;
      for (;;) {
        try {
          if (typeof operation === "string") db.exec(operation);
          else operation();
          return;
        } catch (error) {
          const code = (error as { errcode?: number }).errcode;
          if (typeof code !== "number" || (code & 0xff) !== 5) throw error;
          if (Date.now() >= deadline)
            throw Object.assign(new Error("Task storage lock wait expired", { cause: error }), {
              kind: "lock_timeout",
            });
          if (!waiting) {
            waiting = true;
            report("waiting_for_lock", migration);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
      }
    };
    // 切换 WAL 会改写库头；先在同一读快照拒绝损坏、错版或校验失败的账本。
    await acquire(() => {
      db.exec("BEGIN");
      try {
        migration = { kind: inspectTasksMigrationKind(db), executedCount: 0, committedCount: 0 };
      } catch (error) {
        try {
          if (db.isTransaction) db.exec("ROLLBACK");
        } catch {
          // 账本错误优先于释放读快照的错误。
        }
        throw error;
      }
      db.exec("ROLLBACK");
    });
    report("checking", migration);
    await acquire("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    await acquire("BEGIN IMMEDIATE");
    runTasksDatabaseMigrations(db, { transactionOpen: true, migration, onProgress: report });
    // COMMIT 已成功，先发布事实；后续 close 失败不能把已提交误报为未提交。
    report("maintaining", migration);
  } catch (error) {
    failure = { cause: error };
  }
  try {
    db.close();
  } catch (error) {
    failure ??= { cause: error };
  }

  if (!failure) {
    beginTasksStorageMaintenance(path);
    const repos = [
      new TaskIndexRepo(path, LOCK_WAIT_MS),
      new AutomationRepo(path, LOCK_WAIT_MS),
      new OffPeakTaskRepo(path, LOCK_WAIT_MS),
    ];
    try {
      for (const repo of repos) await repo.ensureReady();
    } catch (error) {
      failure = { cause: error };
    }
    for (const repo of repos) {
      try {
        repo.close({ throwOnError: true });
      } catch (error) {
        failure ??= { cause: error };
      }
    }
  }

  if (failure) {
    const error = failure.cause;
    if (migration && error && typeof error === "object") {
      try {
        Object.assign(error, { startupMigration: { ...migration } });
      } catch {
        // 不可扩展异常仍交给 Worker 分类。
      }
    }
    throw error;
  }
  markTasksStoragePrepared(path);
  report("ready", migration);
}
