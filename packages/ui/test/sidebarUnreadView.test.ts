import assert from "node:assert/strict";
import test from "node:test";
import type {
  IWindowControllerService,
  WindowHostControllerFrame,
  WindowHostControllerTaskListItem,
  ZCodeTaskListQuery,
} from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";
import { buildGroupedTaskViewFromSessions } from "../src/lib/buildGroupedTaskViewFromSessions.js";
import { fetchWorkspaceTaskRows } from "../src/lib/taskListMembershipSets.js";
import { buildWorkspaceTaskGroups } from "../src/v4/buildTaskListResultFromSessions.js";
import { mapSessionSummaryToTaskMeta } from "../src/v4/mapSessionSummaryToTaskMeta.js";
import { getTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import { deriveTaskLeadingIndicator } from "../src/lib/taskListItemPresentation.js";
import { collectTerminalTaskNotificationPayloads } from "../src/lib/taskNotificationOrchestrator.js";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";
import {
  persistSidebarTaskPreferences,
  readSidebarTaskPreferences,
} from "../src/lib/sidebarTaskPreferences.js";

import {
  buildGlobalTaskListSource,
  isGlobalTaskOffline,
  observeGlobalTaskList,
} from "../src/hooks/useGlobalTaskList.js";
import { buildUnreadTaskQuery, unreadTaskKey } from "../src/lib/unreadTaskCount.js";
import {
  createTaskNavigationHistory,
  pushNavEntry,
  removeTaskFromHistory,
} from "../src/lib/taskNavigationHistory.js";
import {
  applyTaskQueryCacheMutation,
  beginTaskRead,
  useTaskQueryCacheStore,
} from "../src/store/taskQueryCacheStore.js";
import { buildTaskEntityKey, buildTaskListCacheDescriptor } from "../src/lib/taskQueryCache.js";
import { buildWorkspaceTaskListDisplayGroups } from "../src/hooks/workspaceTaskListDisplayGroups.js";
import { syncTaskUnreadFromStatusWorkspaceEvent } from "../src/lib/taskStatusUnreadSync.js";
import { useZCodeSessionStore } from "../src/store/zcodeSessionStore.js";

function memoryStorage(initial?: string) {
  let value = initial ?? null;
  return {
    getItem: () => value,
    setItem: (_key: string, next: string) => {
      value = next;
    },
  };
}

test("未读视图偏好可持久化并读回（不新建 store）", () => {
  const storage = memoryStorage();
  persistSidebarTaskPreferences({ organizeBy: "unread", sortBy: "updated" }, storage);
  assert.equal(readSidebarTaskPreferences(storage).organizeBy, "unread");
});

test("未知视图值回退到默认（老数据不会被误读成未读）", () => {
  const storage = memoryStorage(
    JSON.stringify({ organizeBy: "some-future-mode", sortBy: "updated" }),
  );
  assert.equal(readSidebarTaskPreferences(storage).organizeBy, "project");
});

test("未读查询不受时间线首屏限制，含置顶，同路径不同身份的同名任务各算一次", async () => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: " remote ", remoteSessionId: "old" };
  const source = buildGlobalTaskListSource([local, local, remote]);
  const next = buildGlobalTaskListSource([local, { ...remote, remoteSessionId: "new" }]);
  assert.notEqual(source.generation, next.generation);
  assert.deepEqual(source.scopes, next.scopes);
  const index = Array.from({ length: 22 }, (_, i) => ({
    ...local,
    taskId: i < 20 ? String(i) : "same",
    ...(i === 21 ? { workspaceIdentity: "remote", pinned: true } : {}),
    unreadAt: i >= 20 ? 13 : undefined,
    updatedAt: 22 - i,
  })) as ZCodeTaskMeta[];
  const result = Promise.withResolvers<string[]>();
  const endpoint = (identity?: string) => ({
    listTaskList: async (query: ZCodeTaskListQuery) => {
      assert.deepEqual(query.workspaceScopes, [
        { ...local, ...(identity ? { workspaceIdentity: identity } : {}) },
      ]);
      const items = index.filter(
        (item) =>
          item.workspaceIdentity === identity &&
          (query.kind === "active" || !("pinned" in item)) &&
          (!query.onlyUnread || item.unreadAt !== undefined),
      );
      return { items: items.slice(0, query.limit), total: items.length, hasMore: false };
    },
    onDynamicWorkspaceEvent: () => () => ({ dispose() {} }),
  });
  const observer = observeGlobalTaskList({
    source,
    query: buildUnreadTaskQuery(source.scopes),
    taskListVersionSignature: "",
    service: endpoint(),
    remoteSessions: { old: { services: { zcodeTaskService: endpoint("remote") } } },
    onResult: ({ items }) => result.resolve(items.map(unreadTaskKey)),
    onError: result.reject,
  });
  try {
    assert.deepEqual(await result.promise, ['["/repo","same"]', '["remote","same"]']);
  } finally {
    observer.dispose();
  }
});

