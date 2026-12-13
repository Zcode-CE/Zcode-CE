import type {
  ZCodeGroupedTaskRef,
  ZCodeGroupedTaskView,
  ZCodeGroupedTaskViewNode,
  ZCodeGroupedTaskViewOrderInput,
  ZCodeGroupedTaskViewTopLevelNodeRef,
  ZCodeTaskListWorkspaceScope,
} from "@zcode/services";
import { taskKey } from "@/workspace-grouped-tasks/ids.js";

function sameNode(left: ZCodeGroupedTaskViewNode, right: ZCodeGroupedTaskViewNode): boolean {
  if (left === right) return true;
  return left.type === "group"
    ? right.type === "group" && left.group.id === right.group.id
    : right.type === "task" && taskKey(left.task) === taskKey(right.task);
}

function sameTasks(left: ZCodeGroupedTaskRef[], right: ZCodeGroupedTaskRef[]): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((task, index) => {
        const other = right[index]!;
        return task === other || taskKey(task) === taskKey(other);
      }))
  );
}

/** 拖动期间标题和运行态可以变化；只有节点归属或次序变化才会使手势失效。 */
export function sameGroupedOrder(left: ZCodeGroupedTaskView, right: ZCodeGroupedTaskView): boolean {
  return (
    left === right ||
    (left.nodes.length === right.nodes.length &&
      left.nodes.every((node, index) => {
        const other = right.nodes[index]!;
        return (
          sameNode(node, other) &&
          (node.type !== "group" || other.type !== "group" || sameTasks(node.tasks, other.tasks))
        );
      }))
  );
}

function taskRef({
  workspacePath,
  workspaceIdentity,
  taskId,
}: ZCodeGroupedTaskRef): ZCodeGroupedTaskRef {
  return { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), taskId };
}

function topRef(node: ZCodeGroupedTaskViewNode): ZCodeGroupedTaskViewTopLevelNodeRef {
  return node.type === "group"
    ? { type: "group", groupId: node.group.id }
    : { type: "task", task: taskRef(node.task) };
}

/** 只提交发生变化的层。来源取手势开始时的快照，作用域取窗口而不是反推自待写入的行。 */
export function buildGroupedOrderChange(
  origin: ZCodeGroupedTaskView,
  next: ZCodeGroupedTaskView,
  workspaceScopes: ZCodeTaskListWorkspaceScope[],
): ZCodeGroupedTaskViewOrderInput | null {
  const topChanged =
    origin.nodes.length !== next.nodes.length ||
    origin.nodes.some((node, index) => !sameNode(node, next.nodes[index]!));
  const before = new Map<string, ZCodeGroupedTaskRef[]>();
  for (const node of origin.nodes) {
    if (node.type === "group") before.set(node.group.id, node.tasks);
  }
  const previousGroups: ZCodeGroupedTaskViewOrderInput["groups"] = [];
  const groups: ZCodeGroupedTaskViewOrderInput["groups"] = [];
  for (const node of next.nodes) {
    if (node.type !== "group") continue;
    const groupId = node.group.id;
    const tasks = before.get(groupId);
    if (!tasks || sameTasks(tasks, node.tasks)) continue;
    previousGroups.push({ groupId, taskRefs: tasks.map(taskRef) });
    groups.push({ groupId, taskRefs: node.tasks.map(taskRef) });
  }
  if (!topChanged && groups.length === 0) return null;
  return {
    workspaceScopes,
    previous: { topLevelNodes: topChanged ? origin.nodes.map(topRef) : [], groups: previousGroups },
    topLevelNodes: topChanged ? next.nodes.map(topRef) : [],
    groups,
  };
}
