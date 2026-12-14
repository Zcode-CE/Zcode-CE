import type { DatabaseSync } from "node:sqlite";
import { resolveWorkspaceKey, type ZCodeProvider } from "@zcode/shared";
import type {
  ZCodeGroupedTaskRef,
  ZCodeGroupedTaskView,
  ZCodeGroupedTaskViewOrderInput,
} from "#src/session/zcodeTaskListTypes.js";
import type { TaskIndexRow } from "./taskIndexRows.js";
import { normalizeWorkspaceKeys } from "./taskIndexQueries.js";
import {
  GROUPED_TASK_ORDER_STEP,
  compareGroupedOrder,
  readGroupedRows,
  readGroupedTaskView,
  taskNodeKey,
  taskOrderNodeKey,
  type TaskGroupViewNodeOrderRow,
  type TaskGroupMemberRow,
} from "./groupedTaskView.js";
import { prepareTopOrder } from "./taskGroups.js";
import { prepareMarkTaskOrganized } from "./taskGroupAdmissions.js";

const GROUPED_WORKSPACE_BOOTSTRAP_ONCE_KEY = "__zcode_internal_grouped_workspace_bootstrap_once__";

interface GroupedOrderEntry {
  nodeType: "task" | "group";
  nodeKey: string;
  key: string;
  parent: string | null;
  sortOrder: number | null;
  createdAt: number;
  task?: ZCodeGroupedTaskRef;
}

function groupedOrderSlots(
  parent: string | null,
  list: GroupedOrderEntry[],
  members: TaskGroupMemberRow[],
  orderRows: TaskGroupViewNodeOrderRow[],
): number[] {
  // 同层拖动交换可见槽，未提交的成员保留原位。跨层新插入则优先用锚点间的空槽，
  // 否则插入组首会把原来的首行挤到隐藏成员之后。
  const slots: number[] = [];
  for (const entry of list) {
    if (entry.parent === parent && entry.sortOrder !== null) slots.push(entry.sortOrder);
  }
  slots.sort((a, b) => a - b);
  if (slots.length === list.length && !slots.some((slot, index) => slot === slots[index - 1]))
    return slots;
  const occupied = new Set<number>();
  let min = 0;
  let max = 0;
  for (const row of parent === null ? orderRows : members) {
    if ("group_id" in row && row.group_id !== parent) continue;
    if (row.sort_order === null) continue;
    occupied.add(row.sort_order);
    min = Math.min(min, row.sort_order);
    max = Math.max(max, row.sort_order);
  }
  const result: number[] = [];
  let cursor = 0;
  for (const entry of list) {
    const right = slots[cursor];
    const left = result.at(-1);
    if (right === undefined) {
      max += GROUPED_TASK_ORDER_STEP;
      result.push(max);
      continue;
    }
    if (entry.parent !== parent || entry.sortOrder === null) {
      let slot = left === undefined ? min - GROUPED_TASK_ORDER_STEP : left + 1;
      while (slot < right && occupied.has(slot)) slot++;
      if (slot < right) {
        result.push(slot);
        continue;
      }
    }
    // 历史数据可能已有重复序号，或两槽间已无空位：只顺延本次提交的可见行。
    result.push(right);
    do {
      cursor++;
    } while (slots[cursor] === right);
  }
  return result;
}

