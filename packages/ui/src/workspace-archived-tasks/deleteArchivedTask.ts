import type { IZCodeTaskService } from "@zcode/services";
import type { ArchivedTaskDeletionTarget } from "@/lib/archivedTaskDeletion.js";

/** 确认弹窗打开期间其它客户端可能已恢复该任务，只有条件删除成功才清理草稿与缓存。 */
export async function deleteArchivedTask<T extends ArchivedTaskDeletionTarget>(
  service: Pick<IZCodeTaskService, "deleteArchivedTask">,
  target: T,
  onDeleted: (target: T) => void,
) {
  const deleted = await service.deleteArchivedTask(target);
  if (deleted) onDeleted(target);
  return deleted;
}
