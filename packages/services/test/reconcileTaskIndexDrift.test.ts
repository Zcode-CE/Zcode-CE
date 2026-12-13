import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Emitter } from "@zcode/rpc";
import type { ZCodeTaskMeta, ZCodeWorkspaceEvent } from "@zcode/shared";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import {
  V4_WIRE_PROTOCOL_VERSION,
  sessionsIndexTopic,
  type SessionsIndexReconcileResult,
  type SessionsIndexTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createZCodeTaskIndexSyncer } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";
import { reconcileTaskIndexDrift } from "../src/zcode-agent/reconcileTaskIndexDrift.js";

/**
 * 上游 3.16.2 W1：services 侧的索引漂移校准（能力探测 + 克制判据）。
 *
 * 三条判据，各自对应一个真实的静默错误：
 * 1. 能力探测：旧 CLI 没有 reconcile 时整体跳过——不能"没能力就当没会话"，那会删光列表。
 * 2. 只消费明确删除：exists:false 只是这次查询没命中（类型过滤、分页外、身份不符），
 *    以缺席推断删除不可逆；只有 deleted:true 才收口索引行。
 * 3. 有界：单批 <= 256（协议上限），一次校准不能把上千行塞进一个请求。
 *
 * 传输由 bootstrap gateway 专测覆盖；写入、读回和直播竞争在下方用独立的内存 SQLite 断言。
 */

const WORKSPACE = { workspacePath: "/work/app" } as const;

function meta(taskId: string): ZCodeTaskMeta {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: WORKSPACE.workspacePath,
    createdAt: 1,
    updatedAt: 2,
    mode: "default",
    provider: ZCODE_AGENT_PROVIDER,
  } as ZCodeTaskMeta;
}

test("未读按 active 索引先过滤再分页，含置顶，排除已读、归档和删除", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  t.after(() => repo.close());
  for (const id of ["pinned", "regular", "read", "archived", "deleted"]) {
    await repo.syncTaskMeta({
      meta: {
        ...meta(id),
        updatedAt: id === "read" ? 5 : 2,
        unreadAt: id === "read" ? undefined : 17,
      },
      pinned: id === "pinned",
      archived: id === "archived",
      deleted: id === "deleted",
    });
  }
  const params = {
    kind: "active" as const,
    onlyUnread: true,
    workspaceScopes: [WORKSPACE],
    sortBy: "updated" as const,
  };
  const result = await repo.queryTaskList(params);
  assert.deepEqual(
    result.items.map((item) => [item.taskId, item.pinned]),
    [
      ["regular", false],
      ["pinned", true],
    ],
  );
  const page = await repo.queryTaskList({ ...params, limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.items[0]?.taskId, "regular");
  assert.deepEqual(
    (await repo.queryTaskList({ ...params, kind: "timeline" })).items.map((item) => item.taskId),
    ["regular"],
  );
});

test("索引正文只随明确正文写入更新，搜索按工作区隔离，普通列表不返回摘要", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  t.after(() => repo.close());
  const target = meta("same");
  const remote = { ...target, workspaceIdentity: "remote:docker:a:/work/app" };
  const page = { workspaceScopes: [target], kind: "active" as const, sortBy: "updated" as const };
  const phrase = "needle";
  await repo.syncTaskMetaAtGroupedTop({
    meta: target,
    searchableText: `${phrase} ${"a".repeat(130)} ${phrase} ${phrase}`,
  });
  await repo.syncTaskMeta({ meta: remote, searchableText: "只在另一台机器" });
  await repo.syncTaskMeta({ meta: target });
  await repo.applyAgentPatch({ ...target, patch: { title: "刷新" } });
  await repo.updateTaskState({ ...target, patch: { unreadAt: 100 } });
  await repo.clearTaskUnreadIfMatches({ ...target, expectedUnreadAt: 100 });
  const result = await repo.queryTaskList({ ...page, search: " NEEDLE " });
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.title, "刷新");
  assert.equal(result.items[0]?.searchSnippets?.length, 2);
  assert.ok(result.items[0]?.searchSnippet?.startsWith("needle "));
  assert.equal((await repo.queryTaskList(page)).items[0]?.searchSnippet, undefined);
  assert.equal((await repo.queryTaskList({ ...page, search: "另一台" })).total, 0);
  await repo.syncTaskMeta({ meta: target, searchableText: "" });
  assert.equal((await repo.queryTaskList({ ...page, search: phrase })).total, 0);
  const remotePage = await repo.queryTaskList({
    ...page,
    workspaceScopes: [remote],
    search: "另一台",
  });
  assert.equal(remotePage.items[0]?.searchSnippet, "只在另一台机器");
});

