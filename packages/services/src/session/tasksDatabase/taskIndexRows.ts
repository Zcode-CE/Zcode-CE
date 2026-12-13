import type { DatabaseSync } from "node:sqlite";
import {
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  ZCODE_AGENT_PROVIDER,
  zcodeTaskMetaSchema,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ZCodeGroupedTaskRef } from "#src/session/zcodeTaskListTypes.js";

const logger = createServiceLogger("task-index-repo");
// 只索引用于搜索的正文前缀，不把长会话整份写入索引。
const TASK_SEARCH_TEXT_MAX_CHARS = 200_000;

// 查询和写入回读共用同一投影。searchable_text 可能很大，仅在搜索命中时取出。
export const TASK_META_COLUMNS = `workspace_key, workspace_path, workspace_identity, task_id, title,
  task_status, provider, mode, model, migration_source, forked_from_task_id, cron_automation_id,
  off_peak_task_id, created_at, updated_at, unread_at, last_unread_at, pinned, archived, deleted,
  title_overridden, meta_json`;

export interface TaskIndexRow {
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  task_id: string;
  title: string;
  task_status: string | null;
  provider: string | null;
  mode: string;
  model: string | null;
  migration_source: string | null;
  forked_from_task_id: string | null;
  cron_automation_id: string | null;
  off_peak_task_id: string | null;
  created_at: number;
  updated_at: number;
  unread_at: number | null;
  last_unread_at: number;
  pinned: number;
  archived: number;
  deleted: number;
  title_overridden: number;
  meta_json: string;
}

interface TaskIndexWriteRecord {
  meta: ZCodeTaskMeta;
  pinned: boolean;
  archived: boolean;
  deleted: boolean;
  titleOverridden: boolean;
  writeUnreadAt?: boolean;
  searchableText?: string;
}

export function taskIndexTransaction<T>(
  database: DatabaseSync,
  mode: "read" | "write",
  run: (db: DatabaseSync) => T,
): T {
  database.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = run(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    if (database.isTransaction) database.exec("ROLLBACK");
    throw error;
  }
}

function resolveTaskIndexRowWorkspaceIdentity(row: TaskIndexRow): string | undefined {
  const columnIdentity = row.workspace_identity?.trim();
  if (columnIdentity === row.workspace_key) {
    return columnIdentity;
  }
  // 旧行的 identity 列可能与主键不一致，不能串到同路径的其他远端。
  if (isRemoteWorkspaceIdentity(row.workspace_key)) {
    return row.workspace_key;
  }
  return undefined;
}

export function rowToMeta(row: TaskIndexRow): ZCodeTaskMeta {
  const workspaceIdentity = resolveTaskIndexRowWorkspaceIdentity(row);
  try {
    const parsed = zcodeTaskMetaSchema.safeParse(JSON.parse(row.meta_json));
    if (parsed.success) {
      return {
        ...(parsed.data as ZCodeTaskMeta),
        taskId: row.task_id,
        workspacePath: row.workspace_path,
        workspaceIdentity,
        unreadAt: row.unread_at ?? undefined,
        // 旧行可能只回填了索引列，快照缺标记时仍要保留任务来源。
        cronAutomationId: parsed.data.cronAutomationId ?? row.cron_automation_id ?? undefined,
        offPeakTaskId: parsed.data.offPeakTaskId ?? row.off_peak_task_id ?? undefined,
        titleOverridden: row.title_overridden === 1,
      };
    }
    logger.warn(
      undefined,
      `读取 task index meta_json 非法 taskId=${row.task_id}`,
      parsed.error.flatten(),
    );
  } catch (error) {
    logger.warn(undefined, `读取 task index meta_json 失败 taskId=${row.task_id}`, error);
  }

  return {
    taskId: row.task_id,
    traceId: `zcode-${row.task_id}`,
    title: row.title,
    titleOverridden: row.title_overridden === 1,
    workspacePath: row.workspace_path,
    workspaceIdentity,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mode: row.mode as ZCodeTaskMeta["mode"],
    model: row.model ?? undefined,
    provider: row.provider === ZCODE_AGENT_PROVIDER ? ZCODE_AGENT_PROVIDER : undefined,
    migrationSource: (row.migration_source as ZCodeTaskMeta["migrationSource"]) ?? undefined,
    forkedFromTaskId: row.forked_from_task_id ?? undefined,
    cronAutomationId: row.cron_automation_id ?? undefined,
    offPeakTaskId: row.off_peak_task_id ?? undefined,
    unreadAt: row.unread_at ?? undefined,
    status: (row.task_status as ZCodeTaskMeta["status"]) ?? undefined,
  };
}

