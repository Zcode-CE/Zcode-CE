import type { ZCodeTaskMeta } from "@zcode/shared";
import { compareIndexedTasks } from "@zcode/shared/zcode-protocol-v4";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

type TaskListTimeSortBy = "created" | "updated";

/**
 * 两层任务排序：运行任务整体置顶并按创建时间稳定排序，非运行任务再服从用户的时间偏好。
 *
 * 并发运行的原 task 与 fork child 会交替刷新 updatedAt。若 running 层仍读取
 * updatedAt（包括次级排序），每个流式/工具事件都会让两行互换位置。
 * 运行层的成员既包括回合在跑的 task，也包括挂着后台工作（如动态工作流 run）的 task：
 * 后者回合已收口但活动时间仍被后台事件推进，不进运行层就会重演同一类换位。
 */
export function compareZCodeTaskListItems(
  left: ZCodeTaskMeta,
  right: ZCodeTaskMeta,
  sortBy: TaskListTimeSortBy,
): number {
  const leftRunning = isTaskListRowActive(left);
  const rightRunning = isTaskListRowActive(right);
  if (leftRunning !== rightRunning) {
    return leftRunning ? -1 : 1;
  }
  if (leftRunning) {
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    // running 层禁止以 updatedAt 决胜；taskId 是不会随事件变化的稳定 tie-break。
    return right.taskId.localeCompare(left.taskId);
  }
  return compareIndexedTasks(left, right, sortBy);
}