test("自动归档只改动截止时间前已读的普通已完成任务，并保留创建与搜索信息", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  t.after(() => repo.close());
  for (const id of ["old", "new", "running", "unread", "pinned", "hidden", "archived"]) {
    await repo.syncTaskMeta({
      meta: {
        ...meta(id),
        status: id === "running" ? "running" : "completed",
        updatedAt: id === "new" ? Date.now() : 1,
        unreadAt: id === "unread" ? 9 : undefined,
      },
      archived: id === "archived",
      pinned: id === "pinned",
      deleted: id === "hidden",
      searchableText: "src/answer.ts",
    });
  }
  const eligible = { ...WORKSPACE, provider: ZCODE_AGENT_PROVIDER, olderThanDays: 2 };
  assert.deepEqual(
    (await repo.archiveStaleTasks(eligible)).map((m) => m.taskId),
    ["old"],
  );
  assert.deepEqual(await repo.archiveStaleTasks(eligible), []);
  const { items } = await repo.queryTaskList({
    kind: "archived",
    workspaceScopes: [WORKSPACE],
    sortBy: "created",
    search: "answer",
  });
  assert.deepEqual(
    items.map((item) => item.taskId),
    ["old", "archived"],
  );
  assert.equal(items[0]?.searchSnippet, "src/answer.ts");
});

function createRepo(taskIds: string[]) {
  const listed: unknown[] = [];
  const updates: Array<{ taskId: string; patch: unknown }> = [];
  return {
    listed,
    updates,
    repo: {
      listTaskMetas: async (params: unknown) => {
        listed.push(params);
        return taskIds.map(meta);
      },
      updateTaskState: async (params: { taskId: string; patch: unknown }) => {
        updates.push({ taskId: params.taskId, patch: params.patch });
        return meta(params.taskId);
      },
    },
  };
}

function fact(deleted: boolean, sessionId: string) {
  return {
    sessionId,
    exists: true as const,
    deleted,
    title: sessionId,
    titleSource: "generated" as const,
    createdAt: 1,
    updatedAt: 2,
  };
}

test("能力探测：旧 CLI 无 reconcileSessionsIndexV4 → 不查索引、不改行", async () => {
  const { listed, updates, repo } = createRepo(["a", "b"]);
  await reconcileTaskIndexDrift({
    target: WORKSPACE,
    visibleSessionIds: new Set(["a"]),
    agentService: {},
    taskIndexRepo: repo,
    isCurrent: () => true,
    onChanged: () => assert.fail("不应广播变更"),
  });
  assert.deepEqual(listed, []);
  assert.deepEqual(updates, []);
});

test("只对快照缺席的行发查询，且只收口 CLI 明确删除的行", async () => {
  const { listed, updates, repo } = createRepo(["visible", "deleted", "absent"]);
  const queried: string[][] = [];
  const removed: string[] = [];
  await reconcileTaskIndexDrift({
    target: WORKSPACE,
    visibleSessionIds: new Set(["visible"]),
    agentService: {
      reconcileSessionsIndexV4: async ({ sessionIds }) => {
        queried.push([...sessionIds]);
        return {
          sessions: [fact(true, "deleted"), { sessionId: "absent", exists: false, deleted: false }],
        } satisfies SessionsIndexReconcileResult;
      },
    },
    taskIndexRepo: repo,
    isCurrent: () => true,
    onChanged: (_taskId, _meta, reason) => removed.push(reason),
  });
  // 可见行不进 reconcile（快照已给出它的状态）。
  assert.deepEqual(queried, [["deleted", "absent"]]);
  // provider 过滤：查询与写入都必须限定在 CLI provider 上。
  assert.deepEqual(listed, [{ ...WORKSPACE, provider: ZCODE_AGENT_PROVIDER }]);
  // exists:false 不是删除；只有 deleted:true 收口。
  assert.deepEqual(updates, [{ taskId: "deleted", patch: { deleted: true } }]);
  assert.deepEqual(removed, ["task_deleted"]);
});

test("分批：超过 256 个缺席 ID 时按协议上限切开", async () => {
  const ids = Array.from({ length: 300 }, (_, i) => `s${i}`);
  const { repo } = createRepo(ids);
  const batches: number[] = [];
  await reconcileTaskIndexDrift({
    target: WORKSPACE,
    visibleSessionIds: new Set(),
    agentService: {
      reconcileSessionsIndexV4: async ({ sessionIds }) => {
        batches.push(sessionIds.length);
        return { sessions: [] };
      },
    },
    taskIndexRepo: repo,
    isCurrent: () => true,
    onChanged: () => undefined,
  });
  assert.deepEqual(batches, [256, 44]);
});

