import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
  resolveWorkspaceKey,
  type ZCodeTaskMeta,
  type ZCodeProvider,
  type WorkspaceRegistryEntry,
} from "@zcode/shared";
import type {
  ZCodeGroupedTaskRef,
  ZCodeGroupedTaskView,
  ZCodeGroupedTaskViewQuery,
  ZCodeGroupedTaskViewStructure,
  ZCodeGroupedTaskViewOrderInput,
  ZCodeTaskGroup,
  ZCodeTaskGroupColor,
  ZCodeTaskListQuery,
  ZCodeTaskListResult,
  ZCodeTaskListWorkspaceScope,
} from "#src/session/zcodeTaskListTypes.js";
import { getTasksIndexDatabasePath } from "#src/paths.js";
import {
  isTasksStorageMigrated,
  isTasksStoragePrepared,
} from "#src/session/tasksDatabase/prepared.js";
import { runTasksDatabaseMigrations } from "./tasksDatabase/migrations.js";
import {
  patchTask,
  syncTaskSnapshot,
  type AgentTaskChange,
  type TaskIndexStateChange,
  type TaskIndexWriteGuard,
  type TaskSyncInput,
} from "./tasksDatabase/taskIndexMutations.js";
import {
  getTaskRow,
  rowToMeta,
  taskIndexTransaction,
  writeTaskRecord,
  TASK_META_COLUMNS,
  type TaskIndexRow,
} from "./tasksDatabase/taskIndexRows.js";
import {
  archiveStaleTasks,
  listTaskMetas,
  queryTaskList,
  readDeletionBaselines,
  type TaskMetaFilter,
  type TaskWriteBaseline,
} from "./tasksDatabase/taskIndexQueries.js";
import {
  taskNodeKey,
  readGroupedTaskView,
  readGroupedTaskViewStructure,
} from "./tasksDatabase/groupedTaskView.js";
import { applyGroupedTaskViewOrder } from "./tasksDatabase/groupedTaskOrder.js";
import {
  createTaskGroup,
  deleteTaskGroup,
  initializeGroupedTaskAtTop,
  repairTaskGrouping,
  updateTaskGroup,
} from "./tasksDatabase/taskGroups.js";
import { refreshTaskIndexRegistry } from "./workspaceRegistryRepo.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type DatabaseSyncInstance = InstanceType<typeof DatabaseSync>;

export class TaskIndexRepo {
  constructor(
    private readonly startupDbPath?: string,
    private readonly startupBusyTimeoutMs = 5000,
  ) {}
  private db: DatabaseSyncInstance | null = null;
  private dbPath: string | null = null;
  private initializePromise: Promise<void> | null = null;
  private readonly writeChains = new Map<string, Promise<void>>();

  async ensureReady(): Promise<void> {
    const path = this.startupDbPath ?? getTasksIndexDatabasePath();
    if (this.dbPath && this.dbPath !== path) {
      this.close();
    }
    if (!this.initializePromise) {
      this.initializePromise = this.initialize(path).catch((error) => {
        // 释放失败连接；迁移后修复可能已部分提交，重试仍走原幂等初始化。
        this.close();
        throw error;
      });
    }
    await this.initializePromise;
  }

  close(options?: { throwOnError?: boolean }): void {
    const db = this.db;
    this.db = null;
    this.dbPath = null;
    this.initializePromise = null;
    this.writeChains.clear();
    try {
      db?.close();
    } catch (error) {
      if (options?.throwOnError) throw error;
    }
  }

  private async initialize(path: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    if (!this.db) {
      this.db = new DatabaseSync(path);
      this.dbPath = path;
      // 多窗口 Host 共用 tasks-index；写事务和首次 schema 升级应短暂等待，而不是立即 SQLITE_BUSY。
      this.db.exec(`PRAGMA busy_timeout = ${this.startupBusyTimeoutMs}`);
      this.db.exec("PRAGMA foreign_keys = ON");
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
    }
    // Worker 已完成该路径的原始准备，业务连接不再重复全表修复。
    if (isTasksStoragePrepared(path, this.db)) return;
    if (!isTasksStorageMigrated(path, this.db)) runTasksDatabaseMigrations(this.db);
    taskIndexTransaction(this.db, "write", repairTaskGrouping);
  }

  private getDatabase(): DatabaseSyncInstance {
    if (!this.db) {
      throw new Error("task index sqlite 尚未初始化");
    }
    return this.db;
  }