export function getTaskRow(
  database: DatabaseSync,
  params: ZCodeGroupedTaskRef,
): TaskIndexRow | undefined {
  return database
    .prepare(`SELECT ${TASK_META_COLUMNS} FROM tasks WHERE workspace_key = ? AND task_id = ?`)
    .get(resolveWorkspaceKey(params), params.taskId) as TaskIndexRow | undefined;
}

export function writeTaskRecord(
  database: DatabaseSync,
  record: TaskIndexWriteRecord,
): ZCodeTaskMeta {
  // 缺省表示沿用数据库里的正文，显式空串才清除。不能先读旧正文再写回，另一窗口可能已更新。
  const row = database
    .prepare(`INSERT INTO tasks (
    workspace_key, workspace_path, workspace_identity, task_id, title, task_status, provider,
    mode, model, migration_source, forked_from_task_id, cron_automation_id, off_peak_task_id,
    created_at, updated_at, unread_at, last_unread_at, pinned, archived, deleted,
    title_overridden, searchable_text, meta_json
  ) VALUES (
    @workspace_key, @workspace_path, @workspace_identity, @task_id, @title, @task_status, @provider,
    @mode, @model, @migration_source, @forked_from_task_id, @cron_automation_id, @off_peak_task_id,
    @created_at, @updated_at, @unread_at, @last_unread_at, @pinned, @archived, @deleted,
    @title_overridden, COALESCE(@searchable_text, ''), @meta_json
  )
  ON CONFLICT(workspace_key, task_id) DO UPDATE SET
  workspace_path = excluded.workspace_path,
  workspace_identity = excluded.workspace_identity,
  title = excluded.title,
  task_status = excluded.task_status,
  provider = excluded.provider,
  mode = excluded.mode,
  model = excluded.model,
  migration_source = excluded.migration_source,
  forked_from_task_id = excluded.forked_from_task_id,
  cron_automation_id = excluded.cron_automation_id,
  off_peak_task_id = excluded.off_peak_task_id,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  unread_at = CASE
    WHEN @write_unread_at = 1 THEN excluded.unread_at
    ELSE tasks.unread_at
  END,
  last_unread_at = MAX(
    tasks.last_unread_at,
    COALESCE(tasks.unread_at, 0),
    CASE WHEN @write_unread_at = 1 THEN excluded.last_unread_at ELSE 0 END
  ),
  pinned = excluded.pinned,
  archived = excluded.archived,
  deleted = excluded.deleted,
  title_overridden = excluded.title_overridden,
  searchable_text = COALESCE(@searchable_text, tasks.searchable_text),
  meta_json = excluded.meta_json
  RETURNING ${TASK_META_COLUMNS}`)
    .get({
      workspace_key: resolveWorkspaceKey(record.meta),
      workspace_path: record.meta.workspacePath,
      workspace_identity: record.meta.workspaceIdentity ?? null,
      task_id: record.meta.taskId,
      title: record.meta.title,
      task_status: record.meta.status ?? null,
      provider: record.meta.provider ?? null,
      mode: record.meta.mode,
      model: record.meta.model ?? null,
      migration_source: record.meta.migrationSource ?? null,
      forked_from_task_id: record.meta.forkedFromTaskId ?? null,
      cron_automation_id: record.meta.cronAutomationId ?? null,
      off_peak_task_id: record.meta.offPeakTaskId ?? null,
      created_at: record.meta.createdAt,
      updated_at: record.meta.updatedAt,
      unread_at: record.meta.unreadAt ?? null,
      last_unread_at: record.meta.unreadAt ?? 0,
      write_unread_at: record.writeUnreadAt ? 1 : 0,
      pinned: record.pinned ? 1 : 0,
      archived: record.archived ? 1 : 0,
      deleted: record.deleted ? 1 : 0,
      title_overridden: record.titleOverridden ? 1 : 0,
      searchable_text: record.searchableText?.slice(0, TASK_SEARCH_TEXT_MAX_CHARS) ?? null,
      meta_json: JSON.stringify(record.meta),
    }) as unknown as TaskIndexRow;
  return rowToMeta(row);
}
