import type { ZCodeTaskMeta } from "@zcode/shared";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { compareZCodeTaskListItems } from "@/lib/taskListOrdering.js";
import { attachTaskListRowActivity, getTaskListRowActivity } from "@/v4/taskListRowActivity.js";

function mergeTaskIndexRowWithSession(
  taskIndexTask: ZCodeTaskMeta,
  sessionTask: ZCodeTaskMeta,
): ZCodeTaskMeta {
  const activity = getTaskListRowActivity(sessionTask);
  const sessionTitle = sessionTask.title.trim();
  const sessionTitleWins =
    sessionTitle.length > 0 &&
    (sessionTask.titleOverridden === true || taskIndexTask.titleOverridden !== true);
  const titleOverridden =
    sessionTask.titleOverridden === true || taskIndexTask.titleOverridden === true
      ? true
      : undefined;
  const merged: ZCodeTaskMeta = {
    ...taskIndexTask,
    title: sessionTitleWins ? sessionTask.title : taskIndexTask.title,
    titleOverridden,
    createdAt: sessionTask.createdAt || taskIndexTask.createdAt,
    updatedAt: (activity?.lastActivityAt ?? sessionTask.updatedAt) || taskIndexTask.updatedAt,
    status:
      sessionTask.status ?? (taskIndexTask.status === "running" ? undefined : taskIndexTask.status),
    forkedFromTaskId: sessionTask.forkedFromTaskId ?? taskIndexTask.forkedFromTaskId,
    // pending interaction 属于当前 session 投影；summary 已到达但字段为空时必须清掉旧持久值。
    pendingInteraction: sessionTask.pendingInteraction,
  };
  return activity ? attachTaskListRowActivity(merged, activity) : merged;
}

/**
 * 以 tasks-index 行为左表做字段级 join。summary 缺失时保留原 task 引用；session-only 冷摘要
 * 不会进入持久列表，新建短窗口由既有 optimistic/live overlay 负责。
 */
export function mergeTaskIndexRowsWithSessions(params: {
  taskIndexItems: ZCodeTaskMeta[];
  sessions: ZCodeTaskMeta[];
}): ZCodeTaskMeta[] {
  if (params.sessions.length === 0 || params.taskIndexItems.length === 0)
    return params.taskIndexItems;
  const sessionByEntityKey = new Map<string, ZCodeTaskMeta>();
  for (const session of params.sessions)
    sessionByEntityKey.set(buildTaskEntityKey(session), session);
  return params.taskIndexItems.map((task) => {
    const session = sessionByEntityKey.get(buildTaskEntityKey(task));
    return session ? mergeTaskIndexRowWithSession(task, session) : task;
  });
}

export function buildWorkspaceTaskGroups(
  taskIndexItems: ZCodeTaskMeta[],
  sessions: ZCodeTaskMeta[],
  sortBy: "created" | "updated",
) {
  const groups = new Map<string, ZCodeTaskMeta[]>();
  for (const row of mergeTaskIndexRowsWithSessions({ taskIndexItems, sessions })) {
    const key = buildTaskWorkspaceKey(row.workspacePath, row.workspaceIdentity);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const compare = (a: ZCodeTaskMeta, b: ZCodeTaskMeta) => compareZCodeTaskListItems(a, b, sortBy);
  for (const group of groups.values()) group.sort(compare);
  return groups;
}
