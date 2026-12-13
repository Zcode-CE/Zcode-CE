import { logger } from "@/logger.js";
import type { IFileService } from "@zcode/services";
import { hasRemoteWorkspaceIdentity } from "@/lib/remoteWorkspaceHistory.js";
import type { WorkspacePurpose } from "@zcode/shared";
import {
  isWorkspaceReadOnly,
  isWorkspaceTab,
  type TabStore,
  type WorkspaceAvailability,
} from "@/store/tabStore.js";

/** 文件操作只校验原始主根；目录移动、权限错误和同名文件都只能回到历史只读态。 */
export async function resolveLocalWorkspaceAvailability(
  stat: IFileService["stat"],
  path: string,
): Promise<WorkspaceAvailability> {
  try {
    if ((await stat({ path, checkDirectoryAccess: true })).type === "directory") return "available";
  } catch (error) {
    logger.warn("[Root] 工作区主目录不可用", { path, error });
  }
  return "unavailable-local-directory";
}

/** 注册表的本机行没有 identity。同路径的远端标签即使排在前面也不是它的目标。 */
export async function activateWorkspaceForDraft({
  store,
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  stat,
  signal,
}: {
  store: TabStore;
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  stat: IFileService["stat"];
  signal: AbortSignal;
}) {
  const identity = workspaceIdentity?.trim() || undefined;
  const state = store.getState();
  if (isWorkspaceReadOnly(state, workspacePath, identity)) return null;
  if (workspacePurpose) {
    // 用户显式创建对话时，已有临时入口也要获得正确的 purpose。
    state.addTab(workspacePath, { workspaceIdentity: identity, workspacePurpose });
  } else if (!state.activateTabByPath(workspacePath, { workspaceIdentity: identity })) {
    // 远端只能由连接入口创建，绝不能拿它的路径访问本机。
    if (identity) return null;
    const availability = await resolveLocalWorkspaceAvailability(stat, workspacePath);
    const current = store.getState();
    if (signal.aborted || current.activeTabId !== state.activeTabId) return null;
    current.activateOrOpenWorkspaceTab(workspacePath, { availability });
    if (availability !== "available") return null;
  }
  return { workspaceIdentity: identity, tabId: store.getState().activeTabId };
}

/** 注册表、系统启动参数和任务导航也会打开本机目录，不一定经过选择器。 */
export function observeLocalWorkspaceAvailability(store: TabStore, stat: IFileService["stat"]) {
  let disposed = false;
  const unsubscribe = store.subscribe((state, before) => {
    if (state.activeTabId === before.activeTabId) return;
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    if (
      !tab ||
      !isWorkspaceTab(tab) ||
      tab.workspacePurpose === "conversation" ||
      hasRemoteWorkspaceIdentity(tab) ||
      // 刚恢复/显式打开时已经查过；之后切回来则应能发现目录消失或恢复。
      (tab.availability && !before.tabs.includes(tab))
    )
      return;
    void resolveLocalWorkspaceAvailability(stat, tab.workspacePath).then((availability) => {
      // 只修改原实例。用户可能已关闭、重新打开，或已经手动复查并替换了同名标签。
      if (disposed || tab.availability === availability || !store.getState().tabs.includes(tab))
        return;
      store.setState((current) => ({
        tabs: current.tabs.map((item) => (item === tab ? { ...tab, availability } : item)),
      }));
    });
  });
  return () => {
    disposed = true;
    unsubscribe();
  };
}

export async function openFolderFromWorkspaceEntry({
  selectDirectory,
  openDirectoryBrowser,
  preferDirectoryBrowser = false,
  onSelectProject,
}: {
  selectDirectory?: () => Promise<string | null>;
  openDirectoryBrowser?: () => void;
  preferDirectoryBrowser?: boolean;
  onSelectProject: (path: string) => void;
}) {
  if (preferDirectoryBrowser) {
    if (!openDirectoryBrowser) {
      logger.warn("[openWorkspaceFolderEntry] directory browser preferred but unavailable");
      return;
    }
    // Web/server 根节点没有系统目录选择框，继续调用 selectDirectory 只会返回 null。
    // 这里显式切到服务端目录浏览器，确保用户选择的是目标 host 上的路径。
    logger.info("[openWorkspaceFolderEntry] opening service directory browser...");
    openDirectoryBrowser();
    return;
  }

  if (!selectDirectory) {
    return;
  }

  logger.info("[openWorkspaceFolderEntry] calling selectDirectory...");
  try {
    const dir = await selectDirectory();
    logger.info("[openWorkspaceFolderEntry] selectDirectory returned:", dir);
    if (dir) {
      onSelectProject(dir);
    } else {
      logger.info("[openWorkspaceFolderEntry] user cancelled or dir is null");
    }
  } catch (err) {
    logger.error("[openWorkspaceFolderEntry] selectDirectory threw:", err);
  }
}
