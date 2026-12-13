import { useEffect, useMemo, useState } from "react";
import { appSettingsPatchSchema } from "@zcode/shared";
import type { ISettingService } from "@zcode/services";
import { logger } from "@/logger.js";
import {
  buildRemoteWorkspacePersistPatch,
  type WorkspaceSessionPatch,
  type WorkspaceSessionSettings,
} from "@/root/remoteWorkspaceSessionPersistence.js";
import { buildWorkspaceSessionKey } from "@/lib/remoteWorkspaceHistory.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab, type TabStore } from "@/store/tabStore.js";

interface WindowSession {
  get(): Promise<WorkspaceSessionSettings>;
  update(patch: WorkspaceSessionSettings): Promise<void>;
}

const webSessionSchema = appSettingsPatchSchema.pick({
  lastWorkspaceSession: true,
  lastActiveTabIndex: true,
});

/** 浏览器按页签与服务端隔离；重连时仅恢复本窗口显式打开过的本机目录，不缓存 SSH 信息。 */
export function createWebTabSession(
  serverId: string,
  storage?: Pick<Storage, "getItem" | "setItem">,
): WindowSession {
  const key = `zcode:workspace-session:${serverId}`;
  return {
    async get() {
      try {
        const raw = (storage ?? window.sessionStorage).getItem(key);
        if (!raw) return {};
        const parsed = webSessionSchema.parse(JSON.parse(raw));
        return {
          lastWorkspaceSession: parsed.lastWorkspaceSession?.filter(
            (entry) => entry.kind === "local",
          ),
          lastActiveTabIndex: parsed.lastActiveTabIndex,
        };
      } catch (error) {
        logger.warn("[useTabPersistence] 读取当前页签失败", error);
        return {};
      }
    },
    async update({ lastWorkspaceSession, lastActiveTabIndex }) {
      (storage ?? window.sessionStorage).setItem(
        key,
        JSON.stringify({
          lastWorkspaceSession: lastWorkspaceSession?.filter((entry) => entry.kind === "local"),
          lastActiveTabIndex,
        }),
      );
    },
  };
}

function scheduleDeferredRestore(callback: () => void): () => void {
  if (typeof globalThis.requestIdleCallback === "function") {
    const id = globalThis.requestIdleCallback(callback, { timeout: 1_000 });
    return () => globalThis.cancelIdleCallback(id);
  }
  const timer = globalThis.setTimeout(callback, 0);
  return () => globalThis.clearTimeout(timer);
}

function sameSession(left: WorkspaceSessionPatch, right: WorkspaceSessionPatch): boolean {
  return (
    left.lastActiveTabIndex === right.lastActiveTabIndex &&
    left.lastWorkspaceSession.length === right.lastWorkspaceSession.length &&
    left.lastWorkspaceSession.every((entry, index) => {
      const other = right.lastWorkspaceSession[index];
      return (
        entry === other ||
        (entry.kind === "local" &&
          other?.kind === "local" &&
          entry.workspacePath === other.workspacePath &&
          entry.workspacePurpose === other.workspacePurpose)
      );
    }) &&
    left.closedRemoteWorkspaceSessions.length === right.closedRemoteWorkspaceSessions.length &&
    left.closedRemoteWorkspaceSessions.every(
      (entry, index) => entry === right.closedRemoteWorkspaceSessions[index],
    )
  );
}

/** 只订阅完整窗口的持久化投影。关闭必须立刻进入 Host 写队列，不能依赖卸载前的定时器。 */
export function subscribeToWorkspaceSession(
  store: TabStore,
  save: (patch: WorkspaceSessionPatch) => void,
  deferredRestore?: () => void,
  onRestored?: () => void,
): () => void {
  let completing = false;
  let previous = deferredRestore ? undefined : buildRemoteWorkspacePersistPatch(store.getState());
  const complete = () => {
    if (!deferredRestore) return;
    completing = true;
    try {
      deferredRestore();
      deferredRestore = undefined;
      onRestored?.();
    } finally {
      completing = false;
    }
  };
  const cancel = deferredRestore
    ? scheduleDeferredRestore(() => {
        complete();
        previous = buildRemoteWorkspacePersistPatch(store.getState());
      })
    : undefined;
  const unsubscribe = store.subscribe((state, before) => {
    if (
      completing ||
      (state.tabs === before.tabs &&
        state.activeTabId === before.activeTabId &&
        state.remoteWorkspaceSessions === before.remoteWorkspaceSessions)
    )
      return;
    // 首帧和 idle 之间已有用户动作：先补齐未显示的项，再同步保存；不能写 active-only 快照。
    if (deferredRestore) {
      cancel?.();
      complete();
    }
    const current = store.getState();
    const next = buildRemoteWorkspacePersistPatch(current);
    const activeKey = current.activeWorkspaceIdentity?.trim() || current.activeWorkspacePath;
    const focused = previous?.lastWorkspaceSession[previous.lastActiveTabIndex];
    if (
      focused &&
      activeKey &&
      current.tabs.some(
        (tab) => isWorkspaceTab(tab) && tab.viewOnly && buildWorkspaceSessionKey(tab) === activeKey,
      )
    ) {
      const key = buildWorkspaceSessionKey(focused);
      next.lastActiveTabIndex = Math.max(
        0,
        next.lastWorkspaceSession.findIndex((entry) => buildWorkspaceSessionKey(entry) === key),
      );
    }
    // 第一次打开 Web 时只有临时首屏。显式关到空仍须记住 []，否则下次会再次采用首屏候选。
    const closedLast = !current.activeWorkspacePath && Boolean(before.activeWorkspacePath);
    if (!closedLast && previous && sameSession(previous, next)) return;
    previous = next;
    save(next);
  });
  return () => {
    unsubscribe();
    cancel?.();
  };
}