test("Web 同路径多端分别订阅；单端离线保留可信快照，不向本机串读", async () => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: "remote", remoteSessionId: "new" };
  const source = buildGlobalTaskListSource([
    local,
    remote,
    { ...local, workspaceIdentity: "offline" },
  ]);
  let title = "first";
  let fail = false;
  let got = Promise.withResolvers<void>();
  const results: string[][] = [];
  const failures: unknown[] = [];
  type Change = {
    type: "workspace_task_list_changed";
    workspacePath: string;
    workspaceIdentity?: string;
    reason: "task_meta_changed";
  };
  let emitRemote!: (change: Change) => void;
  const endpoint = (scope: typeof local & { workspaceIdentity?: string }) => ({
    listTaskList: async (query: ZCodeTaskListQuery) => {
      assert.deepEqual(query.workspaceScopes, [scope]);
      if (scope.workspaceIdentity && fail) throw new Error("offline");
      const item = {
        ...scope,
        title,
        taskId: "same",
        updatedAt: scope.workspaceIdentity ? 1 : 2,
      } as ZCodeTaskMeta;
      return { items: [item], total: 1, hasMore: false };
    },
    onDynamicWorkspaceEvent: () => (callback: typeof emitRemote) => {
      if (scope.workspaceIdentity) emitRemote = callback;
      return { dispose() {} };
    },
  });
  const observer = observeGlobalTaskList({
    source,
    query: { workspaceScopes: source.scopes, kind: "pinned", sortBy: "updated" },
    taskListVersionSignature: "",
    service: endpoint(local),
    remoteSessions: {
      new: { services: { zcodeTaskService: endpoint({ ...local, workspaceIdentity: "remote" }) } },
    },
    onResult: ({ items }) => {
      results.push(items.map((item) => `${item.workspaceIdentity ?? "local"}:${item.title}`));
      assert.equal(isGlobalTaskOffline(items[1]!, "new"), fail);
      assert.equal(isGlobalTaskOffline(items[1]!, "old"), true);
      got.resolve();
    },
    onError: (error) => failures.push(error),
  });
  try {
    await got.promise;
    title = "latest";
    fail = true;
    got = Promise.withResolvers<void>();
    emitRemote({ ...remote, reason: "task_meta_changed", type: "workspace_task_list_changed" });
    await got.promise;
    fail = false;
    await observer.refresh();
    assert.deepEqual(results, [
      ["local:first", "remote:first"],
      ["local:latest", "remote:first"],
      ["local:latest", "remote:latest"],
    ]);
    assert.equal(failures.length, 1);
  } finally {
    observer.dispose();
  }
});

