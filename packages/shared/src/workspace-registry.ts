import { z } from "zod";

/** 只通知各端重读，列表内容以宿主生成的下一份快照为准。 */
export const WORKSPACE_REGISTRY_CHANGED_BROADCAST_CHANNEL = "workspace-registry:changed";

/** 服务端注册表的来源标记，合并时取并集。规则见 docs/development/workspace-registry.md。 */
export const WORKSPACE_REGISTRY_SOURCES = [
  "task-index",
  "session-store",
  "settings-migrated",
] as const;

export const workspaceRegistrySourceSchema = z.enum(WORKSPACE_REGISTRY_SOURCES);

export const workspaceRegistryEntrySchema = z.object({
  /** 身份键：workspaceIdentity?.trim() || workspacePath（与仓库既有口径一致）。 */
  workspaceKey: z.string().trim().min(1),
  workspacePath: z.string().trim().min(1),
  workspaceIdentity: z.string().trim().min(1).optional(),
  firstSeenAt: z.number().int().nonnegative(),
  lastActivityAt: z.number().int().nonnegative(),
  /** 含归档的历史登记峰值。侧栏当前可打开的数量用 activeSessionCount。 */
  sessionCount: z.number().int().nonnegative(),
  /** 未归档数包含置顶项。普通列表不含置顶项；仅有归档的工作区仍在册，计数为零。 */
  activeSessionCount: z.number().int().nonnegative(),
  sources: z.array(workspaceRegistrySourceSchema).min(1),
});

export type WorkspaceRegistrySource = z.infer<typeof workspaceRegistrySourceSchema>;
export type WorkspaceRegistryEntry = z.infer<typeof workspaceRegistryEntrySchema>;

/** 身份键规则：与 AGENTS.md 「Workspace Identity」一致，避免第二套 key 规则。 */
export function resolveWorkspaceRegistryKey(params: {
  workspacePath: string;
  workspaceIdentity?: string | null;
}): string {
  return params.workspaceIdentity?.trim() || params.workspacePath.trim();
}

/**
 * 注册表列表结果（M1.3）——RPC 与 /api/server-info 的共同载荷。
 *
 * `defaultView` 由服务端用同一份纯规则算出，客户端不得自行改变口径：否则 web 与桌面会看到
 * 不同的「默认视图」，那正是本任务要消灭的多客户端不一致。
 */
export const workspaceRegistryListResultSchema = z.object({
  /** 可见的注册表全集（按最近活动降序）。 */
  entries: z.array(workspaceRegistryEntrySchema),
  /** 防止客户端把隐藏的已打开标签当成尚未登记的目录补回侧栏。 */
  hiddenKeys: z.array(z.string().min(1)).optional(),
  /** 默认视图 = 最近活跃窗口 ∪ 置顶（服务端计算，客户端只渲染）。 */
  defaultView: z.array(workspaceRegistryEntrySchema),
  /** 本次使用的活跃窗口天数（便于客户端展示与排查口径差异）。 */
  windowDays: z.number().int().positive(),
  generatedAt: z.number().int().nonnegative(),
});

export type WorkspaceRegistryListResult = z.infer<typeof workspaceRegistryListResultSchema>;

/** 默认视图窗口（产品决定：30 天）。 */
export const WORKSPACE_REGISTRY_DEFAULT_VIEW_WINDOW_DAYS = 30;

export interface WorkspaceRegistryDefaultViewOptions {
  now: number;
  /** 显式置顶的 workspaceKey（来自客户端显示偏好，不参与枚举）。 */
  pinnedKeys?: readonly string[];
  windowDays?: number;
}

/**
 * 「能全看、不默认全看」的默认视图：最近活跃窗口内的条目 ∪ 置顶条目。
 * 纯函数：不读库、不看设置，便于两侧（服务端 RPC 与客户端渲染）用同一口径。
 */
export function selectWorkspaceRegistryDefaultView(
  entries: readonly WorkspaceRegistryEntry[],
  options: WorkspaceRegistryDefaultViewOptions,
): WorkspaceRegistryEntry[] {
  const windowDays = options.windowDays ?? WORKSPACE_REGISTRY_DEFAULT_VIEW_WINDOW_DAYS;
  const cutoff = options.now - windowDays * 24 * 60 * 60 * 1000;
  const pinned = new Set(options.pinnedKeys ?? []);
  return entries
    .filter((entry) => entry.lastActivityAt >= cutoff || pinned.has(entry.workspaceKey))
    .sort((left, right) => right.lastActivityAt - left.lastActivityAt);
}
