// Grouped 客户端投影：服务端回原始分组结构，tasks-index task rows 决定持久行，
// sessions-index 只补实时 activity/detail，最终拼出旧 ZCodeGroupedTaskView 同形结果。
// 缺序的节点只在内存补序。手动排序仅提交变化的层，不能把可见列表当作完整索引。
import type {
  ZCodeGroupedTaskView,
  ZCodeGroupedTaskViewNode,
  ZCodeGroupedTaskViewStructure,
  ZCodeTaskListItem,
} from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { mergeTaskIndexRowsWithSessions } from "@/v4/buildTaskListResultFromSessions.js";

// 与 taskIndexRepo GROUPED_TASK_ORDER_STEP 对齐。
const GROUPED_TASK_ORDER_STEP = 1000;

function memberTaskKey(params: { workspaceKey: string; taskId: string }): string {
  return `${params.workspaceKey}\u0000${params.taskId}`;
}

function taskKeyOf(task: ZCodeTaskMeta): string {
  return memberTaskKey({
    workspaceKey: buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    taskId: task.taskId,
  });
}

/** 与 taskIndexRepo.taskOrderNodeKey 对齐（node_key = JSON.stringify([workspaceKey, taskId]）。 */
function taskOrderMapKey(task: ZCodeTaskMeta): string {
  return `task:${JSON.stringify([
    buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
    task.taskId,
  ])}`;
}

function nodeMapKey(node: ZCodeGroupedTaskViewNode): string {
  return node.type === "group" ? `group:${node.group.id}` : taskOrderMapKey(node.task);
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
  return nodeMapKey(left).localeCompare(nodeMapKey(right));
}

interface BuildGroupedTaskViewParams {
  structure: ZCodeGroupedTaskViewStructure;
  /** listTasks 返回的常规任务，不包括置顶、归档和删除行。 */
  taskIndexItems: ZCodeTaskMeta[];
  /** sessions-index 派生的会话 activity/detail，只 enrich 命中的持久行。 */
  sessions: ZCodeTaskMeta[];
}

/** 客户端 join：分组结构 + task rows + session details → 与旧 listGroupedTaskView 同形的视图。 */
export function buildGroupedTaskViewFromSessions(
  params: BuildGroupedTaskViewParams,
): ZCodeGroupedTaskView {
  const { structure } = params;
  const activeTaskByKey = new Map<string, ZCodeTaskListItem>();
  const taskRows = mergeTaskIndexRowsWithSessions({
    taskIndexItems: params.taskIndexItems,
    sessions: params.sessions,
  });
  for (const [index, task] of taskRows.entries()) {
    // 与写入时复验来源的排序基准一致；实时摘要的时间不能改变缺序节点的相对位置。
    const createdAt = params.taskIndexItems[index]!.createdAt;
    activeTaskByKey.set(
      taskKeyOf(task),
      task.createdAt === createdAt ? task : { ...task, createdAt },
    );
  }

  // 从顶层候选中取走全部成员，包括暂时不可见的历史工作区组。
  const membersByGroupId = new Map<
    string,
    Array<{
      task: ZCodeTaskListItem;
      key: string;
      sortOrder: number | null;
      addedAt: number;
    }>
  >();
  for (const member of structure.members) {
    const key = memberTaskKey(member);
    const task = activeTaskByKey.get(key);
    if (!task) continue;
    activeTaskByKey.delete(key);
    const groupMembers = membersByGroupId.get(member.groupId) ?? [];
    groupMembers.push({ task, key, sortOrder: member.sortOrder, addedAt: member.addedAt });
    membersByGroupId.set(member.groupId, groupMembers);
  }
  const topOrderByMapKey = new Map<string, number>();
  for (const order of structure.topLevelOrders) {
    const mapKey =
      order.type === "group"
        ? `group:${order.groupId}`
        : `task:${JSON.stringify([order.workspaceKey, order.taskId])}`;
    topOrderByMapKey.set(mapKey, order.sortOrder);
  }

  const nodes: ZCodeGroupedTaskViewNode[] = structure.groups.map((group) => {
    const groupMembers = membersByGroupId.get(group.id) ?? [];
    groupMembers.sort((left, right) => {
      if (left.sortOrder !== right.sortOrder) {
        if (left.sortOrder === null) return 1;
        if (right.sortOrder === null) return -1;
        return left.sortOrder - right.sortOrder;
      }
      if (left.sortOrder === null && left.addedAt !== right.addedAt)
        return right.addedAt - left.addedAt;
      return left.key.localeCompare(right.key);
    });
    const order = topOrderByMapKey.get(`group:${group.id}`);
    return {
      type: "group",
      group,
      tasks: groupMembers.map((member) => member.task),
      ...(order !== undefined ? { sortOrder: order } : {}),
    };
  });

  for (const task of activeTaskByKey.values()) {
    const order = topOrderByMapKey.get(taskOrderMapKey(task));
    nodes.push({
      type: "task",
      task,
      ...(order !== undefined ? { sortOrder: order } : {}),
    });
  }

  // 顶层缺序节点按创建时间倒序，排在所有已存序的节点之后。
  const missingNodes = nodes
    .filter((node) => node.sortOrder === undefined)
    .sort((left, right) => {
      const leftCreated = left.type === "group" ? left.group.createdAt : left.task.createdAt;
      const rightCreated = right.type === "group" ? right.group.createdAt : right.task.createdAt;
      if (rightCreated !== leftCreated) {
        return rightCreated - leftCreated;
      }
      return nodeMapKey(left).localeCompare(nodeMapKey(right));
    });
  let nextSortOrder = structure.topLevelOrders.reduce(
    (max, order) => Math.max(max, order.sortOrder),
    0,
  );
  for (const node of missingNodes) {
    nextSortOrder += GROUPED_TASK_ORDER_STEP;
    node.sortOrder = nextSortOrder;
  }

  nodes.sort(compareGroupedNodes);
  return { nodes };
}
