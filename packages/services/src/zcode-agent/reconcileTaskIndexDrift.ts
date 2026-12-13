// Modified by ZCode: 参考 82a618d4 task-facts，只投影到 CE 既有行，不接管归属或组织态。
import { resolveWorkspaceKey, ZCODE_AGENT_PROVIDER, type ZCodeTaskMeta } from "@zcode/shared";
import {
  SESSIONS_INDEX_RECONCILE_LIMIT,
  taskStatusFromOutcome,
} from "@zcode/shared/zcode-protocol-v4";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { IZCodeAgentService, ZCodeAgentWorkspaceTarget } from "#src/zcode-agent/zcodeAgent.js";

/** 只查冷快照缺席的已有行。列表缺席或 getSession 未命中都不是删除。 */
export async function reconcileTaskIndexDrift(params: {
  target: ZCodeAgentWorkspaceTarget;
  visibleSessionIds: ReadonlySet<string>;
  agentService: Pick<IZCodeAgentService, "reconcileSessionsIndexV4">;
  taskIndexRepo: Pick<TaskIndexRepo, "listTaskMetas" | "updateTaskState">;
  isCurrent: () => boolean;
  onChanged: (
    taskId: string,
    meta: ZCodeTaskMeta | undefined,
    reason: "task_deleted" | "task_title_changed" | "task_status_changed",
  ) => void;
}): Promise<void> {
  const reconcile = params.agentService.reconcileSessionsIndexV4;
  const { target, taskIndexRepo, isCurrent } = params;
  if (!reconcile || !isCurrent()) return;
  const rows = await taskIndexRepo.listTaskMetas({ ...target, provider: ZCODE_AGENT_PROVIDER });
  const workspaceKey = resolveWorkspaceKey(target);
  const batch = new Map<string, ZCodeTaskMeta>();
  let offset = 0;
  while (offset < rows.length && isCurrent()) {
    batch.clear();
    while (offset < rows.length && batch.size < SESSIONS_INDEX_RECONCILE_LIMIT) {
      const row = rows[offset++]!;
      if (
        params.visibleSessionIds.has(row.taskId) ||
        row.workspacePath !== target.workspacePath ||
        resolveWorkspaceKey(row) !== workspaceKey
      )
        continue;
      batch.set(row.taskId, row);
    }
    if (!batch.size) break;
    const result = await reconcile({ ...target, sessionIds: [...batch.keys()] });
    for (const fact of result.sessions) {
      if (!isCurrent()) return;
      const baseline = batch.get(fact.sessionId);
      // 结果没有工作区字段，只允许消费本批明确请求的每个 ID 一次。
      if (!baseline) continue;
      batch.delete(fact.sessionId);
      if (!fact.exists || fact.updatedAt < baseline.updatedAt) continue;

      const status = taskStatusFromOutcome(fact.lastOutcome);
      const acceptTitle = !baseline.titleOverridden && !!fact.title.trim();
      const title = acceptTitle ? fact.title : baseline.title;
      const titleOverridden =
        !!baseline.titleOverridden || (acceptTitle && fact.titleSource === "custom");
      const titleChanged =
        title !== baseline.title || titleOverridden !== !!baseline.titleOverridden;
      const statusChanged = status !== undefined && status !== baseline.status;
      const clearError = status === "completed" && baseline.lastError !== undefined;
      if (
        !fact.deleted &&
        !titleChanged &&
        !statusChanged &&
        !clearError &&
        fact.createdAt === baseline.createdAt &&
        fact.updatedAt === baseline.updatedAt
      )
        continue;

      const meta = await taskIndexRepo.updateTaskState(
        {
          ...target,
          taskId: fact.sessionId,
          patch: fact.deleted
            ? { deleted: true }
            : {
                ...(titleChanged ? { title, titleOverridden } : {}),
                ...(statusChanged ? { status } : {}),
                ...(clearError ? { lastError: undefined } : {}),
                updatedAt: fact.updatedAt,
              },
        },
        { baseline, createdAt: fact.deleted ? baseline.createdAt : fact.createdAt, isCurrent },
      );
      if (!meta || !isCurrent()) continue;
      params.onChanged(
        fact.sessionId,
        fact.deleted ? undefined : meta,
        fact.deleted
          ? "task_deleted"
          : titleChanged && !statusChanged && !clearError
            ? "task_title_changed"
            : "task_status_changed",
      );
    }
  }
}
