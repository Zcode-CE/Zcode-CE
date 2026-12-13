import type { IZCodeTaskService } from "@zcode/services";
import type { ZCodeWorkspaceTaskListChanged } from "@zcode/shared";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { unreadTaskKey } from "@/lib/unreadTaskCount.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { logger } from "@/logger.js";

type TaskUnreadService = Pick<IZCodeTaskService, "setTaskUnread">;

// 事件可经多路订阅送达，按连接与终态版本判重。时间窗口会让迟到的重放重新制造未读。
const lastTerminalByService = new WeakMap<TaskUnreadService, Map<string, number>>();

export function syncTaskUnreadFromStatusWorkspaceEvent(params: {
  activeWorkspace: { workspacePath: string; workspaceIdentity?: string };
  event: ZCodeWorkspaceTaskListChanged;
  service: TaskUnreadService;
}): void {
  const { activeWorkspace, event, service } = params;
  const task = event.taskMeta;
  if (
    event.reason !== "task_status_changed" ||
    event.unreadSignal !== "background_terminal" ||
    !task ||
    (task.status !== "completed" && task.status !== "error") ||
    (event.taskId && event.taskId !== task.taskId)
  )
    return;

  const workspaceKey = buildTaskWorkspaceKey(event.workspacePath, event.workspaceIdentity);
  const target = {
    taskId: task.taskId,
    workspacePath: event.workspacePath,
    ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
  };
  const key = unreadTaskKey(target);
  let versions = lastTerminalByService.get(service);
  if (!versions) {
    versions = new Map();
    lastTerminalByService.set(service, versions);
  }
  const previous = versions.get(key);
  if (previous != null && previous >= task.updatedAt) return;
  versions.set(key, task.updatedAt);

  // identity 桶尚未水合时不能借用 path 桶的 activeTaskId，否则同路径的远端任务会漏报。
  if (
    (workspaceKey ===
      buildTaskWorkspaceKey(activeWorkspace.workspacePath, activeWorkspace.workspaceIdentity) &&
      useZCodeSessionStore.getState().workspaces[workspaceKey]?.activeTaskId === task.taskId) ||
    (task.unreadAt != null && task.unreadAt >= task.updatedAt)
  )
    return;

  // 即使上次提示未读也要推进版本，让旧通知的 compare-and-clear 无法清掉这一轮。
  // 只接受索引的 task_meta_changed 回流；写入回包可能晚于下一次已读，不能另写本地投影。
  void service.setTaskUnread({ ...target, unread: true }).catch((error: unknown) => {
    if (versions.get(key) === task.updatedAt) versions.delete(key);
    logger.warn("[taskStatusUnreadSync] 持久化后台终态未读失败", target, error);
  });
}
