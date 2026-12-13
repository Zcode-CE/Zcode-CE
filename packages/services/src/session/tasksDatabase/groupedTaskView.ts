import type { DatabaseSync } from "node:sqlite";
import { CRON_DEFAULT_GROUP_ID, resolveWorkspaceKey, type ZCodeProvider } from "@zcode/shared";
import type {
  ZCodeGroupedTaskRef,
  ZCodeGroupedTaskView,
  ZCodeGroupedTaskViewNode,
  ZCodeGroupedTaskViewQuery,
  ZCodeGroupedTaskViewStructure,
  ZCodeGroupedTaskViewStructureMember,
  ZCodeGroupedTaskViewStructureTopOrder,
  ZCodeTaskGroup,
  ZCodeTaskGroupColor,
  ZCodeTaskListItem,
} from "#src/session/zcodeTaskListTypes.js";
import { normalizeWorkspaceKeys, rowToTaskListItem } from "./taskIndexQueries.js";
import { TASK_META_COLUMNS, type TaskIndexRow } from "./taskIndexRows.js";

export const GROUPED_TASK_ORDER_STEP = 1000;
export const DEFAULT_TASK_GROUP_COLOR: ZCodeTaskGroupColor = "gray";

export interface TaskGroupRow {
  group_id: string;
  title: string;
  color: string;
  created_at: number;
  updated_at: number;
}

export interface TaskGroupMemberRow {
  group_id: string;
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  task_id: string;
  sort_order: number | null;
  added_at: number;
}

export interface TaskGroupViewNodeOrderRow {
  node_type: "group" | "task";
  node_key: string;
  sort_order: number;
}

interface TaskGroupWorkspaceBootstrapRow {
  workspace_key: string;
  group_id: string | null;
}

export function isTaskGroupColor(value: string): value is ZCodeTaskGroupColor {
  return (
    value === "gray" ||
    value === "red" ||
    value === "orange" ||
    value === "yellow" ||
    value === "green" ||
    value === "blue" ||
    value === "purple"
  );
}