  // 只在排到队首后获得写锁；事务中不等待 CLI，也不跨 await 持锁。
  private enqueueWrite<T>(
    params: ZCodeGroupedTaskRef,
    operation: (db: DatabaseSyncInstance) => T,
  ): Promise<T> {
    const key = taskNodeKey(params);
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const result = previous.then(() =>
      taskIndexTransaction(this.getDatabase(), "write", operation),
    );
    const release = () => {
      if (this.writeChains.get(key) === completion) this.writeChains.delete(key);
    };
    const completion = result.then(release, release);
    this.writeChains.set(key, completion);
    return result;
  }

  async syncTaskMeta(params: TaskSyncInput): Promise<ZCodeTaskMeta> {
    await this.ensureReady();
    return this.enqueueWrite(
      params.meta,
      (database) => syncTaskSnapshot(database, params, false).meta,
    );
  }

  async syncTaskMetaAtGroupedTop(
    params: TaskSyncInput,
  ): Promise<{ meta: ZCodeTaskMeta; initializedGroupedOrder: boolean }> {
    await this.ensureReady();
    return this.enqueueWrite(params.meta, (database) => syncTaskSnapshot(database, params, true));
  }

  // 每代摘要都可能补行。写入时复核订阅归属，只查主键，删除标记也算已有记录。
  async seedTaskMetaIfMissing(meta: ZCodeTaskMeta, isCurrent: () => boolean): Promise<void> {
    await this.ensureReady();
    return this.enqueueWrite(meta, (database) => {
      if (!isCurrent()) return;
      const existing = database
        .prepare("SELECT 1 FROM tasks WHERE workspace_key = ? AND task_id = ?")
        .get(resolveWorkspaceKey(meta), meta.taskId);
      if (existing) return;
      writeTaskRecord(database, {
        meta,
        pinned: false,
        archived: false,
        deleted: false,
        titleOverridden: meta.titleOverridden ?? false,
      });
    });
  }

  async clearTaskUnreadIfMatches(
    params: ZCodeGroupedTaskRef & { expectedUnreadAt: number },
  ): Promise<{ meta: ZCodeTaskMeta; cleared: boolean }> {
    await this.ensureReady();
    return this.enqueueWrite(params, (database) => {
      const row = getTaskRow(database, params);
      if (!row || row.deleted === 1) throw new Error(`task index 中不存在 task: ${params.taskId}`);
      const current = rowToMeta(row);
      if (current.unreadAt !== params.expectedUnreadAt) return { meta: current, cleared: false };
      const meta = writeTaskRecord(database, {
        meta: { ...current, unreadAt: undefined },
        pinned: row.pinned === 1,
        archived: row.archived === 1,
        deleted: false,
        titleOverridden: row.title_overridden === 1,
        writeUnreadAt: true,
      });
      return { meta, cleared: true };
    });
  }

  async readDeletionBaselines(
    params: ZCodeTaskListWorkspaceScope,
    taskIds: readonly string[],
    requireArchived: boolean,
  ): Promise<Map<string, TaskWriteBaseline>> {
    await this.ensureReady();
    return readDeletionBaselines(this.getDatabase(), params, taskIds, requireArchived);
  }

  async updateTaskState(
    params: TaskIndexStateChange,
    guard: TaskIndexWriteGuard,
  ): Promise<ZCodeTaskMeta | null>;
  async updateTaskState(params: TaskIndexStateChange): Promise<ZCodeTaskMeta>;
  async updateTaskState(
    params: TaskIndexStateChange,
    guard?: TaskIndexWriteGuard,
  ): Promise<ZCodeTaskMeta | null> {
    await this.ensureReady();
    return this.enqueueWrite(params, (database) => patchTask(database, params, guard));
  }

  async applyAgentPatch(params: AgentTaskChange): Promise<ZCodeTaskMeta | null> {
    await this.ensureReady();
    return this.enqueueWrite(params, (database) => patchTask(database, params, "agent"));
  }

  async archiveStaleTasks(
    params: ZCodeTaskListWorkspaceScope & { olderThanDays: number; provider?: ZCodeProvider },
  ): Promise<ZCodeTaskMeta[]> {
    await this.ensureReady();
    return archiveStaleTasks(this.getDatabase(), params);
  }

  async hasExistingTask(): Promise<boolean> {
    await this.ensureReady();
    return Boolean(
      this.getDatabase().prepare("SELECT 1 FROM tasks WHERE deleted = 0 LIMIT 1").get(),
    );
  }

  async listTaskMetas(params: TaskMetaFilter): Promise<ZCodeTaskMeta[]> {
    await this.ensureReady();
    return listTaskMetas(this.getDatabase(), params);
  }