test("桌面角标与未读视图共享索引；已读、置顶变更与远端换代保持精确身份", async () => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: "remote", remoteSessionId: "new" };
  const source = buildGlobalTaskListSource([local, remote]);
  const address = { ...remote, taskId: "shared" };
  let frame!: (message: WindowHostControllerFrame) => void;
  let loads = 0;
  let pinned = false;
  let unreadAt: number | undefined = 42;
  const controller: IWindowControllerService = {
    async deleteArchivedTask() {
      throw new Error("unexpected deletion");
    },
    async deleteArchivedTasks() {
      throw new Error("unexpected deletion");
    },
    async mutateTask() {
      throw new Error("unexpected mutation");
    },
    async resyncControllerV4() {
      throw new Error("unexpected resync");
    },
    onDynamicControllerFrame: () => (callback: typeof frame) => {
      frame = callback;
      return { dispose() {} };
    },
    subscribeControllerV4: async ({ topic }: { topic: string }) => ({
      ack: { subscriptionId: topic, logEpoch: "a", mode: "snapshot" as const },
    }),
    unsubscribeControllerV4: async () => {},
    listTaskList: async () => {
      loads++;
      const current = { ...address, unreadAt, pinned };
      const items = [
        { ...current, remoteSessionId: "old", unreadAt: 41 },
        ...(unreadAt == null ? [] : [current, current]),
      ] as WindowHostControllerTaskListItem[];
      return { items, total: items.length, hasMore: false };
    },
  };
  let seen = Promise.withResolvers<void>();
  const badge: string[][] = [];
  const view: boolean[][] = [];
  const options = {
    source,
    controller,
    query: buildUnreadTaskQuery(source.scopes),
    taskListVersionSignature: "",
    service: {
      listTaskList() {
        throw new Error("desktop must use Controller");
      },
      onDynamicWorkspaceEvent() {
        throw new Error("unexpected Web subscription");
      },
    },
    onError: (error: unknown) => seen.reject(error),
  };
  const first = observeGlobalTaskList({
    ...options,
    onResult: ({ items }) => badge.push(items.map(unreadTaskKey)),
  });
  const second = observeGlobalTaskList({
    ...options,
    onResult: ({ items }) => {
      view.push(items.map((item) => Boolean(item.pinned)));
      seen.resolve();
    },
  });
  let seq = 0;
  const update = () => {
    seen = Promise.withResolvers<void>();
    frame({
      topic: "controller/tasks-index",
      subscriptionId: "controller/tasks-index",
      logEpoch: "a",
      fromSeq: seq,
      toSeq: ++seq,
      sentAt: 0,
      payload: {
        kind: "deltas",
        deltas: [
          {
            op: "task.upserted",
            task: {
              address,
              membership: { active: true, archived: false, pinned },
              meta: { ...address, unreadAt } as ZCodeTaskMeta,
              sourceAvailability: "online",
              liveStatus: "idle",
            },
          },
        ],
      },
    });
    return seen.promise;
  };
  try {
    await seen.promise;
    pinned = true;
    await update();
    unreadAt = undefined;
    await update();
    assert.equal(loads, 3);
    assert.deepEqual(view, [[false], [true], []]);
    assert.deepEqual(badge, [['["remote","shared"]'], ['["remote","shared"]'], []]);
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("归档恢复后只发布最新快照；失败不冒充空列表，断开后忽略迟到结果", async () => {
  const source = buildGlobalTaskListSource([{ workspacePath: "/repo" }]);
  const snapshots = Array.from({ length: 4 }, () =>
    Promise.withResolvers<{ items: ZCodeTaskMeta[]; total: number; hasMore: boolean }>(),
  );
  let index = 0;
  let disposed = false;
  const observed: string[] = [];
  const observer = observeGlobalTaskList({
    source,
    query: { workspaceScopes: source.scopes, kind: "archived", sortBy: "updated" },
    taskListVersionSignature: "",
    service: {
      listTaskList: () => snapshots[index++]!.promise,
      onDynamicWorkspaceEvent: () => () => ({
        dispose: () => {
          disposed = true;
        },
      }),
    },
    onResult: ({ items }) => observed.push(items.map((item) => item.taskId).join()),
    onError: () => observed.push("error"),
  });
  const result = (taskId: string) => ({
    items: [{ taskId, workspacePath: "/repo" } as ZCodeTaskMeta],
    total: 1,
    hasMore: false,
  });
  const newer = observer.refresh();
  snapshots[1]!.resolve(result("latest"));
  await newer;
  snapshots[0]!.resolve(result("obsolete"));
  const failure = observer.refresh();
  snapshots[2]!.reject(new Error("offline"));
  await failure;
  const late = observer.refresh();
  observer.dispose();
  snapshots[3]!.resolve(result("closed"));
  await late;
  assert.equal(disposed, true);
  assert.deepEqual(observed, ["latest", "error"]);
});

test("归档移出历史只影响命中的工作区和任务", () => {
  const local = pushNavEntry(createTaskNavigationHistory(), "/repo", "shared");
  const remote = pushNavEntry(local, "/repo", "shared", "remote");
  assert.deepEqual(removeTaskFromHistory(remote, "/repo", "shared", " remote "), local);
});

test("已读期间不遮住后续未读，旧回包和失败回滚不覆盖新版本", () => {
  const scope = { workspacePath: "/repo", workspaceIdentity: "remote" };
  const task = { ...scope, taskId: "shared", unreadAt: 12, title: "title" } as ZCodeTaskMeta;
  const descriptor = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [scope],
    expanded: false,
    visibleLimit: 1,
    sortBy: "updated",
  });
  const key = buildTaskEntityKey(task);
  const store = useTaskQueryCacheStore.getState();
  const publish = (unreadAt: number) =>
    store.setQueryResults([
      {
        queryKey: "test",
        descriptor,
        items: [{ ...task, unreadAt }],
        unreadTaskKeys: [key],
        total: 1,
        hasMore: false,
      },
    ]);
  const group = () =>
    buildWorkspaceTaskListDisplayGroups({
      ...useTaskQueryCacheStore.getState(),
      queryConfigs: [{ workspaceKey: "remote", scope, visibleLimit: 1, queryKey: "test" }],
      optimisticTaskOverlayByWorkspaceKey: new Map(),
      previousGroupsByWorkspaceKey: new Map(),
      sortBy: "updated",
    }).groups[0]!;
  try {
    publish(12);
    const old = beginTaskRead(task, 12)!;
    publish(12);
    assert.equal(group().hasUnread, false);
    publish(13);
    old(undefined);
    assert.equal(group().items[0]?.unreadAt, 13);
    assert.equal(beginTaskRead(task, 12), null);
    const next = beginTaskRead(task, 13)!;
    applyTaskQueryCacheMutation({
      previousTask: task,
      nextTask: { ...task, unreadAt: 14 },
      previousState: { pinned: false, archived: false },
      nextState: { pinned: false, archived: false },
    });
    next(13);
    assert.equal(group().items[0]?.unreadAt, 14);
    beginTaskRead(task, 14)!(undefined);
    assert.equal(group().hasUnread, false);
  } finally {
    store.clearAll();
  }
});

