import type { DatabaseSync } from "node:sqlite";
import { resolveWorkspaceKey, ZCODE_AGENT_PROVIDER, type ZCodeTaskMeta } from "@zcode/shared";
import type { ZCodeGroupedTaskRef } from "#src/session/zcodeTaskListTypes.js";
import {
  deleteTaskGroupingReferences,
  ensureSystemGroup,
  initializeGroupedTaskAtTop,
} from "./taskGroups.js";
import type { TaskWriteBaseline } from "./taskIndexQueries.js";
import { getTaskRow, rowToMeta, writeTaskRecord, type TaskIndexRow } from "./taskIndexRows.js";

export interface TaskSyncInput {
  meta: ZCodeTaskMeta;
  pinned?: boolean;
  archived?: boolean;
  deleted?: boolean;
  titleOverridden?: boolean;
  /** 缺省保留原正文，空串清除。 */
  searchableText?: string;
}

export interface TaskIndexWriteGuard {
  baseline: TaskWriteBaseline;
  createdAt?: number;
  requireArchived?: boolean;
  isCurrent: () => boolean;
}

export interface TaskIndexStateChange extends ZCodeGroupedTaskRef {
  patch: {
    pinned?: boolean;
    archived?: boolean;
    deleted?: boolean;
    title?: string;
    titleOverridden?: boolean;
    unreadAt?: number;
    model?: string;
    status?: ZCodeTaskMeta["status"];
    lastError?: ZCodeTaskMeta["lastError"];
    target?: ZCodeTaskMeta["target"];
    updatedAt?: number;
  };
}

export interface AgentTaskChange extends ZCodeGroupedTaskRef {
  patch: Pick<
    TaskIndexStateChange["patch"],
    "title" | "status" | "lastError" | "target" | "updatedAt"
  >;
}

// 以下操作均由 TaskIndexRepo 在同一写事务内读取旧行、合并状态并维护分组。
export function syncTaskSnapshot(database: DatabaseSync, params: TaskSyncInput, atTop: boolean) {
  const existing = getTaskRow(database, params.meta);
  const current = existing && rowToMeta(existing);
  const incoming = params.meta;
  const titleOverridden = params.titleOverridden ?? existing?.title_overridden === 1;
  const deleted = params.deleted ?? existing?.deleted === 1;
  const archived = params.archived ?? existing?.archived === 1;
  // 完成事件可能先于旧的 running 快照到达；不能在手机重放时改回运行中或把任务排回底部。
  const preserveTerminal =
    (current?.status === "completed" || current?.status === "error") &&
    (!incoming.status || incoming.status === "running") &&
    current.updatedAt > incoming.updatedAt;
  const meta = writeTaskRecord(database, {
    meta: {
      ...incoming,
      title: titleOverridden && current ? current.title : incoming.title,
      titleOverridden,
      status: preserveTerminal ? current.status : incoming.status,
      lastError: preserveTerminal ? current.lastError : incoming.lastError,
      target: Object.hasOwn(incoming, "target") ? incoming.target : current?.target,
      migrationSource: incoming.migrationSource ?? current?.migrationSource,
      cronAutomationId: incoming.cronAutomationId ?? current?.cronAutomationId,
      offPeakTaskId: incoming.offPeakTaskId ?? current?.offPeakTaskId,
      updatedAt: Math.max(incoming.updatedAt, current?.updatedAt ?? 0),
      unreadAt: incoming.unreadAt ?? current?.unreadAt,
    },
    pinned: params.pinned ?? existing?.pinned === 1,
    archived,
    deleted,
    titleOverridden,
    searchableText: params.searchableText,
  });
  // 首次取得标记时入组；后续同步尊重用户手动拖出的结果。
  if (deleted) deleteTaskGroupingReferences(database, resolveWorkspaceKey(meta), meta.taskId);
  else if (meta.cronAutomationId && !current?.cronAutomationId)
    ensureSystemGroup(database, meta, "cron", archived);
  else if (meta.offPeakTaskId && !current?.offPeakTaskId)
    ensureSystemGroup(database, meta, "off-peak", archived);
  return {
    meta,
    initializedGroupedOrder: atTop && !deleted && initializeGroupedTaskAtTop(database, meta),
  };
}

function matchesBaseline(
  row: TaskIndexRow,
  guard: TaskIndexWriteGuard,
  workspacePath: string,
): boolean {
  const { baseline } = guard;
  // CLI 对账期间其他窗口可能在同一毫秒内写入新值，不能只比较时间戳。
  return (
    row.provider === ZCODE_AGENT_PROVIDER &&
    row.workspace_path === workspacePath &&
    (!guard.requireArchived || row.archived === 1) &&
    row.updated_at === baseline.updatedAt &&
    row.created_at === baseline.createdAt &&
    row.title === baseline.title &&
    (row.title_overridden === 1) === !!baseline.titleOverridden &&
    row.task_status === (baseline.status ?? null)
  );
}

export function patchTask(
  database: DatabaseSync,
  params: TaskIndexStateChange,
  guard?: TaskIndexWriteGuard | "agent",
): ZCodeTaskMeta | null {
  const agent = guard === "agent";
  if (guard && !agent && !guard.isCurrent()) return null;
  const row = getTaskRow(database, params);
  if (!row || row.deleted === 1) {
    if (guard) return null;
    throw new Error(`task index 中不存在 task: ${params.taskId}`);
  }
  if (guard && !agent && !matchesBaseline(row, guard, params.workspacePath)) return null;

  const current = rowToMeta(row);
  const { patch } = params;
  // 运行时事件不拥有手动标题、置顶、归档或未读状态。
  const local = agent ? undefined : patch;
  const writeUnreadAt = !!local && "unreadAt" in local;
  let unreadAt = current.unreadAt;
  if (writeUnreadAt) {
    // 清除未读不重置水位，避免迟到的“已读”应答清掉同毫秒的新消息。
    unreadAt =
      typeof local.unreadAt === "number"
        ? Math.max(
            local.unreadAt,
            Math.max(row.last_unread_at, row.unread_at ?? 0, current.unreadAt ?? 0) + 1,
          )
        : undefined;
  }
  const titleOverridden = local?.titleOverridden ?? row.title_overridden === 1;
  const title =
    agent && (titleOverridden || !patch.title) ? current.title : (patch.title ?? current.title);
  const persisted = writeTaskRecord(database, {
    meta: {
      ...current,
      title,
      titleOverridden,
      model: local?.model ?? current.model,
      createdAt: !agent && guard ? (guard.createdAt ?? current.createdAt) : current.createdAt,
      updatedAt: patch.updatedAt ?? current.updatedAt,
      unreadAt,
      status: patch.status ?? current.status,
      lastError: "lastError" in patch ? patch.lastError : current.lastError,
      target: "target" in patch ? patch.target : current.target,
    },
    pinned: local?.pinned ?? row.pinned === 1,
    archived: local?.archived ?? row.archived === 1,
    deleted: local?.deleted ?? false,
    titleOverridden,
    writeUnreadAt,
  });
  if (local?.deleted) deleteTaskGroupingReferences(database, row.workspace_key, row.task_id);
  return persisted;
}
