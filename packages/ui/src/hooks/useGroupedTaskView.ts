/* eslint-disable max-lines -- Grouped 视图 hook 集中维护 optimistic overlay、快照读取和分组写入，避免不同语义的临时投影相互覆盖。 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { ZCodeGroupedTaskView, ZCodeTaskGroupColor } from "@zcode/services";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useLocalWorkspaceScopes } from "@/hooks/useLocalWorkspaceScopes.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { logger } from "@/logger.js";
import { buildGroupedTaskViewFromSessions } from "@/lib/buildGroupedTaskViewFromSessions.js";
import { mergeTaskListMembershipFields } from "@/v4/taskListRowActivity.js";
import { shouldRefetchTaskListMembershipForWorkspaceEvent } from "@/lib/taskListRefreshPolicy.js";
import {
  bumpTaskListMembershipVersionForWorkspaceEvent,
  useTaskListMembershipVersion,
} from "@/v4/taskListMembershipVersion.js";
import { buildGroupedOrderChange } from "@/workspace-grouped-tasks/order.js";
import { GroupedTaskSnapshotReader } from "@/workspace-grouped-tasks/snapshot.js";
import { useGlobalTaskList } from "@/hooks/useGlobalTaskList.js";
import { selectWorkspaceZCodeState, useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { buildTaskEntityKey, buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { mergeTaskWithOptimisticMeta } from "@/lib/zcodeTaskMetaMerge.js";
import {
  useWorkspaceTaskOptimisticOverlayByWorkspaceKey,
  type WorkspaceOptimisticTaskOverlay,
} from "@/hooks/workspaceTaskListOptimisticOverlay.js";
import { moveTaskToGroupStart } from "@/workspace-grouped-tasks/view.js";
import { areStabilizedValuesEquivalent } from "@/v4/taskListItemStabilization.js";
import { taskKey as groupedTaskKey } from "@/workspace-grouped-tasks/ids.js";

function applyPromotedGroupPlacements(
  view: ZCodeGroupedTaskView,
  promotedDraftByTaskKey: ReadonlyMap<
    string,
    WorkspaceOptimisticTaskOverlay["promotedGroupedDraftTaskByTaskId"][string]
  >,
  optimisticTaskByKey: ReadonlyMap<string, ZCodeTaskMeta>,
): ZCodeGroupedTaskView {
  let nextView = view;
  for (const [taskKey, promotedDraft] of promotedDraftByTaskKey) {
    if (promotedDraft.placement.type === "top") {
      const rootIndex = nextView.nodes.findIndex(
        (node) => node.type === "task" && buildTaskEntityKey(node.task) === taskKey,
      );
      if (rootIndex <= 0) continue;
      // sessions-index 与 grouped structure 异步到达时，缺序 task 会被临时补到末尾。
      // 提升态收敛前继续沿用 draft 的 root 顶部位置，避免同一行先到底部再回顶部。
      const nodes = [...nextView.nodes];
      const [rootTask] = nodes.splice(rootIndex, 1);
      if (rootTask) nodes.unshift(rootTask);
      nextView = { nodes };
      continue;
    }
    const task = optimisticTaskByKey.get(taskKey);
    if (!task) {
      continue;
    }
    if (isTaskFirstInGroup(nextView, taskKey, promotedDraft.placement.groupId)) {
      continue;
    }
    nextView = moveTaskToGroupStart(nextView, {
      activeTaskKey: groupedTaskKey(task),
      groupId: promotedDraft.placement.groupId,
    });
  }
  return nextView;
}

function findTaskInGroupedView(
  view: ZCodeGroupedTaskView,
  taskEntityKey: string,
): ZCodeTaskMeta | undefined {
  for (const node of view.nodes) {
    if (node.type === "group") {
      const task = node.tasks.find((candidate) => buildTaskEntityKey(candidate) === taskEntityKey);
      if (task) return task;
      continue;
    }
    if (buildTaskEntityKey(node.task) === taskEntityKey) return node.task;
  }
  return undefined;
}

function isTaskFirstInGroup(
  view: ZCodeGroupedTaskView,
  taskEntityKey: string,
  groupId: string,
): boolean {
  const group = view.nodes.find((node) => node.type === "group" && node.group.id === groupId);
  return Boolean(
    group?.type === "group" &&
    group.tasks[0] &&
    buildTaskEntityKey(group.tasks[0]) === taskEntityKey,
  );
}

function buildWorkspaceScopes(workspaceTabs: WorkspaceTabState[]) {
  return workspaceTabs.map((tab) => ({
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity,
    workspacePurpose: tab.workspacePurpose,
  }));
}

function mergeGroupedTaskViewWithOptimistic(params: {
  view: ZCodeGroupedTaskView;
  optimisticOverlays: Iterable<WorkspaceOptimisticTaskOverlay>;
}): ZCodeGroupedTaskView {
  const optimisticTaskByKey = new Map<string, ZCodeTaskMeta>();
  const placementTaskByKey = new Map<string, ZCodeTaskMeta>();
  const promotedDraftByTaskKey = new Map<
    string,
    WorkspaceOptimisticTaskOverlay["promotedGroupedDraftTaskByTaskId"][string]
  >();

  for (const node of params.view.nodes) {
    if (node.type === "group") {
      for (const task of node.tasks) placementTaskByKey.set(buildTaskEntityKey(task), task);
      continue;
    }
    placementTaskByKey.set(buildTaskEntityKey(node.task), node.task);
  }

  for (const overlay of params.optimisticOverlays) {
    for (const task of overlay.tasks) {
      const taskKey = buildTaskEntityKey(task);
      optimisticTaskByKey.set(taskKey, task);
      placementTaskByKey.set(taskKey, task);
    }
    for (const [taskId, promotedDraft] of Object.entries(
      overlay.promotedGroupedDraftTaskByTaskId,
    )) {
      promotedDraftByTaskKey.set(
        buildTaskEntityKey({
          taskId,
          workspacePath: promotedDraft.workspacePath,
          workspaceIdentity: promotedDraft.workspaceIdentity,
        }),
        promotedDraft,
      );
    }
  }

  if (optimisticTaskByKey.size === 0 && promotedDraftByTaskKey.size === 0) {
    return params.view;
  }

  const visibleTaskKeys = new Set<string>();
  let changed = false;
  const nodes = params.view.nodes.map((node) => {
    if (node.type === "group") {
      let tasksChanged = false;
      const tasks = node.tasks.map((task) => {
        const taskKey = buildTaskEntityKey(task);
        visibleTaskKeys.add(taskKey);
        const optimisticTask = optimisticTaskByKey.get(taskKey);
        if (!optimisticTask) {
          return task;
        }
        tasksChanged = true;
        // grouped optimistic meta 也不能整对象覆盖 sessions-index。
        // 否则虽然显式 sort_order 没变，行内时间/phase 会被 tasks-index 时间污染。
        // grouped draft 提升的最小 overlay 标题为空，整对象展开
        // 会持续压住 sessions-index 后续下发的真实标题。先按 task meta 字段权威合并，
        // 再保留 sessions-index 拥有的 membership/activity 字段。
        return mergeTaskListMembershipFields(task, {
          ...mergeTaskWithOptimisticMeta(task, optimisticTask),
          unreadAt: task.unreadAt,
        });
      });
      if (!tasksChanged) {
        return node;
      }
      changed = true;
      return { ...node, tasks };
    }

    const taskKey = buildTaskEntityKey(node.task);
    visibleTaskKeys.add(taskKey);
    const optimisticTask = optimisticTaskByKey.get(taskKey);
    if (!optimisticTask) {
      return node;
    }
    changed = true;
    return {
      ...node,
      task: mergeTaskListMembershipFields(node.task, {
        ...mergeTaskWithOptimisticMeta(node.task, optimisticTask),
        unreadAt: node.task.unreadAt,
      }),
    };
  });

  const missingVisibleTasks = [...optimisticTaskByKey.entries()]
    .filter(
      // 只允许明确的草稿提升在索引行到达前占位。正在查看的历史行也可能已经置顶、归档或删除。
      ([taskKey]) => promotedDraftByTaskKey.has(taskKey) && !visibleTaskKeys.has(taskKey),
    )
    .map(([, task]) => task)
    .sort((left, right) => {
      if (right.updatedAt !== left.updatedAt) {
        return right.updatedAt - left.updatedAt;
      }
      if (right.createdAt !== left.createdAt) {
        return right.createdAt - left.createdAt;
      }
      return right.taskId.localeCompare(left.taskId);
    });

  if (missingVisibleTasks.length === 0) {
    return applyPromotedGroupPlacements(
      changed ? { nodes } : params.view,
      promotedDraftByTaskKey,
      placementTaskByKey,
    );
  }

  const groupMissingTasksByGroupId = new Map<string, ZCodeTaskMeta[]>();
  const topMissingTasks: ZCodeTaskMeta[] = [];
  for (const task of missingVisibleTasks) {
    const promotedDraft = promotedDraftByTaskKey.get(buildTaskEntityKey(task));
    if (promotedDraft?.placement.type === "group") {
      const groupTasks = groupMissingTasksByGroupId.get(promotedDraft.placement.groupId) ?? [];
      groupTasks.push(task);
      groupMissingTasksByGroupId.set(promotedDraft.placement.groupId, groupTasks);
      continue;
    }
    topMissingTasks.push(task);
  }

  const nodesWithGroupDraftTasks = nodes.map((node) => {
    if (node.type !== "group") {
      return node;
    }
    const groupTasks = groupMissingTasksByGroupId.get(node.group.id);
    if (!groupTasks?.length) {
      return node;
    }
    return { ...node, tasks: [...groupTasks, ...node.tasks] };
  });
  const missingGroupTasksWithoutGroup = [...groupMissingTasksByGroupId.entries()]
    .filter(([, tasks]) => tasks.length > 0)
    .flatMap(([groupId, tasks]) =>
      nodes.some((node) => node.type === "group" && node.group.id === groupId) ? [] : tasks,
    );

  // grouped 视图以前只展示 sqlite query 的结果；首发 task 已写入本地 optimistic
  // cache，但服务端初始 snapshot 为避免闪 "New session" 会延后广播，导致 grouped 列表要等重启
  // 或下一次全量刷新才看见新 task。这里只补已被 grouped hook 标记为临时可见的 optimistic task，
  // 避免把已归档/置顶等其它本地缓存误插回 grouped 顶层；从 grouped 草稿提升来的 task
  // 还会沿用临时实体所在的 group/top 位置，直到 sqlite 排序保存完成。
  return applyPromotedGroupPlacements(
    {
      nodes: [
        ...topMissingTasks.concat(missingGroupTasksWithoutGroup).map((task) => ({
          type: "task" as const,
          task,
        })),
        ...nodesWithGroupDraftTasks,
      ],
    },
    promotedDraftByTaskKey,
    placementTaskByKey,
  );
}

export function shouldHideGroupedTaskContent(params: {
  initialized: boolean;
  loading: boolean;
  hasNodes: boolean;
  /**
   * 门禁只该拦首屏。已经画出过列表之后再回到隐藏态，就是用户看到的
   * 「grouped 整块闪一下」——祖先重挂载和后台刷新都会走到这里。
   * 画过一次之后一律继续渲染上一份列表：旧数据优于空白。
   */
  hasPaintedOnce?: boolean;
}): boolean {
  if (params.hasPaintedOnce) {
    return false;
  }
  return !params.initialized || (params.loading && !params.hasNodes);
}