function syncRecentProjects(
  service: ISettingService,
  settings: WorkspaceSessionSettings,
  excluded: readonly string[],
) {
  // 旧版本可能丢失 conversation purpose。只把显式打开过的本地项目回填到最近记录，绝不反向恢复。
  const recent = settings.recentProjects ?? [];
  const projects = new Set(recent.filter((path) => !excluded.includes(path)));
  for (const entry of settings.lastWorkspaceSession ?? []) {
    if (projects.size >= 10) break;
    if (
      entry.kind === "local" &&
      entry.workspacePurpose !== "conversation" &&
      !excluded.includes(entry.workspacePath)
    ) {
      projects.add(entry.workspacePath);
    }
  }
  const merged = [...projects].slice(0, 10);
  if (merged.length !== recent.length || merged.some((path, index) => path !== recent[index])) {
    void service.update({ recentProjects: merged }).catch((error) => {
      logger.error("[useTabPersistence] 同步 recentProjects 失败", error);
    });
  }
}

interface TabPersistenceRestoreResult {
  excludedRecentProjectPaths?: readonly string[];
  deferredRestore?: () => void;
}

export function useTabPersistence({
  settingService,
  workspaceSessionServerId,
  restoreSession,
  restorePersistedSession,
}: {
  /** 仅主桌面窗口使用 Host 设置；其他窗口不共享写入权。 */
  settingService?: ISettingService;
  workspaceSessionServerId?: string;
  restoreSession: boolean;
  restorePersistedSession: (
    settings: WorkspaceSessionSettings,
    signal: AbortSignal,
  ) => Promise<TabPersistenceRestoreResult>;
}) {
  const store = useTabStoreApi();
  const session: WindowSession | undefined = useMemo(() => {
    if (!restoreSession) return undefined;
    return workspaceSessionServerId
      ? createWebTabSession(workspaceSessionServerId)
      : settingService;
  }, [restoreSession, settingService, workspaceSessionServerId]);
  const [restored, setRestored] = useState<{
    session: WindowSession;
    complete: boolean;
    hasSavedSession: boolean;
  }>();

  useEffect(() => {
    if (!session) {
      setRestored(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let unsubscribe: (() => void) | undefined;
    void session
      .get()
      .then(async (settings) => {
        if (signal.aborted) return;
        const result = await restorePersistedSession(settings, signal);
        if (signal.aborted) return;
        if (settingService && session === settingService) {
          syncRecentProjects(settingService, settings, result.excludedRecentProjectPaths ?? []);
        }
        const hasSavedSession = settings.lastWorkspaceSession !== undefined;
        unsubscribe = subscribeToWorkspaceSession(
          store,
          (patch) => {
            void session.update(patch).catch((error) => {
              logger.error("[useTabPersistence] 持久化失败", error);
            });
          },
          result.deferredRestore,
          () => setRestored({ session, complete: true, hasSavedSession }),
        );
        setRestored({ session, complete: !result.deferredRestore, hasSavedSession });
      })
      .catch((error) => {
        // 读取失败时不能把初始空窗口当成用户已关闭全部标签，覆盖原有记录。
        if (signal.aborted) return;
        logger.error("[useTabPersistence] 恢复标签页失败", error);
        setRestored({ session, complete: true, hasSavedSession: false });
      });
    return () => {
      controller.abort();
      unsubscribe?.();
    };
  }, [session, settingService, restorePersistedSession, store]);

  // 认证门禁刚放开的那轮 render 里 effect 尚未执行，完成态必须绑定当前 owner。
  const isRestoring = Boolean(session && restored?.session !== session);
  return {
    isRestoring,
    hasCompletedInitialRestore: !isRestoring,
    hasCompletedFullRestore: !session || (!isRestoring && Boolean(restored?.complete)),
    hasSavedSession: Boolean(session && restored?.session === session && restored.hasSavedSession),
  };
}
