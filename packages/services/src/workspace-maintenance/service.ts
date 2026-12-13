import { isAbsolute } from "node:path";
import type {
  IWorkspaceMaintenanceService,
  WorkspacePurgeCategoryId,
  WorkspacePurgeCounts,
  WorkspacePurgeMeasure,
  WorkspacePurgeResult,
  WorkspacePurgeSkipped,
  WorkspaceRef,
} from "./contract.js";
import type { WorkspaceMaintenancePorts } from "./ports.js";
import { resolveWorkspaceMaintenanceKey } from "./key.js";

/**
 * 清理编排（唯一 owner：本服务）。
 *
 * 顺序：先删清单内数据，注册表行最后删。中途失败时数据已删、行还在，
 * 重试幂等；反过来会留下不可见孤儿（不可枚举但占盘，重新打开目录又冒出来）。
 * 全局互斥：同一时刻只允许一个 purge，避免两个窗口同时删同一/不同工作区。
 */
const RUNNING_REASON = "workspace_running";

export function createWorkspaceMaintenance(
  ports: WorkspaceMaintenancePorts,
): IWorkspaceMaintenanceService {
  const now = ports.now ?? (() => Date.now());
  const skipped: readonly WorkspacePurgeSkipped[] = [
    { id: "cliSessions" },
    { id: "subagentTranscripts" },
    { id: "memory" },
    { id: "mcpTrust" },
    { id: "hookTrust" },
  ];

  async function measureCategories(ref: Required<WorkspaceRef>): Promise<WorkspacePurgeCounts> {
    const key = resolveWorkspaceMaintenanceKey(ref);
    const database = ports.database;
    const counts: WorkspacePurgeCounts = {
      tasks: await database.measure("tasks", key),
      taskGroups: await database.measureEmptyTaskGroups(key),
      automations: await database.measure("automations", key),
      automationRuns: await database.measure("automationRuns", key),
      offPeakTasks: await database.measure("offPeakTasks", key),
      workspaceRegistry: await database.measureRegistryRow(key),
    };
    if (ports.files) {
      const files = await ports.files.measure(ref);
      counts.legacySnapshots = files.legacySnapshots;
      counts.checkpoints = files.checkpoints;
    }
    counts.workspaceSettings = await ports.settings.measure(key);
    return counts;
  }

  return {
    async measureWorkspace(ref) {
      const resolved = resolveWorkspaceMaintenanceRef(ref);
      const key = resolveWorkspaceMaintenanceKey(resolved);
      const counts = await measureCategories(resolved);
      const measure: WorkspacePurgeMeasure = {
        workspaceKey: key,
        running: await ports.activity.hasRunningWork(key),
        categories: Object.entries(counts)
          .filter(([, count]) => (count ?? 0) > 0)
          .map(([id, count]) => ({ id: id as WorkspacePurgeCategoryId, count: count ?? 0 })),
        skipped,
      };
      return measure;
    },

    async purgeWorkspace(ref) {
      const resolved = resolveWorkspaceMaintenanceRef(ref);
      const key = resolveWorkspaceMaintenanceKey(resolved);
      // UI 的按钮不是权限边界。任何显式身份都不是本机目录，也不能把远端键填成路径。
      if (resolved.workspaceIdentity || !isAbsolute(resolved.workspacePath)) {
        throw new Error("workspace_not_local");
      }
      const release = await ports.database.acquirePurgeLock();
      const deleted: WorkspacePurgeCounts = {};
      let completed = false;
      try {
        if (await ports.activity.hasRunningWork(key)) throw new Error(RUNNING_REASON);
        // ① 数据（不含注册表行）。每一步都幂等：已删过的项第二次返回 0。
        for (const category of [
          "tasks",
          "taskGroups",
          "automations",
          "automationRuns",
          "offPeakTasks",
        ] as const) {
          deleted[category] =
            category === "taskGroups"
              ? await ports.database.purgeEmptyTaskGroups(key)
              : await ports.database.purge(category, key);
        }
        if (ports.files) {
          const files = await ports.files.purge(resolved);
          deleted.legacySnapshots = files.legacySnapshots;
          deleted.checkpoints = files.checkpoints;
        }
        deleted.workspaceSettings = await ports.settings.purge(key);
        // ② 注册表行最后删。即使复测失败，已提交的变更也要通知其它窗口。
        deleted.workspaceRegistry = await ports.database.purgeRegistryRow(key);
        ports.registryChanged();
        const remaining = await measureCategories(resolved);
        completed = Object.values(remaining).every((count) => (count ?? 0) === 0);
        const result: WorkspacePurgeResult = { workspaceKey: key, deleted, remaining, completed };
        return result;
      } finally {
        try {
          await ports.audit.record({
            at: now(),
            action: "purge",
            workspaceKey: key,
            deleted,
            completed,
          });
        } finally {
          await release();
        }
      }
    },

    async removeWorkspaceFromList(ref) {
      const key = resolveWorkspaceMaintenanceKey(ref);
      // 删注册表行会被下一次任务索引枚举回填；这里只提交宿主显示偏好。
      const removed = await ports.settings.setHidden(key, true);
      if (removed) ports.registryChanged();
      await ports.audit.record({
        at: now(),
        action: "removeFromList",
        workspaceKey: key,
        deleted: {},
        completed: true,
      });
      return { removed };
    },

    async restoreWorkspaceToList(ref) {
      if (await ports.settings.setHidden(resolveWorkspaceMaintenanceKey(ref), false)) {
        ports.registryChanged();
      }
    },
  };
}

function resolveWorkspaceMaintenanceRef(ref: WorkspaceRef): Required<WorkspaceRef> {
  return {
    workspacePath: ref.workspacePath,
    workspaceIdentity: ref.workspaceIdentity?.trim() ?? "",
  };
}
