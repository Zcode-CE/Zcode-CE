import { createServiceDescriptor } from "#src/descriptors.js";
import { ServiceChannels } from "@zcode/shared";

/**
 * 工作区显示与数据清理（docs/development/workspace-registry.md §2.5）。
 *
 * 单元 = workspaceKey（`workspaceIdentity?.trim() || workspacePath`），不引入 project 实体。
 * 显示偏好只改变注册表投影；本机清理是独立的不可撤销操作，不撤销授权。
 */

/** 可清理项。registry 必须最后删（否则会留下不可见孤儿数据）。 */
export type WorkspacePurgeCategoryId =
  | "tasks"
  | "taskGroups"
  | "automations"
  | "automationRuns"
  | "offPeakTasks"
  | "legacySnapshots"
  | "checkpoints"
  | "workspaceSettings"
  | "workspaceRegistry";

/** 明确不删的项及原因：既不计数为删除，也不在结果里伪装成已完成。 */
export type WorkspacePurgeSkippedId =
  | "cliSessions"
  | "subagentTranscripts"
  | "memory"
  | "mcpTrust"
  | "hookTrust";

export interface WorkspacePurgeCategoryMeasure {
  id: WorkspacePurgeCategoryId;
  /** 该工作区命中的条目数（目录类按文件数）。 */
  count: number;
}

export interface WorkspacePurgeSkipped {
  /**
   * 不删项 id。文案由 UI 按 `settings.workspaceManagement.skipped.<id>` 本地化——
   * 服务层不持有语言。
   */
  id: WorkspacePurgeSkippedId;
}

export interface WorkspacePurgeMeasure {
  workspaceKey: string;
  /** 该工作区是否正在运行（有运行中的任务 / 自动化 / 闲时任务）⇒ 拒绝删除。 */
  running: boolean;
  categories: readonly WorkspacePurgeCategoryMeasure[];
  /** 本次清理保留的数据和授权。 */
  skipped: readonly WorkspacePurgeSkipped[];
}

export type WorkspacePurgeCounts = Partial<Record<WorkspacePurgeCategoryId, number>>;

export interface WorkspacePurgeResult {
  workspaceKey: string;
  /** 本次实际删除的计数（幂等重试时第二次为 0）。 */
  deleted: WorkspacePurgeCounts;
  /** 删除后重新测量的剩余计数（全 0 表示已删净）。 */
  remaining: WorkspacePurgeCounts;
  /** 是否已删净（remaining 全 0）。 */
  completed: boolean;
}

export interface WorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IWorkspaceMaintenanceService {
  measureWorkspace(ref: WorkspaceRef): Promise<WorkspacePurgeMeasure>;
  purgeWorkspace(ref: WorkspaceRef): Promise<WorkspacePurgeResult>;
  removeWorkspaceFromList(ref: WorkspaceRef): Promise<{ removed: boolean }>;
  /** 仅在用户显式成功打开该目录后调用，恢复标签不调用。 */
  restoreWorkspaceToList(ref: WorkspaceRef): Promise<void>;
}

export const IWorkspaceMaintenanceService = createServiceDescriptor<IWorkspaceMaintenanceService>(
  ServiceChannels.WorkspaceMaintenance,
);
