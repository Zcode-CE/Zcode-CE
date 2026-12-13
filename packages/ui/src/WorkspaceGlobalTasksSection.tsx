import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu.js";
import { useGlobalTaskActions, type GlobalTaskActions } from "@/hooks/useGlobalTaskActions.js";
import { useGlobalTaskList, type GlobalTaskListItem } from "@/hooks/useGlobalTaskList.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { getTaskTimelineGroupMessage, groupTaskTimelineItems } from "@/lib/taskTimelineGroups.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { compareZCodeTaskListItems } from "@/lib/taskListOrdering.js";
import { MemoTaskItem, TaskListItemContextMenuContent } from "@/TaskListItem.js";
import { TaskListLoadingHint } from "@/TaskListLoadingHint.js";
import { TaskListRemoteSyncHint } from "@/TaskListRemoteSyncHint.js";
import { TaskRenameDialog } from "@/TaskRenameDialog.js";

const PAGE_SIZE = 20;

interface Props extends GlobalTaskActions {
  view: "pinned" | "timeline" | "unread" | "conversation";
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  taskSortBy: "created" | "updated";
}

export function WorkspaceGlobalTasksSection(props: Props) {
  const {
    view,
    workspaceTabs,
    taskSortBy,
    activeWorkspacePath,
    activeWorkspaceIdentity,
    activeTaskId,
  } = props;
  const { intl, locale } = useZCodeIntl();
  const pinned = view === "pinned";
  const onlyUnread = view === "unread";
  const [limit, setLimit] = useState(PAGE_SIZE);
  const workspaceKeys = useMemo(
    () =>
      JSON.stringify(
        workspaceTabs.map((tab) => buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity)),
      ),
    [workspaceTabs],
  );
  useEffect(() => setLimit(PAGE_SIZE), [view, taskSortBy, workspaceKeys]);
  const list = useGlobalTaskList({
    kind: pinned ? "pinned" : onlyUnread ? "active" : "timeline",
    onlyUnread,
    workspaceTabs,
    // 未读与角标共用全量查询，只在显示时应用排序偏好。
    sortBy: onlyUnread ? "updated" : taskSortBy,
    searchQuery: "",
    expanded: pinned || onlyUnread,
    collapsedLimit: limit,
  });
  const items = useMemo(() => {
    const sorted = list.items.toSorted((a, b) => compareZCodeTaskListItems(a, b, taskSortBy));
    if (pinned && sorted.length > limit) sorted.length = limit;
    return sorted;
  }, [list.items, taskSortBy, pinned, limit]);
  const groups = useMemo(
    () =>
      view === "timeline"
        ? groupTaskTimelineItems(items, {
            sortBy: taskSortBy,
            now: Date.now(),
            locale,
          })
        : null,
    [view, items, locale, taskSortBy],
  );
  const actions = useGlobalTaskActions(items, props);
  const activeKey = buildTaskWorkspaceKey(activeWorkspacePath, activeWorkspaceIdentity);
  const canExpand = pinned ? list.items.length > PAGE_SIZE : !onlyUnread && list.hasMore;
  const showLess = pinned && limit > PAGE_SIZE;
  const retry = list.failed ? (
    <Button type="button" variant="ghost" onClick={() => void list.refresh()}>
      {intl.formatMessage({ id: "common.retry" })}
    </Button>
  ) : null;

  if (items.length === 0) {
    if (retry || pinned) return retry;
    if (list.loading)
      return (
        <div className="flex min-h-0 flex-col px-2">
          <TaskListLoadingHint />
        </div>
      );
    const id = onlyUnread
      ? "taskList.noUnreadTasks"
      : view === "conversation"
        ? "workspaceSidebar.noConversations"
        : "taskList.noTasks";
    return (
      <div className="px-3 py-2 text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id })}
      </div>
    );
  }

  function renderRow(item: GlobalTaskListItem) {
    const key = buildTaskEntityKey(item);
    return (
      <MemoTaskItem
        key={key}
        workspacePath={item.workspacePath}
        task={item}
        isPinned={pinned || Boolean(item.pinned)}
        variant={pinned || view === "conversation" ? "default" : "timeline"}
        isActive={
          activeTaskId === item.taskId &&
          buildTaskWorkspaceKey(item.workspacePath, item.workspaceIdentity) === activeKey
        }
        {...actions.rowProps(key)}
        intl={intl}
      />
    );
  }

  return (
    <div className={pinned ? "flex flex-col gap-1 px-2" : "flex min-h-0 flex-col"}>
      {actions.rename && <TaskRenameDialog {...actions.rename} intl={intl} />}
      {pinned && (
        <h3 className="px-2.5 py-1 text-ui-base font-medium text-foreground-subtlest">
          {intl.formatMessage({ id: "taskList.pinnedSection" })}
        </h3>
      )}
      <ContextMenu onOpenChange={actions.onMenuOpenChange}>
        <ContextMenuTrigger asChild>
          <ul className={groups ? "space-y-1" : "space-y-0.5"}>
            {groups
              ? groups.map((group) => {
                  const message = getTaskTimelineGroupMessage(group.label);
                  return (
                    <li key={group.key} className="space-y-0.5">
                      <div className="px-3 pt-2 pb-1 text-ui-base font-medium text-foreground-subtle">
                        {intl.formatMessage({ id: message.id }, message.values)}
                      </div>
                      <ul className="space-y-0.5">{group.items.map(renderRow)}</ul>
                    </li>
                  );
                })
              : items.map(renderRow)}
          </ul>
        </ContextMenuTrigger>
        {actions.menu && (
          <TaskListItemContextMenuContent
            {...actions.menu}
            workspacePath={actions.menu.task.workspacePath}
            isPinned={pinned || Boolean(actions.menu.task.pinned)}
            intl={intl}
          />
        )}
      </ContextMenu>
      {list.syncingRemoteWorkspaces && <TaskListRemoteSyncHint />}
      {retry ??
        (canExpand && (
          <button
            type="button"
            className="pl-8.5 text-left text-ui-base text-foreground-subtlest hover:text-foreground-subtle"
            aria-expanded={pinned ? showLess : undefined}
            disabled={list.loading}
            onClick={() => setLimit(pinned ? (showLess ? PAGE_SIZE : Infinity) : limit + PAGE_SIZE)}
          >
            {intl.formatMessage({ id: showLess ? "taskList.showLess" : "taskList.showMore" })}
          </button>
        ))}
    </div>
  );
}
