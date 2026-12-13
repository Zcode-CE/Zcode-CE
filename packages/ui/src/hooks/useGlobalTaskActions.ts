import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { toast } from "@/components/ui/toast.js";
import { isGlobalTaskOffline, type GlobalTaskListItem } from "@/hooks/useGlobalTaskList.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { resolveTaskFileTreeTargetFromTabs } from "@/lib/taskFileTreeTarget.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { buildWorkspaceServiceLookup } from "@/lib/workspaceServiceResolver.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { applyTaskQueryCacheMutation } from "@/store/taskQueryCacheStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";

export interface GlobalTaskActions {
  workspaceTabs: WorkspaceTabState[];
  onSelectTask: (
    path: string,
    taskId: string,
    identity?: string,
    expectedUnreadAt?: number,
  ) => void;
  onOpenFileTree?: (
    target: NonNullable<ReturnType<typeof resolveTaskFileTreeTargetFromTabs>>,
  ) => void;
}

type TaskMutation =
  | { kind: "archive" }
  | { kind: "pin"; pinned: boolean }
  | { kind: "rename"; title: string }
  | { kind: "markAsUnread" };

export function useGlobalTaskActions(items: GlobalTaskListItem[], actions: GlobalTaskActions) {
  const { intl } = useZCodeIntl();
  const baseServices = useBaseWorkspaceServices();
  const sessionsById = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  const sessionIdByWorkspaceIdentity = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspaceIdentity,
  );
  const sessionIdByWorkspacePath = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspacePath,
  );
  const { workspaceTabs } = actions;
  const lookup = useMemo(
    () =>
      buildWorkspaceServiceLookup(workspaceTabs, baseServices, {
        sessionsById,
        sessionIdByWorkspaceIdentity,
        sessionIdByWorkspacePath,
      }),
    [
      workspaceTabs,
      baseServices,
      sessionsById,
      sessionIdByWorkspaceIdentity,
      sessionIdByWorkspacePath,
    ],
  );
  const rows = useMemo(() => {
    const result = new Map<
      string,
      { item: GlobalTaskListItem; target: ReturnType<typeof lookup.get> }
    >();
    for (const item of items) {
      const target = lookup.get(buildTaskWorkspaceKey(item.workspacePath, item.workspaceIdentity));
      result.set(buildTaskEntityKey(item), {
        item,
        target: target && !isGlobalTaskOffline(item, target.remoteSessionId) ? target : undefined,
      });
    }
    return result;
  }, [items, lookup]);
  const [pendingArchive, setPendingArchive] = useState<string | null>(null);
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [renameKey, setRenameKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelArchive = useCallback(() => setPendingArchive(null), []);
  const cancelRename = () => setRenameKey(null);

  // 行回调按身份复用，执行时再取最新连接和 unreadAt；离线快照不能操作新连接。
  const current = useRef({ rows, actions, intl, pendingArchive });
  current.current = { rows, actions, intl, pendingArchive };
  async function mutate(key: string, change: TaskMutation) {
    const row = current.current.rows.get(key);
    if (!row?.target) return;
    const { item } = row;
    const { workspacePath, workspaceIdentity, taskId } = item;
    const service = row.target.services.zcodeTaskService;
    const scope = { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    const previousState = { pinned: Boolean(item.pinned), archived: false };
    let meta: ZCodeTaskMeta;
    try {
      switch (change.kind) {
        case "archive":
          meta = await service.archiveTask(scope);
          break;
        case "pin":
          meta = await service.setTaskPinned({ ...scope, pinned: change.pinned });
          break;
        case "rename":
          meta = await service.renameTask({ ...scope, title: change.title });
          break;
        case "markAsUnread":
          meta = await service.setTaskUnread({ ...scope, unread: true });
          break;
      }
    } catch {
      const id = {
        archive: "taskList.archiveFailed",
        pin: "taskList.pinFailed",
        rename: "taskList.renameFailed",
        markAsUnread: "taskList.markAsUnreadFailed",
      }[change.kind];
      toast(current.current.intl.formatMessage({ id }));
      return;
    }
    const store = useZCodeSessionStore.getState();
    let nextState = previousState;
    if (change.kind === "archive") {
      store.removeTaskState(workspacePath, taskId, workspaceIdentity);
      nextState = { pinned: false, archived: true };
    } else if (change.kind === "pin") {
      store.removeOptimisticTaskListItem(workspacePath, taskId, workspaceIdentity);
      nextState = { pinned: change.pinned, archived: false };
    } else {
      store.upsertOptimisticTaskListItem(workspacePath, meta, workspaceIdentity);
      if (change.kind === "rename") setRenameKey((active) => (active === key ? null : active));
    }
    applyTaskQueryCacheMutation({ previousTask: item, nextTask: meta, previousState, nextState });
  }
  function createHandlers(key: string) {
    function archive() {
      setPendingArchive(null);
      setRenameKey(null);
      void mutate(key, { kind: "archive" });
    }
    return {
      onSelectTask() {
        const row = current.current.rows.get(key);
        if (!row?.target) return;
        const { workspacePath, taskId, workspaceIdentity, unreadAt } = row.item;
        current.current.actions.onSelectTask(workspacePath, taskId, workspaceIdentity, unreadAt);
      },
      onOpenFileTree() {
        const { rows, actions } = current.current;
        const row = rows.get(key);
        if (!row?.target) return;
        const target = resolveTaskFileTreeTargetFromTabs(row.item, actions.workspaceTabs);
        if (target) actions.onOpenFileTree?.(target);
      },
      onArchiveTaskInline(event: MouseEvent) {
        event.stopPropagation();
        if (current.current.pendingArchive === key) archive();
        else setPendingArchive(key);
      },
      onCancelArchiveConfirm: cancelArchive,
      onArchiveTask: archive,
      onTogglePinTask: (_id: string, pinned: boolean) => void mutate(key, { kind: "pin", pinned }),
      onMarkTaskAsUnread: () => void mutate(key, { kind: "markAsUnread" }),
      onStartRenameTask(_id: string, title: string) {
        setPendingArchive(null);
        setDraft(title);
        setRenameKey(key);
      },
      onOpenTaskContextMenu() {
        setPendingArchive(null);
        setMenuKey(key);
      },
    };
  }
  const handlers = useRef(new Map<string, ReturnType<typeof createHandlers>>());
  function handlersFor(key: string) {
    let value = handlers.current.get(key);
    if (!value) {
      value = createHandlers(key);
      handlers.current.set(key, value);
    }
    return value;
  }
  useEffect(() => {
    for (const key of handlers.current.keys()) {
      if (!rows.has(key)) handlers.current.delete(key);
    }
    if (menuKey && !rows.get(menuKey)?.target) setMenuKey(null);
    if (renameKey && !rows.get(renameKey)?.target) setRenameKey(null);
    if (pendingArchive && !rows.get(pendingArchive)?.target) setPendingArchive(null);
  }, [rows, menuKey, renameKey, pendingArchive]);
  useEffect(() => {
    if (renameKey) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [renameKey]);
  const menu = menuKey ? rows.get(menuKey) : undefined;
  return {
    rowProps(key: string) {
      const target = rows.get(key)?.target;
      const callbacks = handlersFor(key);
      return {
        ...callbacks,
        remoteSessionId: target?.remoteSessionId,
        actionsDisabled: !target,
        actionsDisabledReason: target
          ? undefined
          : intl.formatMessage({ id: "workspaceSidebar.notConnected" }),
        isArchiveConfirming: pendingArchive === key,
        onOpenFileTree: actions.onOpenFileTree ? callbacks.onOpenFileTree : undefined,
      };
    },
    menu:
      menuKey && menu?.target
        ? { task: menu.item, remoteSessionId: menu.target.remoteSessionId, ...handlersFor(menuKey) }
        : null,
    onMenuOpenChange(open: boolean) {
      if (!open) setMenuKey(null);
    },
    rename: renameKey
      ? {
          open: true,
          inputRef,
          value: draft,
          onChange: setDraft,
          onCancel: cancelRename,
          onOpenChange(open: boolean) {
            if (!open) cancelRename();
          },
          onConfirm() {
            const row = rows.get(renameKey);
            const title = draft.trim();
            if (!row?.target || row.item.title.trim() === title) return cancelRename();
            void mutate(renameKey, { kind: "rename", title });
          },
        }
      : null,
  };
}
