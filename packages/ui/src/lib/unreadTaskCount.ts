import type { ZCodeTaskListQuery, ZCodeTaskListWorkspaceScope } from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";

/** 角标和未读视图共享同一条无分页查询。先按索引成员筛选，不能先截断时间线再找未读。 */
export function buildUnreadTaskQuery(
  workspaceScopes: ZCodeTaskListWorkspaceScope[],
): ZCodeTaskListQuery {
  return { kind: "active", onlyUnread: true, workspaceScopes, sortBy: "updated" };
}

/** 同一工作区可以同时打开在多个窗口；IPC 传任务键而非窗口总数。 */
export function unreadTaskKey(
  task: Pick<ZCodeTaskMeta, "workspacePath" | "workspaceIdentity" | "taskId">,
): string {
  return JSON.stringify([task.workspaceIdentity?.trim() || task.workspacePath, task.taskId]);
}