test("分页以外的未读被删除后清除组头提示，不减其它工作区的计数", () => {
  const task = { workspacePath: "/repo", taskId: "hidden" };
  const store = useTaskQueryCacheStore.getState();
  const descriptor = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [task],
    expanded: false,
    visibleLimit: 1,
    sortBy: "updated",
  });
  try {
    store.setQueryResult({
      queryKey: "one",
      descriptor,
      items: [{ ...task, taskId: "visible", title: "title" } as ZCodeTaskMeta],
      unreadTaskKeys: [buildTaskEntityKey(task)],
      total: 2,
      hasMore: true,
    });
    store.removeTask({ ...task, workspaceIdentity: "remote" });
    assert.equal(useTaskQueryCacheStore.getState().resultsByQueryKey.one!.total, 2);
    store.removeTask(task);
    const current = useTaskQueryCacheStore.getState().resultsByQueryKey.one!;
    assert.deepEqual(current.unreadTaskKeys, []);
    assert.equal(current.total, 1);
    assert.equal(current.hasMore, false);
  } finally {
    store.clearAll();
  }
});

test("后台终态按连接与工作区去重；旧终态不能复活未读，新一轮需推进版本", () => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: "remote" };
  const task = { ...remote, taskId: "task", status: "completed", updatedAt: 10 } as ZCodeTaskMeta;
  const calls: string[] = [];
  const service = {
    setTaskUnread: async ({ workspaceIdentity }: { workspaceIdentity?: string }) => {
      calls.push(workspaceIdentity ?? "local");
      return { ...task, unreadAt: 12 };
    },
  };
  const before = useZCodeSessionStore.getState();
  const notify = (updatedAt: number, unreadAt?: number, source = service) =>
    syncTaskUnreadFromStatusWorkspaceEvent({
      activeWorkspace: remote,
      event: {
        ...remote,
        taskId: task.taskId,
        type: "workspace_task_list_changed",
        reason: "task_status_changed",
        unreadSignal: "background_terminal",
        taskMeta: { ...task, updatedAt, unreadAt },
      },
      service: source,
    });
  try {
    before.setActiveTaskId(local.workspacePath, task.taskId);
    notify(10);
    notify(10);
    notify(15, 12);
    notify(10);
    notify(15, 12, { ...service });
    before.setActiveTaskId(remote.workspacePath, task.taskId, remote.workspaceIdentity);
    notify(20);
    assert.deepEqual(calls, ["remote", "remote", "remote"]);
  } finally {
    useZCodeSessionStore.setState(before, true);
  }
});

