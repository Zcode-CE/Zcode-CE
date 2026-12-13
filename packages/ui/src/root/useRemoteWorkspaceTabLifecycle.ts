import { useEffect, useRef } from "react";
import type { IPlatformService } from "@zcode/shared";
import { logger } from "@/logger.js";
import {
  bindRemoteWorkspaceIdentity,
  bindRemoteWorkspacePath,
  unbindRemoteWorkspaceIdentity,
  unbindRemoteWorkspacePath,
  unregisterRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
} from "@/store/remoteWorkspaceSessionStore.js";
import { isWorkspaceTab, type WindowTabState, type WorkspaceTabState } from "@/store/tabStore.js";

function remoteWorkspaceKey(tab: WorkspaceTabState): string | null {
  if (!tab.workspaceIdentity?.trim() && !tab.remoteSessionId && !tab.remoteTarget) {
    return null;
  }

  return tab.workspaceIdentity?.trim() || tab.workspacePath;
}

/** 关闭的身份、应释放的连接是不同集合。断连占位只持有上一次的连接号。 */
export function reconcileClosedRemoteTabs(
  previous: WorkspaceTabState[],
  next: WorkspaceTabState[],
  remembered: ReadonlyMap<string, string>,
) {
  const remainingKeys = new Map<string, string | undefined>();
  const liveSessions = new Set<string>();
  for (const tab of next) {
    const key = remoteWorkspaceKey(tab);
    if (key) remainingKeys.set(key, tab.remoteSessionId);
    if (tab.remoteSessionId) liveSessions.add(tab.remoteSessionId);
  }
  const workspaceKeys = new Set<string>();
  const sessionIds = new Set<string>();
  for (const tab of previous) {
    const key = remoteWorkspaceKey(tab);
    if (!key) continue;
    const closed = !remainingKeys.has(key);
    if (closed) workspaceKeys.add(key);
    const sessionId = tab.remoteSessionId ?? remembered.get(key);
    // 连接刚断开时先保留占位的旧 id；真正关闭或新附件接管时才需释放一次。
    if (!closed && !remainingKeys.get(key)) continue;
    if (sessionId && !liveSessions.has(sessionId)) sessionIds.add(sessionId);
  }
  return { workspaceKeys, sessionIds };
}

export function useRemoteWorkspaceTabLifecycle({
  tabs,
  activeWorkspaceTab,
  platform,
  onRemoteWorkspaceTabsClosed,
}: {
  tabs: WindowTabState[];
  activeWorkspaceTab: WorkspaceTabState | null;
  platform: IPlatformService;
  onRemoteWorkspaceTabsClosed?: (workspaceKeys: string[]) => void;
}) {
  const previousWorkspaceTabsRef = useRef<WorkspaceTabState[]>([]);
  const rememberedSessionIdsByWorkspaceKeyRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const previous = previousWorkspaceTabsRef.current;
    const next = tabs.filter(isWorkspaceTab);
    const remembered = rememberedSessionIdsByWorkspaceKeyRef.current;
    const { workspaceKeys, sessionIds } = reconcileClosedRemoteTabs(previous, next, remembered);
    if (workspaceKeys.size) {
      onRemoteWorkspaceTabsClosed?.([...workspaceKeys]);
      for (const key of workspaceKeys) remembered.delete(key);
    }
    for (const tab of next) {
      const key = remoteWorkspaceKey(tab);
      if (key && tab.remoteSessionId) remembered.set(key, tab.remoteSessionId);
    }
    for (const tab of previous) {
      if (
        !tab.remoteSessionId ||
        !workspaceKeys.has(tab.workspaceIdentity?.trim() || tab.workspacePath)
      )
        continue;
      const current = useRemoteWorkspaceSessionStore.getState();
      if (
        tab.workspaceIdentity &&
        current.sessionIdByWorkspaceIdentity[tab.workspaceIdentity] === tab.remoteSessionId
      ) {
        unbindRemoteWorkspaceIdentity(tab.workspaceIdentity);
      }
      // path 仅用于没有稳定 identity 的旧入口；绝不撤下另一连接刚写入的映射。
      if (current.sessionIdByWorkspacePath[tab.workspacePath] !== tab.remoteSessionId) continue;
      const surviving = next.find(
        (item) => item.workspacePath === tab.workspacePath && item.remoteSessionId,
      );
      if (surviving?.remoteSessionId) {
        bindRemoteWorkspacePath(tab.workspacePath, surviving.remoteSessionId);
      } else {
        unbindRemoteWorkspacePath(tab.workspacePath);
      }
    }
    for (const sessionId of sessionIds) {
      void platform
        .disposeRemoteSession(sessionId)
        .catch((error) => {
          logger.warn("[Root] 释放远程 session 失败:", { sessionId, error });
        })
        .finally(() => unregisterRemoteWorkspaceSession(sessionId));
    }
    previousWorkspaceTabsRef.current = next;
  }, [onRemoteWorkspaceTabsClosed, platform, tabs]);

  useEffect(() => {
    if (!activeWorkspaceTab?.remoteSessionId) {
      return;
    }

    // 同一路径的多个 remote tab 之间切换时，不能只在建连时绑定一次路径映射，
    // 否则切换后映射仍停留在旧 tab，按 workspacePath 解析服务的 hook 仍可能命中旧 session。
    // 这里在 active tab 切换后把路径与 workspaceIdentity 映射刷新到当前 tab，保证 workspace 级 RPC 跟着当前 tab 走。
    bindRemoteWorkspacePath(activeWorkspaceTab.workspacePath, activeWorkspaceTab.remoteSessionId);
    if (activeWorkspaceTab.workspaceIdentity) {
      bindRemoteWorkspaceIdentity(
        activeWorkspaceTab.workspaceIdentity,
        activeWorkspaceTab.remoteSessionId,
      );
    }
  }, [
    activeWorkspaceTab?.remoteSessionId,
    activeWorkspaceTab?.workspaceIdentity,
    activeWorkspaceTab?.workspacePath,
  ]);
}