export function applyGroupedTaskViewOrder(
  database: DatabaseSync,
  params: ZCodeGroupedTaskViewOrderInput & { provider?: ZCodeProvider },
): ZCodeGroupedTaskView {
  const workspaceKeys = new Set(normalizeWorkspaceKeys(params.workspaceScopes));
  const now = Date.now();
  // 校验和写入必须共用一个数据库快照。另一窗口可能在手势期间已移动、隐藏或删除任务；
  // 只比较本次手势涉及的引用，未加载的工作区与分页外的成员都不构成删除指令。
  const { groups, members, orderRows } = readGroupedRows(database, workspaceKeys);
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const memberByKey = new Map(
    members.map((member) => [`${member.workspace_key}\u0000${member.task_id}`, member]),
  );
  const orderByKey = new Map(
    orderRows.map((row) => [`${row.node_type}:${row.node_key}`, row.sort_order]),
  );
  const readTask = database.prepare(
    `SELECT workspace_path, workspace_identity, provider, created_at FROM tasks
         WHERE workspace_key = ? AND task_id = ? AND deleted = 0 AND pinned = 0 AND archived = 0`,
  );
  const entries = new Map<string, GroupedOrderEntry>();
  const taskEntry = (ref: ZCodeGroupedTaskRef): GroupedOrderEntry | null => {
    const scope = resolveWorkspaceKey(ref);
    if (!workspaceKeys.has(scope)) throw new Error("Grouped task order 包含当前 scope 外的 task");
    const nodeKey = taskOrderNodeKey(ref);
    const key = `task:${nodeKey}`;
    const existing = entries.get(key);
    if (existing) return existing;
    const row = readTask.get(scope, ref.taskId) as
      | Pick<TaskIndexRow, "workspace_path" | "workspace_identity" | "provider" | "created_at">
      | undefined;
    if (!row) throw new Error("Grouped task order 包含不可见 task");
    if (params.provider && row.provider !== params.provider) {
      // 旧客户端可能携带历史 provider 的行；不让这些行参与排序，也不删除其归属。
      if (!params.previous) return null;
      throw new Error("Grouped task order 包含不可见 provider");
    }
    const member = memberByKey.get(taskNodeKey(ref));
    if (member && !groupById.has(member.group_id))
      throw new Error("Grouped task order 的来源组不可见");
    const entry: GroupedOrderEntry = {
      nodeType: "task",
      nodeKey,
      key: member ? taskNodeKey(ref) : key,
      parent: member?.group_id ?? null,
      sortOrder: member ? member.sort_order : (orderByKey.get(key) ?? null),
      createdAt: member?.added_at ?? row.created_at,
      task: {
        workspacePath: row.workspace_path,
        workspaceIdentity:
          // 用校验通过的主键写成员。旧 identity 列可能指向同路径的另一远端。
          scope !== row.workspace_path || row.workspace_identity === scope ? scope : undefined,
        taskId: ref.taskId,
      },
    };
    entries.set(key, entry);
    return entry;
  };
  const resolveOrder = (order: NonNullable<ZCodeGroupedTaskViewOrderInput["previous"]>) => {
    const byParent = new Map<string | null, GroupedOrderEntry[]>();
    const seen = new Set<GroupedOrderEntry>();
    const append = (list: GroupedOrderEntry[], entry: GroupedOrderEntry | null) => {
      if (!entry) return;
      if (seen.has(entry)) throw new Error("Grouped task order 包含重复节点");
      seen.add(entry);
      list.push(entry);
    };
    const top: GroupedOrderEntry[] = [];
    byParent.set(null, top);
    for (const node of order.topLevelNodes) {
      if (node.type === "task") {
        append(top, taskEntry(node.task));
        continue;
      }
      const group = groupById.get(node.groupId);
      if (!group) throw new Error("Grouped task order 包含不存在的 group");
      const key = `group:${group.id}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = {
          nodeType: "group",
          nodeKey: group.id,
          key,
          parent: null,
          sortOrder: orderByKey.get(key) ?? null,
          createdAt: group.createdAt,
        };
        entries.set(key, entry);
      }
      append(top, entry);
    }
    for (const { groupId, taskRefs } of order.groups) {
      if (!groupById.has(groupId) || byParent.has(groupId)) {
        throw new Error("Grouped task order 包含无效或重复的 group");
      }
      const list: GroupedOrderEntry[] = [];
      byParent.set(groupId, list);
      for (const task of taskRefs) append(list, taskEntry(task));
    }
    return { byParent, seen };
  };

  const next = resolveOrder(params);
  if (params.previous) {
    const previous = resolveOrder(params.previous);
    if (previous.seen.size !== entries.size || next.seen.size !== entries.size) {
      throw new Error("Grouped task order 操作前后节点不一致");
    }
    for (const [parent, list] of previous.byParent) {
      for (const [index, entry] of list.entries()) {
        const before = list[index - 1];
        if (entry.parent !== parent || (before && compareGroupedOrder(before, entry) > 0)) {
          throw new Error("Grouped task order 已过期，请刷新后重试");
        }
      }
    }
  }

  const markWorkspaceBootstrapDisabled = database.prepare(
    `INSERT INTO task_group_workspace_bootstraps (
          workspace_key,
          group_id,
          created_at,
          updated_at
        ) VALUES (?, NULL, ?, ?)
        ON CONFLICT(workspace_key) DO UPDATE SET
          updated_at = excluded.updated_at`,
  );
  // 保留旧客户端识别的标记，避免其首次查询按工作区自动重建成员关系。
  markWorkspaceBootstrapDisabled.run(GROUPED_WORKSPACE_BOOTSTRAP_ONCE_KEY, now, now);
  const deleteMembership = database.prepare(
    `DELETE FROM task_group_members
        WHERE workspace_key = ? AND task_id = ?`,
  );
  const upsertMembership = database.prepare(
    `INSERT INTO task_group_members (
          group_id,
          workspace_key,
          workspace_path,
          workspace_identity,
          task_id,
          sort_order,
          added_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_key, task_id) DO UPDATE SET
          group_id = excluded.group_id,
          workspace_path = excluded.workspace_path,
          workspace_identity = excluded.workspace_identity,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`,
  );
  const upsertTop = prepareTopOrder(database);
  const markOrganized = prepareMarkTaskOrganized(database);
  const deleteTaskOrder = database.prepare(
    "DELETE FROM task_group_view_node_orders WHERE node_type = 'task' AND node_key = ?",
  );
  for (const [parent, list] of next.byParent) {
    const slots = groupedOrderSlots(parent, list, members, orderRows);
    for (const [index, entry] of list.entries()) {
      const sortOrder = slots[index]!;
      if (entry.parent === parent && entry.sortOrder === sortOrder) continue;
      const task = entry.task;
      // 只标记实际移动的任务，不能把同屏的未移动节点或分页外成员都当成用户已整理。
      if (task) markOrganized?.run(resolveWorkspaceKey(task), task.taskId);
      if (parent === null) {
        if (task && entry.parent !== null)
          deleteMembership.run(resolveWorkspaceKey(task), task.taskId);
        upsertTop.run(entry.nodeType, entry.nodeKey, sortOrder, now, now);
      } else if (task) {
        if (entry.parent === null) deleteTaskOrder.run(entry.nodeKey);
        upsertMembership.run(
          parent,
          resolveWorkspaceKey(task),
          task.workspacePath,
          task.workspaceIdentity ?? null,
          task.taskId,
          sortOrder,
          now,
          now,
          now,
        );
      }
    }
  }
  return readGroupedTaskView(database, params);
}