const idle: SessionSummary = {
  sessionId: "shared",
  workspaceId: "/repo",
  phase: "completedSuccess",
  title: "seed",
  createdAt: 1,
  lastActivityAt: 2,
  sessionEnded: true,
  hasBackgroundWork: false,
};

test("同目录同任务 ID 按工作区隔离；空闲摘要保留失败，实时结果优先，已删除行不复活", async () => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: "remote" };
  const task = {
    ...local,
    taskId: "shared",
    title: "local",
    titleOverridden: true,
    status: "error",
    unreadAt: 7,
    createdAt: 1,
    updatedAt: 2,
  } as ZCodeTaskMeta;
  const service = {
    listTasks: async ({ workspaceIdentity }: { workspaceIdentity?: string }) =>
      workspaceIdentity ? [{ ...task, ...remote, title: "remote", unreadAt: undefined }] : [task],
  };
  const rows = await fetchWorkspaceTaskRows({ service, scopes: [local, remote] });
  const sessions = [
    mapSessionSummaryToTaskMeta(idle, local),
    mapSessionSummaryToTaskMeta({ ...idle, sessionId: "deleted" }, local),
    mapSessionSummaryToTaskMeta({ ...idle, lastOutcome: "completed" }, remote),
  ];
  const result = buildWorkspaceTaskGroups(rows, sessions, "updated");
  const summarize = (key: string) =>
    result
      .get(key)
      ?.map((item) => [
        item.title,
        item.status,
        item.unreadAt,
        deriveTaskLeadingIndicator(item, getTaskListRowActivity(item)),
      ]);
  assert.deepEqual(summarize("/repo"), [["local", "error", 7, "error"]]);
  assert.deepEqual(summarize("remote"), [["remote", "completed", undefined, "none"]]);
  const grouped = buildGroupedTaskViewFromSessions({
    structure: { groups: [], members: [], topLevelOrders: [] },
    taskIndexItems: rows,
    sessions,
  });
  assert.deepEqual(
    grouped.nodes.flatMap((node) => (node.type === "task" ? [node.task.title] : [])).sort(),
    ["local", "remote"],
  );
});

test("失败后同版本可重试，重连换服务不复用旧端数据", async () => {
  const scopes = [{ workspacePath: "/repo" }];
  let fail = true;
  const service = {
    listTasks: async () => {
      if (fail) throw new Error("offline");
      return [mapSessionSummaryToTaskMeta(idle, scopes[0]!)];
    },
  };
  const request = { service, scopes, cacheKey: "v1" };
  await assert.rejects(fetchWorkspaceTaskRows(request), /offline/);
  fail = false;
  assert.equal((await fetchWorkspaceTaskRows(request))[0]?.taskId, "shared");
  assert.deepEqual(
    await fetchWorkspaceTaskRows({ ...request, service: { listTasks: async () => [] } }),
    [],
  );
});

test("草稿、恢复和标题变化不通知；实际执行从活动进入终态才通知", () => {
  const notify = (phase: SessionSummary["phase"], next: SessionSummary = idle) =>
    collectTerminalTaskNotificationPayloads({
      previousBySessionId: new Map([[idle.sessionId, { ...idle, phase }]]),
      sessions: [next],
      formatMessage: ({ id }) => id,
    }).map((notice) => notice.status);
  assert.deepEqual(notify("draft"), []);
  assert.deepEqual(notify("error"), []);
  assert.deepEqual(notify("completedSuccess", { ...idle, title: "rename" }), []);
  assert.deepEqual(notify("running"), ["completed"]);
  assert.deepEqual(notify("running", { ...idle, phase: "error" }), ["failed"]);
});

test("未读视图文案双语在位", () => {
  for (const key of ["taskList.viewUnread", "taskList.noUnreadTasks"]) {
    assert.ok(key in zhCN, "zh-CN 缺少 " + key);
    assert.ok(key in enUS, "en-US 缺少 " + key);
  }
});
