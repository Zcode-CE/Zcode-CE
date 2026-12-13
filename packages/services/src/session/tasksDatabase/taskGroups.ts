import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CRON_DEFAULT_GROUP_ID,
  OFF_PEAK_DEFAULT_GROUP_ID,
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
} from "@zcode/shared";
import type {
  ZCodeGroupedTaskRef,
  ZCodeTaskGroup,
  ZCodeTaskGroupColor,
} from "#src/session/zcodeTaskListTypes.js";
import {
  GROUPED_TASK_ORDER_STEP,
  DEFAULT_TASK_GROUP_COLOR,
  isTaskGroupColor,
  rowToTaskGroup,
  compareGroupMembers,
  taskOrderNodeKey,
  type TaskGroupRow,
  type TaskGroupMemberRow,
} from "./groupedTaskView.js";

// 回填只接管尚未分组、也没有显式顶层顺序的任务。用户移出系统组后，重启不能把它拉回。
export function repairTaskGrouping(database: DatabaseSync): void {
  const hasOffPeakTable = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='off_peak_tasks'")
    .get();
  if (hasOffPeakTable) {
    database
      .prepare(
        `UPDATE tasks SET off_peak_task_id = (
          SELECT o.off_peak_task_id FROM off_peak_tasks o
          WHERE o.session_id = tasks.task_id AND o.workspace_key = tasks.workspace_key
        )
        WHERE off_peak_task_id IS NULL
          AND EXISTS (
            SELECT 1 FROM off_peak_tasks o
            WHERE o.session_id = tasks.task_id AND o.workspace_key = tasks.workspace_key
          )`,
      )
      .run();
  }
  const rows = database
    .prepare(
      `SELECT workspace_key, workspace_path, task_id FROM tasks
         WHERE off_peak_task_id IS NOT NULL AND deleted = 0
           AND NOT EXISTS (SELECT 1 FROM task_group_members m
             WHERE m.workspace_key = tasks.workspace_key AND m.task_id = tasks.task_id)
           AND NOT EXISTS (SELECT 1 FROM task_group_view_node_orders o
             WHERE o.node_type = 'task' AND o.node_key = json_array(tasks.workspace_key, tasks.task_id))`,
    )
    .all() as Array<{ workspace_key: string; workspace_path: string; task_id: string }>;
  for (const row of rows) {
    ensureSystemGroup(
      database,
      {
        workspacePath: row.workspace_path,
        workspaceIdentity: row.workspace_key === row.workspace_path ? undefined : row.workspace_key,
        taskId: row.task_id,
      },
      "off-peak",
    );
  }
  // 旧版本的顶层键可能在 NUL 处截断，只剩 workspace_key。
  database.exec(`DELETE FROM task_group_members WHERE (workspace_key, task_id) IN
      (SELECT workspace_key, task_id FROM tasks WHERE deleted = 1);
    DELETE FROM task_group_view_node_orders WHERE node_type = 'task' AND node_key IN (
      SELECT json_array(workspace_key, task_id) FROM tasks WHERE deleted = 1
      UNION ALL SELECT workspace_key FROM tasks WHERE deleted = 1
    );`);
}

export function deleteTaskGroupingReferences(
  database: DatabaseSync,
  workspaceKey: string,
  taskId: string,
): void {
  database
    .prepare("DELETE FROM task_group_members WHERE workspace_key = ? AND task_id = ?")
    .run(workspaceKey, taskId);
  database
    .prepare(
      `DELETE FROM task_group_view_node_orders WHERE node_type = 'task' AND node_key IN (?, ?)`,
    )
    .run(JSON.stringify([workspaceKey, taskId]), workspaceKey);
}

function nextTopOrder(database: DatabaseSync): number {
  const row = database
    .prepare("SELECT MIN(sort_order) AS first FROM task_group_view_node_orders")
    .get() as { first: number | null };
  return (row.first ?? GROUPED_TASK_ORDER_STEP * 2) - GROUPED_TASK_ORDER_STEP;
}

// 批量移动时仅编译一次，Statement 的生命周期不超过本次写事务。
export function prepareTopOrder(database: DatabaseSync) {
  return database.prepare(`INSERT INTO task_group_view_node_orders (node_type,node_key,sort_order,created_at,updated_at)
 VALUES (?, ?, ?, ?, ?) ON CONFLICT(node_type,node_key) DO UPDATE SET
 sort_order = excluded.sort_order, updated_at = excluded.updated_at`);
}

export function ensureSystemGroup(
  database: DatabaseSync,
  meta: ZCodeGroupedTaskRef,
  kind: "cron" | "off-peak",
): void {
  const key = resolveWorkspaceKey(meta);
  if (kind === "off-peak" && isRemoteWorkspaceIdentity(key)) return;
  const id = kind === "cron" ? CRON_DEFAULT_GROUP_ID : OFF_PEAK_DEFAULT_GROUP_ID;
  const now = Date.now();
  database
    .prepare(
      `INSERT OR IGNORE INTO task_groups (group_id,title,color,created_at,updated_at) VALUES (?,?,?,?,?)`,
    )
    .run(id, kind, kind === "cron" ? "blue" : "purple", now, now);
  database
    .prepare(`INSERT OR IGNORE INTO task_group_view_node_orders (node_type,node_key,sort_order,created_at,updated_at)
   VALUES ('group', ?, ?, ?, ?)`)
    .run(id, nextTopOrder(database), now, now);
  database
    .prepare(`INSERT OR IGNORE INTO task_group_members (group_id,workspace_key,workspace_path,workspace_identity,task_id,sort_order,added_at,created_at,updated_at)
   VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`)
    .run(id, key, meta.workspacePath, meta.workspaceIdentity ?? null, meta.taskId, now, now, now);
}