function isGroupedTaskViewInitialized(params: {
  remoteDataInitialized: boolean;
  hydratingEndpointKeys: readonly string[];
  /**
   * 这个门禁只负责首屏。以前它直接读当前的 hydrating 状态，运行中任务每输出一次 tool
   * 结果都会让 Controller 列表重查一轮（loading=true），门禁随之关门、grouped 主体整棵卸载再
   * 重挂载——表现为左侧分组列表抖动。就绪一次之后永久保持就绪，后台刷新不再回到首屏态。
   */
  previouslyInitialized?: boolean;
}): boolean {
  if (params.previouslyInitialized) {
    return true;
  }
  return params.remoteDataInitialized && params.hydratingEndpointKeys.length === 0;
}

function groupedNodeIdentityKey(node: ZCodeGroupedTaskView["nodes"][number]): string {
  if (node.type === "group") {
    return `group:${node.group.id}`;
  }
  return `task:${groupedTaskKey(node.task)}`;
}

function areGroupedNodesEquivalent(
  previous: ZCodeGroupedTaskView["nodes"][number],
  next: ZCodeGroupedTaskView["nodes"][number],
): boolean {
  if (previous.type !== next.type || previous.sortOrder !== next.sortOrder) {
    return false;
  }
  if (previous.type === "group" && next.type === "group") {
    // 用结构比较而非 JSON.stringify：group meta 经 IPC/join 重建后 key 顺序不保证稳定，
    // 字符串比较会让等价判断恒为 false，节点稳定化静默退化成每帧全新引用。
    if (!areStabilizedValuesEquivalent(previous.group, next.group)) {
      return false;
    }
    return (
      previous.tasks.length === next.tasks.length &&
      next.tasks.every((task, index) => task === previous.tasks[index])
    );
  }
  return previous.type === "task" && next.type === "task" && previous.task === next.task;
}

