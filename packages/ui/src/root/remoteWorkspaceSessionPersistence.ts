import type { IFileService } from "@zcode/services";
import { resolveStartupLocalWorkspaceSessionIndex, type AppSettings } from "@zcode/shared";
import {
  buildPersistedWorkspaceSessionEntries,
  buildRemoteWorkspaceSessionEntryMap,
  buildWorkspaceSessionKey,
  getRemoteWorkspaceSessionEntries,
  readPersistedWorkspaceSessionEntries,
  resolveRemoteWorkspaceSessionIdentity,
  trimRemoteWorkspaceHistory,
} from "@/lib/remoteWorkspaceHistory.js";
import { resolveLocalWorkspaceAvailability } from "@/root/openWorkspaceFolderEntry.js";
import type { RestorableWorkspaceTab, TabStore, TabStoreState } from "@/store/tabStore.js";

export type WorkspaceSessionSettings = Partial<
  Pick<
    AppSettings,
    | "lastWorkspaceSession"
    | "lastActiveTabIndex"
    | "closedRemoteWorkspaceSessions"
    | "recentProjects"
  >
>;

export type WorkspaceSessionPatch = Required<Omit<WorkspaceSessionSettings, "recentProjects">>;

export function buildRemoteWorkspacePersistPatch(state: TabStoreState): WorkspaceSessionPatch {
  const { nextRemoteSessions } = trimRemoteWorkspaceHistory(
    state.remoteWorkspaceSessions,
    state.tabs,
  );
  const history = buildRemoteWorkspaceSessionEntryMap(nextRemoteSessions);
  const lastWorkspaceSession = buildPersistedWorkspaceSessionEntries(state.tabs, history);
  // 以真正序列化的序列计算索引，排除设置、临时视图和还未拿到快照的远端。
  // 关闭只把连接移到历史；不能把 history 里暂时没 tab 的项追加回打开集合。
  const activeKey = state.activeWorkspaceIdentity?.trim() || state.activeWorkspacePath;
  let lastActiveTabIndex = 0;
  for (const [index, entry] of lastWorkspaceSession.entries()) {
    const key = buildWorkspaceSessionKey(entry);
    if (key === activeKey) lastActiveTabIndex = index;
    if (entry.kind === "remote") history.delete(key);
  }
  return {
    lastWorkspaceSession,
    lastActiveTabIndex,
    closedRemoteWorkspaceSessions: [...history.values()],
  };
}

export async function restorePersistedRemoteWorkspaceSessions({
  settings,
  tabStoreApi,
  stat,
  signal,
  allowRemoteWorkspaceRestore = true,
  unavailableWorkspacePath,
  conversationWorkspacePath,
  restoreMode = "all",
}: {
  settings: WorkspaceSessionSettings;
  tabStoreApi: TabStore;
  stat: IFileService["stat"];
  signal?: AbortSignal;
  allowRemoteWorkspaceRestore?: boolean;
  unavailableWorkspacePath?: string;
  conversationWorkspacePath?: string;
  restoreMode?: "all" | "active-first";
}): Promise<{ deferredRestore?: () => void } | undefined> {
  const sessions = readPersistedWorkspaceSessionEntries(settings);
  const activeIndex = resolveStartupLocalWorkspaceSessionIndex(
    sessions,
    settings.lastActiveTabIndex,
  );
  const restored = new Map<string, RestorableWorkspaceTab>();
  const checks: Promise<void>[] = [];
  let activeKey: string | undefined;
  for (const [index, entry] of sessions.entries()) {
    if (entry.kind === "remote") {
      if (!allowRemoteWorkspaceRestore) continue;
      // 只恢复断连占位，不连接、不用本机服务探测远端路径。
      const workspaceIdentity = resolveRemoteWorkspaceSessionIdentity(entry);
      if (!restored.has(workspaceIdentity)) {
        restored.set(workspaceIdentity, {
          workspacePath: entry.workspacePath,
          workspaceIdentity,
          remoteTarget: entry.target,
          localWorkspacePath: entry.localWorkspacePath,
        });
      }
      continue;
    }

    // app-owned 会话只有一个规范目录。旧 data root 的会话不是用户项目。
    const conversation =
      entry.workspacePurpose === "conversation" ||
      entry.workspacePath === conversationWorkspacePath;
    const workspacePath =
      conversation && conversationWorkspacePath ? conversationWorkspacePath : entry.workspacePath;
    if (index === activeIndex) activeKey = workspacePath;
    if (restored.has(workspacePath)) continue;
    const tab: RestorableWorkspaceTab = {
      workspacePath,
      workspacePurpose: conversation ? "conversation" : entry.workspacePurpose,
    };
    restored.set(workspacePath, tab);
    if (workspacePath === conversationWorkspacePath) continue;
    if (workspacePath === unavailableWorkspacePath) {
      // Main 同时检查了访问权限；仅 stat 成功不能覆盖它的失败结果。
      tab.availability = "unavailable-local-directory";
    } else {
      checks.push(
        resolveLocalWorkspaceAvailability(stat, workspacePath).then((availability) => {
          tab.availability = availability;
        }),
      );
    }
  }
  if (conversationWorkspacePath && !restored.has(conversationWorkspacePath)) {
    // 对话区需要 scope 才能订阅历史，但自动补出的 cwd 不代表用户显式打开了项目。
    restored.set(conversationWorkspacePath, {
      workspacePath: conversationWorkspacePath,
      workspacePurpose: "conversation",
      viewOnly: true,
    });
  }
  await Promise.all(checks);
  if (signal?.aborted) return;

  tabStoreApi.setState({ remoteWorkspaceSessions: getRemoteWorkspaceSessionEntries(settings) });
  if (!restored.size) return;
  const tabs = [...restored.values()];
  const active = restored.get(activeKey ?? conversationWorkspacePath ?? "") ?? tabs[0]!;
  if (restoreMode === "active-first" && tabs.length > 1) {
    tabStoreApi.getState().restoreTabs([active], 0);
    const activeId = tabStoreApi.getState().activeTabId;
    return {
      deferredRestore: () => {
        const state = tabStoreApi.getState();
        // 这里使用 tab id 而非路径，避免把首帧之后关闭、再打开的同路径标签还原成旧快照。
        const stillOpen = state.tabs.some((tab) => tab.id === activeId);
        state.completeTabRestore(stillOpen ? tabs : tabs.filter((tab) => tab !== active));
      },
    };
  }
  tabStoreApi.getState().restoreTabs(tabs, tabs.indexOf(active));
  return undefined;
}