export function createTaskGroup(
  database: DatabaseSync,
  params?: { title?: string; color?: ZCodeTaskGroupColor },
): ZCodeTaskGroup {
  const now = Date.now();
  const id = `task-group-${randomUUID()}`;
  const title = params?.title?.trim() || "New Group";
  const color = params?.color ?? DEFAULT_TASK_GROUP_COLOR;
  database
    .prepare(
      "INSERT INTO task_groups (group_id,title,color,created_at,updated_at) VALUES (?,?,?,?,?)",
    )
    .run(id, title, color, now, now);
  prepareTopOrder(database).run("group", id, nextTopOrder(database), now, now);
  return { id, title, color, createdAt: now, updatedAt: now };
}

export function updateTaskGroup(
  database: DatabaseSync,
  params: { groupId: string; title: string } | { groupId: string; color: ZCodeTaskGroupColor },
): ZCodeTaskGroup {
  if ("color" in params && !isTaskGroupColor(params.color)) throw new Error("Task group 颜色无效");
  const column = "title" in params ? "title" : "color";
  const value = "title" in params ? params.title.trim() || "New Group" : params.color;
  const row = database
    .prepare(`UPDATE task_groups SET ${column} = ?, updated_at = ? WHERE group_id = ?
   RETURNING group_id, title, color, created_at, updated_at`)
    .get(value, Date.now(), params.groupId) as TaskGroupRow | undefined;
  if (!row)
    throw new Error(
      column === "title" ? "Task group 不存在，无法重命名" : "Task group 不存在，无法更新颜色",
    );
  return rowToTaskGroup(row);
}

export function deleteTaskGroup(database: DatabaseSync, groupId: string): void {
  const members = database
    .prepare("SELECT * FROM task_group_members WHERE group_id = ?")
    .all(groupId) as unknown as TaskGroupMemberRow[];
  if (members.length) {
    members.sort(compareGroupMembers);
    const { position } = database
      .prepare(
        `SELECT COALESCE(
            (SELECT sort_order FROM task_group_view_node_orders WHERE node_type = 'group' AND node_key = ?),
            MAX(sort_order) + ?, 0
          ) AS position FROM task_group_view_node_orders`,
      )
      .get(groupId, GROUPED_TASK_ORDER_STEP) as { position: number };
    const { next } = database
      .prepare(
        "SELECT MIN(sort_order) AS next FROM task_group_view_node_orders WHERE sort_order > ?",
      )
      .get(position) as { next: number | null };
    const gap =
      next === null ? GROUPED_TASK_ORDER_STEP : Math.floor((next - position) / members.length);
    const now = Date.now();
    if (gap === 0) {
      database
        .prepare(
          "UPDATE task_group_view_node_orders SET sort_order = sort_order + ?, updated_at = ? WHERE sort_order > ?",
        )
        .run(members.length * GROUPED_TASK_ORDER_STEP, now, position);
    }
    const top = prepareTopOrder(database);
    members.forEach((member, index) =>
      top.run(
        "task",
        JSON.stringify([member.workspace_key, member.task_id]),
        position + (gap || GROUPED_TASK_ORDER_STEP) * index,
        now,
        now,
      ),
    );
  }
  const result = database.prepare("DELETE FROM task_groups WHERE group_id = ?").run(groupId);
  if (result.changes === 0) {
    throw new Error("Task group 不存在，无法删除");
  }
  database
    .prepare(
      `DELETE FROM task_group_view_node_orders
          WHERE node_type = 'group' AND node_key = ?`,
    )
    .run(groupId);
}

export function initializeGroupedTaskAtTop(
  database: DatabaseSync,
  ref: ZCodeGroupedTaskRef,
): boolean {
  const now = Date.now();
  const result = database
    .prepare(`INSERT INTO task_group_view_node_orders (node_type,node_key,sort_order,created_at,updated_at)
   SELECT 'task',?,COALESCE((SELECT MIN(sort_order) FROM task_group_view_node_orders), ? * 2) - ?, ?, ?
   FROM tasks AS t WHERE t.workspace_key = ? AND t.task_id = ? AND deleted=0 AND archived=0 AND pinned=0
   AND NOT EXISTS (SELECT 1 FROM task_group_members AS m WHERE m.workspace_key=t.workspace_key AND m.task_id=t.task_id)
   ON CONFLICT(node_type,node_key) DO NOTHING`)
    .run(
      taskOrderNodeKey(ref),
      GROUPED_TASK_ORDER_STEP,
      GROUPED_TASK_ORDER_STEP,
      now,
      now,
      resolveWorkspaceKey(ref),
      ref.taskId,
    );
  return result.changes !== 0;
}
