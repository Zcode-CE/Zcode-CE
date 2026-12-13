import {
  ServiceChannels,
  WORKSPACE_REGISTRY_DEFAULT_VIEW_WINDOW_DAYS,
  selectWorkspaceRegistryDefaultView,
  workspaceRegistryEntrySchema,
  workspaceRegistryListResultSchema,
  type AppSettings,
  type WorkspaceRegistryEntry,
  type WorkspaceRegistryListResult,
} from "@zcode/shared";
import { createServiceDescriptor } from "#src/descriptors.js";

export interface WorkspaceRegistryListParams {
  /** 本客户端显式置顶的 workspaceKey（显示偏好，不参与枚举，只影响默认视图取并集）。 */
  pinnedKeys?: readonly string[];
  /** 覆盖活跃窗口天数；缺省用产品默认（30 天）。 */
  windowDays?: number;
}

export interface IWorkspaceRegistryService {
  /** 宿主回填注册表，返回可见全集和默认视图；枚举不会启动 Agent。 */
  listWorkspaceRegistry(params?: WorkspaceRegistryListParams): Promise<WorkspaceRegistryListResult>;
}

export const IWorkspaceRegistryService = createServiceDescriptor<IWorkspaceRegistryService>(
  ServiceChannels.WorkspaceRegistry,
);

export function createWorkspaceRegistryService(params: {
  listEntries: () => Promise<readonly WorkspaceRegistryEntry[]>;
  readHiddenKeys: () => Promise<AppSettings["hiddenWorkspaceKeys"]>;
  now?: () => number;
}): IWorkspaceRegistryService {
  const now = params.now ?? Date.now;
  return {
    async listWorkspaceRegistry(listParams) {
      // 任务索引仍完整回填。隐藏必须先于置顶/默认窗口筛选，否则刷新会把移除项补回来。
      const entries = await params.listEntries();
      const hidden = await params.readHiddenKeys();
      // 隔离坏行，避免一条损坏记录阻断其他工作区。
      const valid = entries.filter(
        (entry) =>
          hidden?.[entry.workspaceKey] !== true &&
          workspaceRegistryEntrySchema.safeParse(entry).success,
      );
      const windowDays =
        listParams?.windowDays && listParams.windowDays > 0
          ? listParams.windowDays
          : WORKSPACE_REGISTRY_DEFAULT_VIEW_WINDOW_DAYS;
      const generatedAt = now();
      const defaultView = selectWorkspaceRegistryDefaultView(valid, {
        now: generatedAt,
        pinnedKeys: listParams?.pinnedKeys ?? [],
        windowDays,
      });
      return workspaceRegistryListResultSchema.parse({
        entries: valid,
        hiddenKeys: hidden ? Object.keys(hidden).filter((key) => hidden[key]) : [],
        defaultView,
        windowDays,
        generatedAt,
      });
    },
  };
}