test("代际校验：isCurrent 转假后立即停止，不再写后续行", async () => {
  const { updates, repo } = createRepo(["a", "b", "c"]);
  let live = true;
  await reconcileTaskIndexDrift({
    target: WORKSPACE,
    visibleSessionIds: new Set(),
    agentService: {
      reconcileSessionsIndexV4: async ({ sessionIds }) => ({
        sessions: sessionIds.map((sessionId) => fact(true, sessionId)),
      }),
    },
    taskIndexRepo: repo,
    isCurrent: () => live,
    onChanged: () => {
      // 第一行写完后订阅已换代：后续行不得再落库。
      live = false;
    },
  });
  assert.deepEqual(updates, [{ taskId: "a", patch: { deleted: true } }]);
});

test("持久事实只更新索引拥有的投影；旧 CLI 缺结果保留原状态，归档、置顶、未读和手动标题不变", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  t.after(() => repo.close());
  const remote = { ...WORKSPACE, workspaceIdentity: "remote:docker:a:/work/app" };
  const manual = {
    ...meta("manual"),
    ...remote,
    status: "error" as const,
    lastError: { message: "保留" },
    unreadAt: 17,
  };
  await repo.syncTaskMeta({ meta: manual, titleOverridden: true, archived: true });
  await repo.syncTaskMeta({ meta: { ...meta("failed"), ...remote }, pinned: true });
  await repo.syncTaskMeta({
    meta: { ...meta("cancelled"), ...remote, status: "error", lastError: { message: "旧错误" } },
  });
  await repo.syncTaskMeta({
    meta: { ...meta("failed"), workspaceIdentity: "remote:docker:b:/work/app" },
  });
  const changes: string[] = [];
  const run = () =>
    reconcileTaskIndexDrift({
      target: remote,
      taskIndexRepo: repo,
      visibleSessionIds: new Set(),
      isCurrent: () => true,
      agentService: {
        reconcileSessionsIndexV4: async () => ({
          sessions: [
            { ...fact(false, "manual"), title: "自动标题", updatedAt: 11 },
            {
              ...fact(false, "failed"),
              title: "自定义",
              titleSource: "custom",
              createdAt: 3,
              updatedAt: 12,
              lastOutcome: "error",
            },
            { ...fact(false, "cancelled"), updatedAt: 13, lastOutcome: "interrupted" },
            fact(true, "failed"),
          ],
        }),
      },
      onChanged: (id, value) => {
        assert.equal(value?.workspaceIdentity, remote.workspaceIdentity);
        changes.push(id);
      },
    });
  await run();
  await run();
  assert.deepEqual(changes, ["manual", "failed", "cancelled"]);
  const [archived] = await repo.listTaskMetas({ ...remote, archived: true });
  assert.equal(archived?.title, "manual");
  assert.equal(archived?.status, "error");
  assert.equal(archived?.lastError?.message, "保留");
  assert.equal(archived?.unreadAt, 17);
  assert.equal(archived?.updatedAt, 11);
  const [pinned] = await repo.listTaskMetas({ ...remote, pinned: true });
  assert.equal(pinned?.title, "自定义");
  assert.equal(pinned?.titleOverridden, true);
  assert.equal(pinned?.createdAt, 3);
  assert.equal(pinned?.status, "error");
  const cancelled = await repo.getTaskMeta({ ...remote, taskId: "cancelled" });
  assert.equal(cancelled?.status, "completed");
  assert.equal(cancelled?.lastError, undefined);
  const other = await repo.getTaskMeta({
    ...remote,
    workspaceIdentity: "remote:docker:b:/work/app",
    taskId: "failed",
  });
  assert.equal(other?.title, "failed");
  assert.equal(other?.status, undefined);
});