  async listWorkspaceRegistryEntries(): Promise<WorkspaceRegistryEntry[]> {
    await this.ensureReady();
    return refreshTaskIndexRegistry(this.getDatabase());
  }

  // CLI 仍保存会话正文，恢复时需排除索引里已删除的任务。
  async listDeletedTaskIds(
    params: ZCodeTaskListWorkspaceScope & { provider?: ZCodeProvider },
  ): Promise<string[]> {
    await this.ensureReady();
    const rows = this.getDatabase()
      .prepare(
        `SELECT task_id FROM tasks WHERE workspace_key = ? AND deleted=1 AND (? IS NULL OR provider=?) ORDER BY task_id`,
      )
      .all(resolveWorkspaceKey(params), params.provider ?? null, params.provider ?? null) as {
      task_id: string;
    }[];
    return rows.map((row) => row.task_id);
  }

  async listSessionsByAutomation(automationId: string): Promise<ZCodeTaskMeta[]> {
    await this.ensureReady();
    const rows = this.getDatabase()
      .prepare(
        `SELECT ${TASK_META_COLUMNS} FROM tasks WHERE cron_automation_id = ? AND deleted = 0 ORDER BY created_at DESC, task_id DESC`,
      )
      .all(automationId) as unknown as TaskIndexRow[];
    return rows.map(rowToMeta);
  }

  async queryTaskList(
    params: ZCodeTaskListQuery & { provider?: ZCodeProvider },
  ): Promise<ZCodeTaskListResult> {
    await this.ensureReady();
    return queryTaskList(this.getDatabase(), params);
  }

  async hasGroupedWorkspaceBootstrapRun(): Promise<boolean> {
    await this.ensureReady();
    return Boolean(
      this.getDatabase().prepare("SELECT 1 FROM task_group_workspace_bootstraps LIMIT 1").get(),
    );
  }

  async createTaskGroup(params?: {
    title?: string;
    color?: ZCodeTaskGroupColor;
  }): Promise<ZCodeTaskGroup> {
    await this.ensureReady();
    return taskIndexTransaction(this.getDatabase(), "write", (db) => createTaskGroup(db, params));
  }

  async renameTaskGroup(params: { groupId: string; title: string }): Promise<ZCodeTaskGroup> {
    await this.ensureReady();
    return updateTaskGroup(this.getDatabase(), params);
  }

  async updateTaskGroupColor(params: {
    groupId: string;
    color: ZCodeTaskGroupColor;
  }): Promise<ZCodeTaskGroup> {
    await this.ensureReady();
    return updateTaskGroup(this.getDatabase(), params);
  }

  async deleteTaskGroup(params: { groupId: string }): Promise<void> {
    await this.ensureReady();
    taskIndexTransaction(this.getDatabase(), "write", (db) => deleteTaskGroup(db, params.groupId));
  }

  async initializeGroupedTaskAtTop(params: ZCodeGroupedTaskRef): Promise<boolean> {
    await this.ensureReady();
    return initializeGroupedTaskAtTop(this.getDatabase(), params);
  }

  async queryGroupedTaskView(
    params: ZCodeGroupedTaskViewQuery & { provider?: ZCodeProvider },
  ): Promise<ZCodeGroupedTaskView> {
    await this.ensureReady();
    return taskIndexTransaction(this.getDatabase(), "read", (db) =>
      readGroupedTaskView(db, params),
    );
  }

  async queryGroupedTaskViewStructure(
    params: Pick<ZCodeGroupedTaskViewQuery, "workspaceScopes">,
  ): Promise<ZCodeGroupedTaskViewStructure> {
    await this.ensureReady();
    return taskIndexTransaction(this.getDatabase(), "read", (db) =>
      readGroupedTaskViewStructure(db, params),
    );
  }

  async applyGroupedTaskViewOrder(
    params: ZCodeGroupedTaskViewOrderInput & { provider?: ZCodeProvider },
  ): Promise<ZCodeGroupedTaskView> {
    await this.ensureReady();
    return taskIndexTransaction(this.getDatabase(), "write", (db) =>
      applyGroupedTaskViewOrder(db, params),
    );
  }

  async getTaskMeta(params: ZCodeGroupedTaskRef): Promise<ZCodeTaskMeta | null> {
    await this.ensureReady();
    const row = getTaskRow(this.getDatabase(), params);
    return row && row.deleted !== 1 ? rowToMeta(row) : null;
  }
}
