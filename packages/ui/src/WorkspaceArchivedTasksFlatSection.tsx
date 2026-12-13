import { Fragment, useMemo, useState } from "react";
import { ArchiveX, Cloud, CloudDownload, Folder, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { isGlobalTaskOffline, useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ArchivedTaskDeletionTarget } from "@/lib/archivedTaskDeletion.js";
import { clearPersistedComposerDraft } from "@/lib/chatComposerDraftStorage.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { getTaskChangeSummary } from "@/lib/taskChangeSummary.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { removeTaskFromTaskCaches } from "@/lib/taskListMetaSync.js";
import { TaskListRemoteSyncHint } from "@/TaskListRemoteSyncHint.js";
import { TaskListLoadingHint } from "@/TaskListLoadingHint.js";
import { buildWorkspaceServiceLookup } from "@/lib/workspaceServiceResolver.js";
import { DeleteAllArchivedTasksButton } from "@/DeleteAllArchivedTasksButton.js";
import { clearV4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import { WorkspaceArchivedGroupHeader } from "@/workspace-archived-tasks/WorkspaceArchivedGroupHeader.js";
import { deleteArchivedTask } from "@/workspace-archived-tasks/deleteArchivedTask.js";
import {
  getArchivedTaskPage,
  groupArchivedTasksByWorkspace,
} from "@/workspace-archived-tasks/groupArchivedTasks.js";
import { useArchivedWorkspaceCollapse } from "@/workspace-archived-tasks/useArchivedWorkspaceCollapse.js";

const PAGE_SIZE = 20;

function onDeleted(target: ArchivedTaskDeletionTarget) {
  // 归档只是移动；单项与批量条件删除确认成功后才回收这个任务的草稿。
  clearV4ComposerDraft(target.workspacePath, target.workspaceIdentity, target.taskId);
  clearPersistedComposerDraft(target.workspacePath, target.taskId, target.workspaceIdentity);
  removeTaskFromTaskCaches(target);
}

export function WorkspaceArchivedTasksFlatSection({
  workspaceTabs,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeTaskId,
  sortBy,
  actionsContainer,
  onSelectTask,
}: {
  workspaceTabs: WorkspaceTabState[];
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  sortBy: "created" | "updated";
  actionsContainer?: HTMLElement | null;
  onSelectTask: (
    targetWorkspacePath: string,
    taskId: string,
    targetWorkspaceIdentity?: string,
    expectedUnreadAt?: number,
  ) => void;
}) {
  const { intl } = useZCodeIntl();
  const confirmDialog = useConfirmDialog();
  const baseServices = useBaseWorkspaceServices();
  const sessionsById = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  const sessionIdByWorkspaceIdentity = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspaceIdentity,
  );
  const sessionIdByWorkspacePath = useRemoteWorkspaceSessionStore(
    (state) => state.sessionIdByWorkspacePath,
  );
  const { settings: sharedSettings } = useSettings();
  const [visibleLimits, setVisibleLimits] = useState<Record<string, number>>({});
  const [pendingKeys, setPendingKeys] = useState<Set<string>>(() => new Set());
  const { expandedWorkspaceKeys, toggleWorkspaceCollapsed } = useArchivedWorkspaceCollapse();
  const workspaces = useMemo(() => {
    const lookup = buildWorkspaceServiceLookup(workspaceTabs, baseServices, {
      sessionsById,
      sessionIdByWorkspaceIdentity,
      sessionIdByWorkspacePath,
    });
    return new Map(
      workspaceTabs.map((tab) => {
        const key = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
        const override = sharedSettings?.workspaceDisplayNames?.[key]?.trim();
        const resolved = lookup.get(key);
        return [
          key,
          {
            workspacePath: tab.workspacePath,
            workspaceIdentity: tab.workspaceIdentity,
            label: override || tab.label || getPathLeaf(tab.workspacePath),
            service: resolved?.services.zcodeTaskService,
            remoteSessionId: resolved?.remoteSessionId,
          },
        ] as const;
      }),
    );
  }, [
    baseServices,
    sessionsById,
    sessionIdByWorkspaceIdentity,
    sessionIdByWorkspacePath,
    sharedSettings?.workspaceDisplayNames,
    workspaceTabs,
  ]);
  const activeWorkspaceKey = buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity);
  const { items, total, loading, syncingRemoteWorkspaces, refresh, failed } = useGlobalTaskList({
    kind: "archived",
    workspaceTabs,
    sortBy,
    searchQuery: "",
    expanded: true,
    collapsedLimit: PAGE_SIZE,
  });
  const archivedGroups = useMemo(
    () =>
      groupArchivedTasksByWorkspace(
        items,
        (task) => buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity),
        (task, key) => workspaces.get(key)?.label ?? getPathLeaf(task.workspacePath),
      ),
    [items, workspaces],
  );
  const unarchiveLabel = intl.formatMessage({ id: "taskList.unarchive" });
  const deleteLabel = intl.formatMessage({ id: "taskList.delete" });

  async function changeArchive(task: (typeof items)[number], action: "restore" | "delete") {
    const workspaceKey = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
    const workspace = workspaces.get(workspaceKey);
    const service = workspace?.service;
    if (!service || isGlobalTaskOffline(task, workspace.remoteSessionId)) return;
    const taskKey = buildTaskEntityKey(task);
    const target = {
      taskId: task.taskId,
      workspacePath: task.workspacePath,
      workspaceIdentity: task.workspaceIdentity,
    };
    setPendingKeys((current) => new Set(current).add(taskKey));
    try {
      if (action === "delete") {
        const confirmed = await confirmDialog({
          title: intl.formatMessage({ id: "confirmDialog.archivedTaskDeleteTitle" }),
          description: intl.formatMessage({ id: "confirmDialog.archivedTaskDeleteDescription" }),
          confirmLabel: deleteLabel,
        });
        if (!confirmed) return;
        if (!(await deleteArchivedTask(service, target, onDeleted))) {
          toast(intl.formatMessage({ id: "taskList.archivedDeleteSkipped" }));
        }
      } else {
        // 恢复可能回到置顶区，不能用旧归档快照猜测最新归属或覆盖新未读。
        await service.unarchiveTask(target);
      }
      await refresh();
    } catch (error) {
      logger.error("[WorkspaceArchivedTasksFlatSection] 归档操作失败", error);
      toast(intl.formatMessage({ id: "taskList.deleteAllArchivedError" }));
    } finally {
      setPendingKeys((current) => {
        const next = new Set(current);
        next.delete(taskKey);
        return next;
      });
    }
  }

  return (
    <div>
      <DeleteAllArchivedTasksButton
        actionsContainer={actionsContainer}
        count={total}
        disabled={
          loading ||
          failed ||
          total === 0 ||
          pendingKeys.size > 0 ||
          archivedGroups.some(({ key, items }) => {
            const workspace = workspaces.get(key);
            return (
              !workspace?.service ||
              items.some((item) => isGlobalTaskOffline(item, workspace.remoteSessionId))
            );
          })
        }
        workspaces={Array.from(workspaces.values())}
        onDeleted={onDeleted}
        onRefresh={refresh}
      />
      {failed ? (
        <Button type="button" variant="ghost" onClick={() => void refresh()}>
          {intl.formatMessage({ id: "common.retry" })}
        </Button>
      ) : items.length === 0 ? (
        loading ? (
          <TaskListLoadingHint />
        ) : (
          <div className="px-3 py-2 text-ui-base text-foreground-subtle">
            {intl.formatMessage({ id: "taskList.noArchivedTasks" })}
          </div>
        )
      ) : null}
      <ul className="space-y-1 pb-4">
        {archivedGroups.map((group) => {
          const limit = visibleLimits[group.key] ?? PAGE_SIZE;
          const page = getArchivedTaskPage(group, expandedWorkspaceKeys, limit);
          const workspace = workspaces.get(group.key);
          return (
            <Fragment key={group.key}>
              <li>
                <WorkspaceArchivedGroupHeader
                  label={group.label}
                  count={group.items.length}
                  collapsed={page.collapsed}
                  onToggle={() => toggleWorkspaceCollapsed(group.key)}
                />
              </li>
              {page.items.map((task) => {
                const taskKey = buildTaskEntityKey(task);
                const isRemote = Boolean(task.workspaceIdentity?.trim());
                const isActive = group.key === activeWorkspaceKey && task.taskId === activeTaskId;
                const unavailable =
                  !workspace?.service || isGlobalTaskOffline(task, workspace.remoteSessionId);
                const disabled = unavailable || pendingKeys.has(taskKey);
                const title = task.title || intl.formatMessage({ id: "taskList.untitled" });
                const summary = getTaskChangeSummary(task);
                return (
                  <li
                    key={taskKey}
                    className={cn(
                      "flex items-center gap-1 rounded-lg px-2.5 py-2",
                      isActive ? "bg-selected" : "hover:bg-surface-hover",
                    )}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left text-ui-base disabled:text-foreground-subtlest"
                      disabled={disabled}
                      onClick={() =>
                        onSelectTask(
                          task.workspacePath,
                          task.taskId,
                          task.workspaceIdentity,
                          task.unreadAt,
                        )
                      }
                    >
                      <span className="block truncate" title={title}>
                        {title}
                      </span>
                      <span
                        className="mt-1 flex items-center gap-1.5 text-ui-sm text-foreground-subtle"
                        title={task.workspacePath}
                      >
                        {isRemote ? (
                          <Cloud className="size-3 shrink-0" />
                        ) : (
                          <Folder className="size-3 shrink-0" />
                        )}
                        <span className="truncate">
                          {formatTaskRelativeTime(
                            sortBy === "created" ? task.createdAt : task.updatedAt,
                            intl,
                          )}
                        </span>
                        {summary
                          ? intl.formatMessage(
                              { id: "taskList.changeStats" },
                              {
                                added: String(summary.added),
                                removed: String(summary.removed),
                              },
                            )
                          : null}
                      </span>
                    </button>
                    <ControlHintTooltip title={unarchiveLabel} side="top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={disabled}
                        className="shrink-0 text-foreground-subtle hover:text-foreground"
                        aria-label={unarchiveLabel}
                        onClick={() => void changeArchive(task, "restore")}
                      >
                        {isRemote ? (
                          <CloudDownload className="size-3.5" />
                        ) : (
                          <ArchiveX className="size-3.5" />
                        )}
                      </Button>
                    </ControlHintTooltip>
                    <ControlHintTooltip title={deleteLabel} side="top">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={disabled}
                        className="shrink-0 text-destructive hover:text-destructive"
                        aria-label={deleteLabel}
                        onClick={() => void changeArchive(task, "delete")}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </ControlHintTooltip>
                  </li>
                );
              })}
              {!page.collapsed && group.items.length > PAGE_SIZE ? (
                <li>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-foreground-subtle"
                    onClick={() =>
                      setVisibleLimits((current) => ({
                        ...current,
                        [group.key]: page.hasMore ? limit + PAGE_SIZE : PAGE_SIZE,
                      }))
                    }
                  >
                    {intl.formatMessage({
                      id: page.hasMore ? "taskList.showMore" : "taskList.showLess",
                    })}
                  </Button>
                </li>
              ) : null}
            </Fragment>
          );
        })}
      </ul>
      {syncingRemoteWorkspaces ? <TaskListRemoteSyncHint /> : null}
    </div>
  );
}