test("迟到的结果与删除不能覆盖并发写入、更新的时间戳、快照可见行或复活已删除行", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  t.after(() => repo.close());
  for (const id of ["changed", "deleted", "old", "visible", "removed"]) {
    await repo.syncTaskMeta({ meta: { ...meta(id), status: "error", updatedAt: 10 } });
  }
  await reconcileTaskIndexDrift({
    target: WORKSPACE,
    taskIndexRepo: repo,
    visibleSessionIds: new Set(["visible"]),
    isCurrent: () => true,
    agentService: {
      reconcileSessionsIndexV4: async () => {
        await repo.applyAgentPatch({
          ...WORKSPACE,
          taskId: "changed",
          patch: { status: "running", updatedAt: 11 },
        });
        await repo.updateTaskState({ ...WORKSPACE, taskId: "deleted", patch: { deleted: true } });
        // 同一毫秒内不同窗口改名，不能只比较更新时钟。
        await repo.applyAgentPatch({
          ...WORKSPACE,
          taskId: "removed",
          patch: { title: "改名", updatedAt: 10 },
        });
        return {
          sessions: [
            { ...fact(false, "changed"), updatedAt: 20, lastOutcome: "completed" },
            { ...fact(false, "deleted"), updatedAt: 20, lastOutcome: "completed" },
            { ...fact(true, "removed"), updatedAt: 20 },
            { ...fact(true, "visible"), updatedAt: 20 },
            { ...fact(false, "old"), updatedAt: 9, lastOutcome: "completed" },
          ],
        };
      },
    },
    onChanged: () => assert.fail("过期/越界事实不应广播"),
  });
  const get = (taskId: string) => repo.getTaskMeta({ ...WORKSPACE, taskId });
  assert.equal((await get("changed"))?.status, "running");
  assert.equal((await get("removed"))?.title, "改名");
  assert.equal((await get("old"))?.status, "error");
  assert.equal((await get("visible"))?.status, "error");
  assert.equal(await get("deleted"), null);
});

test("冷基线不把兼容占位写成成功；同代新帧到达后，旧校准不再落库或广播", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  await repo.syncTaskMeta({ meta: { ...meta("existing"), status: "error" } });
  await repo.syncTaskMeta({ meta: { ...meta("late"), status: "running" } });
  const frames = new Emitter<SessionsIndexTopicWireCandidate>();
  const pending = Promise.withResolvers<SessionsIndexReconcileResult>();
  const started = Promise.withResolvers<void>();
  const ack = { subscriptionId: "idx", mode: "snapshot", logEpoch: "e" };
  const syncer = createZCodeTaskIndexSyncer({
    taskIndexRepo: repo,
    agentService: {
      onDynamicSessionsIndexFrame: () => frames.event,
      onDynamicWorkspaceConfigFrame: () => frames.event,
      subscribeSessionsIndexV4: async () => ({ ack }),
      subscribeWorkspaceConfigV4: async () => ({ ack }),
      unsubscribeSessionsIndexV4: async () => {},
      unsubscribeWorkspaceConfigV4: async () => {},
      listSessions: async () => [],
      reconcileSessionsIndexV4: () => {
        started.resolve();
        return pending.promise;
      },
    } as never,
  });
  t.after(() => {
    syncer.disposeAll();
    frames.dispose();
    repo.close();
  });
  const changes: ZCodeWorkspaceEvent[] = [];
  syncer.onDynamicWorkspaceEvent(WORKSPACE)((event) => changes.push(event));
  syncer.ensureWorkspaceSubscription(WORKSPACE);
  const workspaceId = WORKSPACE.workspacePath;
  const topic = sessionsIndexTopic(workspaceId);
  function frame(seq: number, payload: unknown) {
    frames.fire({
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      topic,
      subscriptionId: ack.subscriptionId,
      logicalFrameId: `frame-${seq}`,
      logicalFrameOrdinal: seq,
      deliveryKind: seq === 1 ? "initial" : "online",
      kind: "complete",
      frame: {
        topic,
        subscriptionId: ack.subscriptionId,
        sentAt: seq,
        fromSeq: seq - 1,
        toSeq: seq,
        payload,
      },
    });
  }
  const summary = {
    workspaceId,
    title: "历史",
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    createdAt: 1,
    lastActivityAt: 2,
  };
  frame(1, {
    kind: "snapshot",
    snapshot: {
      protocolVersion: 1,
      workspaceId,
      logEpoch: "e",
      sessions: [
        { ...summary, sessionId: "existing" },
        { ...summary, sessionId: "old" },
        { ...summary, sessionId: "known", lastOutcome: "completed" },
        {
          ...summary,
          sessionId: "live",
          phase: "running",
          sessionEnded: false,
          lastOutcome: "error",
        },
      ],
    },
  });
  await started.promise;
  frame(2, { kind: "deltas", deltas: [{ op: "session.removed", sessionId: "late" }] });
  pending.resolve({
    sessions: [{ ...fact(false, "late"), updatedAt: 20, lastOutcome: "completed" }],
  });
  await setImmediate();
  const status = async (taskId: string) => {
    const task = await repo.getTaskMeta({ ...WORKSPACE, taskId });
    assert.ok(task);
    return task.status;
  };
  assert.equal(await status("existing"), "error");
  assert.equal(await status("old"), undefined);
  assert.equal(await status("known"), "completed");
  assert.equal(await status("late"), "running");
  assert.equal(await status("live"), "running");
  assert.deepEqual(changes, []);
});