/**
 * grouped refresh 每轮都重建整棵视图对象树，即使内容没变（或只变了一条），
 * 所有 group/task 行都会拿到新引用整体重渲染——表现为侧栏分组列表"重新加载"。
 * 这里做节点级引用稳定化：等价节点复用旧对象；整树等价时返回旧视图（setState 同引用直接 bail）。
 */
function stabilizeGroupedView(
  previous: ZCodeGroupedTaskView,
  next: ZCodeGroupedTaskView,
): ZCodeGroupedTaskView {
  if (previous.nodes.length === 0) {
    return next;
  }
  const previousByKey = new Map(previous.nodes.map((node) => [groupedNodeIdentityKey(node), node]));
  let identical = previous.nodes.length === next.nodes.length;
  const nodes = next.nodes.map((node, index) => {
    const previousNode = previousByKey.get(groupedNodeIdentityKey(node));
    if (previousNode && areGroupedNodesEquivalent(previousNode, node)) {
      if (identical && previous.nodes[index] !== previousNode) {
        identical = false;
      }
      return previousNode;
    }
    identical = false;
    return node;
  });
  return identical ? previous : { nodes };
}

const EMPTY_VIEW: ZCodeGroupedTaskView = { nodes: [] };

export function useGroupedTaskView(params: { workspaceTabs: WorkspaceTabState[] }) {
  const services = useBaseWorkspaceServices();
  // 分组结构和常规任务行都只取当前窗口打开的本地工作区。
  const localWorkspaceTabs = useLocalWorkspaceScopes({
    workspaceTabs: params.workspaceTabs,
  });
  // scopes 过去 memo 在 tabs 数组身份上。父级重建同值数组就会换掉 refresh 身份，
  // 让「refresh 变化即刷新」的 effect 再跑一轮 setState，进而触发下一次渲染——自激刷新环，
  // 每帧都在发 RPC 并让门禁/空态有机会闪。这里改成值签名，和 useGlobalTaskList 保持一致。
  const localWorkspaceScopeSignature = JSON.stringify(
    localWorkspaceTabs
      .map(
        (tab) =>
          [
            buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity),
            tab.workspacePath,
            tab.workspaceIdentity ?? null,
            tab.workspacePurpose ?? null,
          ] as const,
      )
      .sort(
        (
          [leftKey, leftPath, leftIdentity, leftPurpose],
          [rightKey, rightPath, rightIdentity, rightPurpose],
        ) =>
          // 逐级 tie-break：只按 workspaceKey 排序时，同 key 不同 purpose 的两个 tab 比较结果为 0，
          // 稳定排序保留输入顺序——tabs 数组里互换位置就会换出新签名并触发一次多余 refresh。
          String(leftKey).localeCompare(String(rightKey)) ||
          String(leftPath).localeCompare(String(rightPath)) ||
          String(leftIdentity ?? "").localeCompare(String(rightIdentity ?? "")) ||
          String(leftPurpose ?? "").localeCompare(String(rightPurpose ?? "")),
      ),
  );
  const scopes = useMemo(
    () => buildWorkspaceScopes(localWorkspaceTabs),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 值签名等价即复用，避免父级数组换身份触发刷新环。
    [localWorkspaceScopeSignature],
  );
  const service = services.zcodeTaskService;
  // 工作区集合和代理共同标识一次读取。重连即使路径、版本都相同，也不能复用旧端的结果。
  const source = useMemo(() => new GroupedTaskSnapshotReader(service, scopes), [service, scopes]);
  const activeSource = useRef<GroupedTaskSnapshotReader | null>(source);
  const requestIdRef = useRef(0);
  const [snapshot, setSnapshot] = useState<{
    source: GroupedTaskSnapshotReader;
    view: ZCodeGroupedTaskView;
    failed: boolean;
  } | null>(null);
  const current = snapshot?.source === source ? snapshot : null;
  const view = current?.view ?? EMPTY_VIEW;
  const setView = useCallback(
    (update: (current: ZCodeGroupedTaskView) => ZCodeGroupedTaskView) => {
      setSnapshot((previous) =>
        previous?.source === source ? { ...previous, view: update(previous.view) } : previous,
      );
    },
    [source],
  );
  const [pendingWrites, setPendingWrites] = useState(0);
  useLayoutEffect(() => {
    activeSource.current = source;
    return () => {
      source.invalidate();
      activeSource.current = null;
      requestIdRef.current++;
    };
  }, [source]);
  const taskListVersionSignature = useZCodeSessionStore((state) =>
    JSON.stringify(
      scopes.map((tab) => {
        const workspaceKey = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
        const workspaceState = selectWorkspaceZCodeState(
          state,
          tab.workspacePath,
          tab.workspaceIdentity,
        );
        return [workspaceKey, workspaceState.taskListVersion] as const;
      }),
    ),
  );
  const controllerTaskFacts = useGlobalTaskList({
    kind: "active",
    workspaceTabs: localWorkspaceTabs,
    sortBy: "updated",
    searchQuery: "",
    expanded: true,
    collapsedLimit: 1,
  });
  const sessionsIndexItems = controllerTaskFacts.items;
  const initializedLatchRef = useRef(false);
  const initialized = isGroupedTaskViewInitialized({
    remoteDataInitialized: current !== null,
    hydratingEndpointKeys: controllerTaskFacts.loading ? ["window-controller"] : [],
    previouslyInitialized: initializedLatchRef.current,
  });
  initializedLatchRef.current = initialized;
  const membershipVersion = useTaskListMembershipVersion();
  // 控制端不能为另一 Host 写分组。远端草稿即使与本地同路径、同 taskId 也不能混入。
  const optimisticTaskOverlayByWorkspaceKey =
    useWorkspaceTaskOptimisticOverlayByWorkspaceKey(localWorkspaceTabs);
  const clearPromotedGroupedDraftTask = useZCodeSessionStore(
    (state) => state.clearPromotedGroupedDraftTask,
  );
  const [failedPromotion, setFailedPromotion] = useState<GroupedTaskSnapshotReader | null>(null);
  const promotionPending = useRef<GroupedTaskSnapshotReader | null>(null);
  const displayedViewRef = useRef<ZCodeGroupedTaskView>({ nodes: [] });
  const displayedView = useMemo(() => {
    if (failedPromotion === source) return view;
    // overlay 帧（运行中任务的 optimistic meta 回写）会绕过 view 的节点稳定化，
    // 每次都产出新的 group/task 节点对象，让侧栏整棵列表重渲染并重测量虚拟器。
    // 展示视图再过一遍同一套节点级稳定化，等价时连数组身份都保持不变。
    const nextDisplayedView = stabilizeGroupedView(
      displayedViewRef.current,
      mergeGroupedTaskViewWithOptimistic({
        view,
        optimisticOverlays: optimisticTaskOverlayByWorkspaceKey.values(),
      }),
    );
    displayedViewRef.current = nextDisplayedView;
    return nextDisplayedView;
  }, [failedPromotion, optimisticTaskOverlayByWorkspaceKey, source, view]);

  const refresh = useCallback(async () => {
    if (activeSource.current !== source) return;
    const requestId = ++requestIdRef.current;
    try {
      // 活动帧只做内存 join；结构/成员版本变化或显式失效才重新取索引。
      const data = await source.load(`${membershipVersion}:${taskListVersionSignature}`);
      if (!data || requestIdRef.current !== requestId) return;
      const next = buildGroupedTaskViewFromSessions({ ...data, sessions: sessionsIndexItems });
      setSnapshot((previous) => {
        const stable =
          previous?.source === source ? stabilizeGroupedView(previous.view, next) : next;
        return previous?.view === stable && !previous.failed
          ? previous
          : { source, view: stable, failed: false };
      });
    } catch (error) {
      if (requestIdRef.current !== requestId) return;
      logger.error("[useGroupedTaskView] 加载 grouped task 视图失败", error);
      setSnapshot((previous) => ({
        source,
        view: previous?.source === source ? previous.view : EMPTY_VIEW,
        failed: true,
      }));
    }
  }, [membershipVersion, sessionsIndexItems, source, taskListVersionSignature]);
  const refreshRef = useRef(refresh);
  useLayoutEffect(() => {
    refreshRef.current = refresh;
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const disposables = scopes.map((scope) =>
      service.onDynamicWorkspaceEvent(scope)((event) => {
        if (
          event.type === "workspace_task_list_changed" &&
          shouldRefetchTaskListMembershipForWorkspaceEvent(event)
        ) {
          bumpTaskListMembershipVersionForWorkspaceEvent(event);
        }
      }),
    );
    return () => disposables.forEach((disposable) => disposable.dispose());
  }, [scopes, service]);

  // 所有组织变更都只写一次。失败和冲突也要丢掉旧快照重读，而不是把手势开始时的树写回。
  const mutate = useCallback(
    async <T>(write: () => Promise<T>): Promise<T> => {
      if (activeSource.current !== source) throw new Error("Grouped task scope 已变化");
      setPendingWrites((count) => count + 1);
      try {
        return await write();
      } finally {
        if (activeSource.current === source) {
          source.invalidate();
          await refreshRef.current();
        }
        setPendingWrites((count) => count - 1);
      }
    },
    [source],
  );

  const applyOrder = useCallback(
    async (origin: ZCodeGroupedTaskView, next: ZCodeGroupedTaskView) => {
      const change = buildGroupedOrderChange(origin, next, scopes);
      if (change) await mutate(() => service.applyGroupedTaskViewOrder(change));
    },
    [mutate, scopes, service],
  );

  useEffect(() => {
    if (
      !current ||
      current.failed ||
      failedPromotion === source ||
      promotionPending.current === source
    )
      return;
    let next = view;
    const promoted: ZCodeTaskMeta[] = [];
    for (const overlay of optimisticTaskOverlayByWorkspaceKey.values()) {
      for (const [taskId, draft] of Object.entries(overlay.promotedGroupedDraftTaskByTaskId)) {
        const key = buildTaskEntityKey({ ...draft, taskId });
        const task = findTaskInGroupedView(view, key);
        if (!task) continue;
        // 首发可能先有临时行，再有权威行。只允许从已确认的顶层移入一次；
        // 已被整理过的成员、已取消的组不再被旧 placement 拉回。
        if (
          draft.placement.type === "group" &&
          view.nodes.some((node) => node.type === "task" && buildTaskEntityKey(node.task) === key)
        ) {
          const moved = moveTaskToGroupStart(next, {
            activeTaskKey: groupedTaskKey(task),
            groupId: draft.placement.groupId,
          });
          if (moved !== next) {
            promoted.push(task);
            next = moved;
            continue;
          }
        }
        clearPromotedGroupedDraftTask(task.workspacePath, taskId, task.workspaceIdentity);
      }
    }
    if (promoted.length === 0) return;
    // 同一帧的多个提升共用一次排序事务。失败只保留已读快照，显式重试时再提交组织动作。
    promotionPending.current = source;
    void applyOrder(view, next)
      .then(() => {
        if (activeSource.current !== source) return;
        for (const task of promoted) {
          clearPromotedGroupedDraftTask(task.workspacePath, task.taskId, task.workspaceIdentity);
        }
      })
      .catch((error) => {
        if (activeSource.current === source) setFailedPromotion(source);
        logger.error("[useGroupedTaskView] 保存 grouped 草稿提升位置失败", error);
      })
      .finally(() => {
        if (promotionPending.current === source) promotionPending.current = null;
      });
  }, [
    applyOrder,
    clearPromotedGroupedDraftTask,
    current,
    failedPromotion,
    optimisticTaskOverlayByWorkspaceKey,
    source,
    view,
  ]);

  const retry = useCallback(async () => {
    await refresh();
    setFailedPromotion((failed) => (failed === source ? null : failed));
  }, [refresh, source]);

  const createGroup = useCallback(() => mutate(() => service.createTaskGroup()), [mutate, service]);
  const renameGroup = useCallback(
    async (groupId: string, title: string) => {
      const node = view.nodes.find((entry) => entry.type === "group" && entry.group.id === groupId);
      const next = title.trim();
      if (!next || node?.type !== "group" || node.group.title === next) return;
      await mutate(() =>
        service.renameTaskGroup({ groupId, title: next, workspaceScopes: scopes }),
      );
    },
    [mutate, scopes, service, view],
  );
  const updateGroupColor = useCallback(
    async (groupId: string, color: ZCodeTaskGroupColor) => {
      const node = view.nodes.find((entry) => entry.type === "group" && entry.group.id === groupId);
      if (node?.type !== "group" || node.group.color === color) return;
      await mutate(() => service.updateTaskGroupColor({ groupId, color, workspaceScopes: scopes }));
    },
    [mutate, scopes, service, view],
  );
  const ungroupGroup = useCallback(
    (groupId: string) =>
      mutate(() => service.deleteTaskGroup({ groupId, workspaceScopes: scopes })),
    [mutate, scopes, service],
  );

  return {
    view: displayedView,
    setView,
    source,
    loading: !current,
    initialized,
    failed: current?.failed || failedPromotion === source,
    saving: pendingWrites > 0,
    refresh: retry,
    createGroup,
    renameGroup,
    updateGroupColor,
    ungroupGroup,
    applyOrder,
  };
}