export function rowToTaskGroup(row: TaskGroupRow): ZCodeTaskGroup {
  return {
    id: row.group_id,
    title: row.title,
    color: isTaskGroupColor(row.color) ? row.color : DEFAULT_TASK_GROUP_COLOR,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function taskNodeKey(ref: ZCodeGroupedTaskRef): string {
  return `${resolveWorkspaceKey(ref)}\u0000${ref.taskId}`;
}

// 仅在内存键里使用 NUL；SQLite 文本键用 JSON 元组，不能按分隔符拆工作区路径。
export function taskOrderNodeKey(ref: ZCodeGroupedTaskRef): string {
  return JSON.stringify([resolveWorkspaceKey(ref), ref.taskId]);
}

function topNodeKey(node: ZCodeGroupedTaskViewNode): string {
  return node.type === "group" ? `group:${node.group.id}` : `task:${taskOrderNodeKey(node.task)}`;
}

function compareGroupedNodes(
  left: ZCodeGroupedTaskViewNode,
  right: ZCodeGroupedTaskViewNode,
): number {
  const leftOrder = left.sortOrder ?? 0;
  const rightOrder = right.sortOrder ?? 0;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return topNodeKey(left).localeCompare(topNodeKey(right));
}

function compareCronGroupTasks(left: ZCodeTaskListItem, right: ZCodeTaskListItem): number {
  // cron 系统分组固定按创建时间倒序：最新的定时任务结果始终展示在最前面，
  // 不参与用户手动排序（sort_order），新 session 到达时天然排到组顶部。
  if (right.createdAt !== left.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return taskNodeKey(right).localeCompare(taskNodeKey(left));
}

// 未存序的节点排在已有序号之后，按创建（成员加入）时间倒序。与客户端只读投影一致。

type GroupedPosition = { sortOrder: number | null; createdAt: number; key: string };
export function compareGroupedOrder(left: GroupedPosition, right: GroupedPosition): number {
  if (left.sortOrder !== right.sortOrder) {
    if (left.sortOrder === null) return 1;
    if (right.sortOrder === null) return -1;
    return left.sortOrder - right.sortOrder;
  }
  if (left.sortOrder === null && left.createdAt !== right.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return left.key.localeCompare(right.key);
}

export function compareGroupMembers(left: TaskGroupMemberRow, right: TaskGroupMemberRow): number {
  return compareGroupedOrder(
    {
      sortOrder: left.sort_order,
      createdAt: left.added_at,
      key: `${left.workspace_key}\u0000${left.task_id}`,
    },
    {
      sortOrder: right.sort_order,
      createdAt: right.added_at,
      key: `${right.workspace_key}\u0000${right.task_id}`,
    },
  );
}

export function readGroupedRows(database: DatabaseSync, visibleWorkspaceKeys: ReadonlySet<string>) {
  const bootstrap = database
    .prepare(
      "SELECT workspace_key, group_id FROM task_group_workspace_bootstraps WHERE group_id IS NOT NULL",
    )
    .all() as unknown as TaskGroupWorkspaceBootstrapRow[];
  const workspaceByGroup = new Map(bootstrap.map((row) => [row.group_id, row.workspace_key]));
  const groupRows = database
    .prepare("SELECT group_id,title,color,created_at,updated_at FROM task_groups")
    .all() as unknown as TaskGroupRow[];
  const groups = groupRows
    .filter((row) => {
      const key = workspaceByGroup.get(row.group_id);
      return !key || visibleWorkspaceKeys.has(key);
    })
    .map(rowToTaskGroup);
  // 隐藏分组的成员仍需从顶层排除，不能按可见组裁掉成员集合。
  const members = database
    .prepare(
      `SELECT group_id,workspace_key,workspace_path,workspace_identity,task_id,sort_order,added_at FROM task_group_members`,
    )
    .all() as unknown as TaskGroupMemberRow[];
  const orderRows = database
    .prepare("SELECT node_type,node_key,sort_order FROM task_group_view_node_orders")
    .all() as unknown as TaskGroupViewNodeOrderRow[];
  return { groups, members, orderRows };
}

export function readGroupedTaskView(
  database: DatabaseSync,
  params: ZCodeGroupedTaskViewQuery & { provider?: ZCodeProvider },
): ZCodeGroupedTaskView {
  const all = params.includeAllWorkspaces === true;
  const keys = all ? [] : normalizeWorkspaceKeys(params.workspaceScopes);
  const where = ["deleted = 0", "archived = 0", "pinned = 0"];
  if (!all) where.push(`workspace_key IN (${keys.map(() => "?").join(", ")})`);
  const args = keys.slice();
  if (params.provider) {
    where.push("provider = ?");
    args.push(params.provider);
  }
  // 分组和时间线必须读取相同的任务标记，包括只回填了 off_peak_task_id 列的旧索引。
  const activeTasks =
    !all && !keys.length
      ? []
      : (database
          .prepare(`SELECT ${TASK_META_COLUMNS} FROM tasks WHERE ${where.join(" AND ")}`)
          .all(...args) as unknown as TaskIndexRow[]);
  const { groups, members, orderRows } = readGroupedRows(
    database,
    new Set(all ? activeTasks.map((row) => row.workspace_key) : keys),
  );
  const orderByNodeKey = new Map(orderRows.map((row) => [`${row.node_type}:${row.node_key}`, row]));
  const memberByTask = new Map(
    members.map((member) => [`${member.workspace_key}\u0000${member.task_id}`, member]),
  );
  const grouped = new Map<string, { member: TaskGroupMemberRow; task: ZCodeTaskListItem }[]>();
  const nodes: ZCodeGroupedTaskViewNode[] = [];
  for (const row of activeTasks) {
    const task = rowToTaskListItem(row);
    const member = memberByTask.get(`${row.workspace_key}\u0000${row.task_id}`);
    if (member) {
      const list = grouped.get(member.group_id);
      if (list) list.push({ member, task });
      else grouped.set(member.group_id, [{ member, task }]);
      continue;
    }
    const order = orderByNodeKey.get(`task:${taskOrderNodeKey(task)}`);
    nodes.push({ type: "task", task, sortOrder: order?.sort_order });
  }
  for (const group of groups) {
    const list = grouped.get(group.id) ?? [];
    if (group.id === CRON_DEFAULT_GROUP_ID)
      list.sort((a, b) => compareCronGroupTasks(a.task, b.task));
    else list.sort((a, b) => compareGroupMembers(a.member, b.member));
    const order = orderByNodeKey.get(`group:${group.id}`);
    nodes.push({
      type: "group",
      group,
      tasks: list.map((item) => item.task),
      sortOrder: order?.sort_order,
    });
  }
  let nextOrder = orderRows.reduce((max, row) => Math.max(max, row.sort_order), 0);
  const missing = nodes.filter((node) => node.sortOrder === undefined);
  missing.sort((left, right) => {
    const a = left.type === "group" ? left.group : left.task;
    const b = right.type === "group" ? right.group : right.task;
    return b.createdAt - a.createdAt || compareGroupedNodes(left, right);
  });
  for (const node of missing) {
    nextOrder += GROUPED_TASK_ORDER_STEP;
    node.sortOrder = nextOrder;
  }
  nodes.sort(compareGroupedNodes);
  return { nodes };
}

export function readGroupedTaskViewStructure(
  database: DatabaseSync,
  params: Pick<ZCodeGroupedTaskViewQuery, "workspaceScopes">,
): ZCodeGroupedTaskViewStructure {
  const {
    groups,
    members: memberRows,
    orderRows,
  } = readGroupedRows(database, new Set(normalizeWorkspaceKeys(params.workspaceScopes)));
  const members: ZCodeGroupedTaskViewStructureMember[] = memberRows.map((row) => ({
    groupId: row.group_id,
    workspaceKey: row.workspace_key,
    workspacePath: row.workspace_path,
    ...(row.workspace_key !== row.workspace_path || row.workspace_identity === row.workspace_key
      ? { workspaceIdentity: row.workspace_key }
      : {}),
    taskId: row.task_id,
    sortOrder: row.sort_order,
    addedAt: row.added_at,
  }));
  const topLevelOrders: ZCodeGroupedTaskViewStructureTopOrder[] = [];
  for (const row of orderRows) {
    if (row.node_type === "group") {
      topLevelOrders.push({
        type: "group",
        groupId: row.node_key,
        sortOrder: row.sort_order,
      });
      continue;
    }
    // task node_key = JSON.stringify([workspaceKey, taskId])（NUL 分隔在 sqlite TEXT 会被截断）。
    try {
      const parsed = JSON.parse(row.node_key) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        topLevelOrders.push({
          type: "task",
          workspaceKey: parsed[0],
          taskId: parsed[1],
          sortOrder: row.sort_order,
        });
      }
    } catch {
      // 旧的 NUL 分隔键无法可靠还原 taskId，忽略这条排序而非丢弃整个视图。
    }
  }
  return { groups, members, topLevelOrders };
}
