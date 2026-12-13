import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Emitter } from "@zcode/rpc";
import {
  buildRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  ZCODE_AGENT_PROVIDER_NOT_READY_CODE,
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  zcodeSessionStateSnapshotSchema,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import {
  PROTOCOL_V4_LIMITS,
  V4_WIRE_PROTOCOL_VERSION,
  sessionsIndexTopic,
  workspaceConfigTopic,
  type SessionSummary,
  type TopicFrameDeliveryKind,
  type TopicWireFrameCandidate,
  type V4SessionsIndexSubscribeResult,
} from "@zcode/shared/zcode-protocol-v4";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import {
  ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
  type IZCodeAgentService,
  type ZCodeAgentConversationResyncParams,
  type ZCodeAgentConversationUnsubscribeParams as Unsubscribe,
  type ZCodeAgentRuntimeLifecycleEvent,
  type ZCodeAgentSessionsIndexSubscribeParams,
  type ZCodeAgentWorkspaceTarget,
} from "../src/zcode-agent/zcodeAgent.js";
import { createZCodeTaskIndexSyncer } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";

const local = { workspacePath: "/work/app" };
const remote = (container: string) => ({
  ...local,
  workspaceIdentity: buildRemoteWorkspaceIdentity(local.workspacePath, {
    kind: "docker",
    container,
  }),
});
const ack = (subscriptionId: string, logEpoch = "e"): V4SessionsIndexSubscribeResult => ({
  ack: { subscriptionId, mode: "snapshot", logEpoch },
});

async function fixture(t: TestContext, overrides: Partial<IZCodeAgentService> = {}) {
  const repo = new TaskIndexRepo(":memory:");
  await repo.ensureReady();
  const lifecycle = new Emitter<ZCodeAgentRuntimeLifecycleEvent>();
  const frames = new Emitter<TopicWireFrameCandidate>();
  const index: ZCodeAgentSessionsIndexSubscribeParams[] = [];
  const config: ZCodeAgentSessionsIndexSubscribeParams[] = [];
  const resyncs: ZCodeAgentConversationResyncParams[] = [];
  const removed: string[] = [];
  const unsubscribe = async ({ subscriptionId, runtimePolicy }: Unsubscribe) => {
    removed.push(`${runtimePolicy}:${subscriptionId}`);
  };
  const resync = async (request: ZCodeAgentConversationResyncParams) => {
    resyncs.push(request);
    return { ack: { ...ack(request.subscriptionId).ack, mode: "resume" as const } };
  };
  const agent: Partial<IZCodeAgentService> = {
    onAgentRuntimeLifecycle: lifecycle.event,
    onDynamicSessionsIndexFrame: () => frames.event,
    onDynamicWorkspaceConfigFrame: () => frames.event,
    subscribeSessionsIndexV4: async (params) => {
      index.push(params);
      return overrides.subscribeSessionsIndexV4?.(params) ?? ack("index");
    },
    subscribeWorkspaceConfigV4: async (params) => {
      config.push(params);
      return overrides.subscribeWorkspaceConfigV4?.(params) ?? ack("config");
    },
    unsubscribeSessionsIndexV4: unsubscribe,
    unsubscribeWorkspaceConfigV4: unsubscribe,
    resyncSessionsIndexV4: resync,
    resyncWorkspaceConfigV4: overrides.resyncWorkspaceConfigV4 ?? resync,
    readSession: overrides.readSession,
    listSessions: async () => [],
  };
  const syncer = createZCodeTaskIndexSyncer({
    agentService: agent as IZCodeAgentService,
    taskIndexRepo: repo,
  });
  t.after(() => {
    syncer.disposeAll();
    lifecycle.dispose();
    frames.dispose();
    repo.close();
    for (const request of [...index, ...config, ...resyncs]) {
      assert.equal(request.runtimePolicy, "existing-only");
    }
  });
  function runtime(
    generation: number,
    state: "available" | "unavailable" = "available",
    target: ZCodeAgentWorkspaceTarget = local,
  ) {
    const workspaceKey = resolveWorkspaceKey(target);
    const runtimeIdentity = { workspaceKey, generation, identity: `${workspaceKey}:${generation}` };
    lifecycle.fire({ ...target, workspaceKey, state, runtimeIdentity });
  }
  function watch(target: ZCodeAgentWorkspaceTarget = local) {
    const workspaceId = resolveWorkspaceKey(target);
    const models: string[] = [];
    const changes: unknown[] = [];
    syncer.onDynamicWorkspaceEvent(target)((event) => {
      if (event.type === "workspace_config_options_update")
        models.push(event.configOptions[0]!.name);
      if (event.type === "workspace_task_list_changed")
        changes.push([event.reason, event.unreadSignal]);
    });
    let ordinal = 0;
    function send(
      subscriptionId: string,
      deliveryKind: TopicFrameDeliveryKind,
      fromSeq: number,
      toSeq: number,
      payload: unknown,
    ) {
      const topic =
        subscriptionId === "config"
          ? workspaceConfigTopic(workspaceId)
          : sessionsIndexTopic(workspaceId);
      ordinal++;
      frames.fire({
        wireVersion: V4_WIRE_PROTOCOL_VERSION,
        topic,
        subscriptionId,
        deliveryKind,
        logicalFrameId: `frame-${ordinal}`,
        logicalFrameOrdinal: ordinal,
        kind: "complete",
        frame: { topic, subscriptionId, sentAt: ordinal, fromSeq, toSeq, payload },
      });
    }
    const summary: SessionSummary = {
      workspaceId,
      sessionId: "same",
      title: "",
      phase: "running",
      sessionEnded: false,
      hasBackgroundWork: false,
      createdAt: 1,
      lastActivityAt: 2,
    };
    const base = { protocolVersion: 1, workspaceId, logEpoch: "e" };
    function catalog(name: string) {
      return {
        configOptions: name ? [{ id: "model", type: "select", name, currentValue: name }] : [],
        slashCommands: [],
      };
    }
    return {
      models,
      changes,
      task: () => repo.getTaskMeta({ ...target, taskId: "same" }),
      seed(title: string, seq = 1) {
        const snapshot = { ...base, sessions: [{ ...summary, title }] };
        send("index", "initial", 0, seq, { kind: "snapshot", snapshot });
      },
      history(sessions: Array<Partial<SessionSummary>>) {
        const snapshot = {
          ...base,
          sessions: sessions.map((item) => ({
            ...summary,
            phase: "completedSuccess",
            sessionEnded: true,
            ...item,
          })),
        };
        send("index", "initial", 0, 1, { kind: "snapshot", snapshot });
      },
      update(title: string, seq: number, phase: SessionSummary["phase"] = "running") {
        const session = { ...summary, title, phase };
        send("index", "online", seq - 1, seq, {
          kind: "deltas",
          deltas: [{ op: "session.upserted", session }],
        });
      },
      catalog(name: string, seq = 1, logEpoch = "e", kind: TopicFrameDeliveryKind = "initial") {
        const snapshot = { ...base, logEpoch, config: catalog(name) };
        send("config", kind, 0, seq, { kind: "snapshot", snapshot });
      },
      change(name: string, seq: number) {
        send("config", "online", seq - 1, seq, {
          kind: "deltas",
          deltas: [{ op: "config.updated", config: catalog(name) }],
        });
      },
    };
  }
  return { runtime, watch, syncer, repo, config, index, removed, resyncs };
}

test("启动前只观察；单侧等待 provider 时另一侧持续更新，重复 available 不重建订阅", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, {
    subscribeSessionsIndexV4: async () => {
      if (f.index.length > 1) return ack("index");
      throw Object.assign(new Error(), { code: ZCODE_AGENT_PROVIDER_NOT_READY_CODE });
    },
  });
  const w = f.watch();
  f.syncer.ensureWorkspaceSubscription(local);
  assert.deepEqual([f.index.length, f.config.length], [0, 0]);
  f.runtime(1);
  w.catalog("first");
  await setImmediate();
  f.runtime(1);
  f.syncer.ensureWorkspaceSubscription(local);
  w.change("online", 2);
  assert.deepEqual(w.models, ["first", "online"]);
  assert.deepEqual([f.index.length, f.config.length], [1, 1]);
  t.mock.timers.tick(5_000);
  w.seed("retried");
  await setImmediate();
  assert.equal((await w.task())?.title, "retried");
  assert.deepEqual([f.index.length, f.config.length], [2, 1]);
  assert.deepEqual(f.removed, []);
});

test("单侧 unavailable 不丢运行时代际；失效后不再接收另一侧帧或重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, {
    subscribeSessionsIndexV4: async () => {
      throw Object.assign(new Error("offline"), { code: ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE });
    },
  });
  const w = f.watch();
  f.runtime(1);
  w.catalog("visible");
  await setImmediate();
  f.runtime(1);
  await setImmediate();
  w.change("still live", 2);
  f.runtime(1, "unavailable");
  w.change("stale", 3);
  f.runtime(1);
  t.mock.timers.tick(60_000);
  assert.deepEqual(w.models, ["visible", "still live"]);
  assert.equal(f.config.length, 1);
  assert.deepEqual(f.removed, []);
});

test("同 ID 换代：旧 ACK 早于新 ACK 不反退订，旧暂存和迟到通知不覆盖新目录", async (t) => {
  const old = Promise.withResolvers<V4SessionsIndexSubscribeResult>();
  const current = Promise.withResolvers<V4SessionsIndexSubscribeResult>();
  const replies = [old, current, current];
  const f = await fixture(t, { subscribeWorkspaceConfigV4: () => replies.shift()!.promise });
  const w = f.watch();
  f.runtime(1);
  w.catalog("pending-old", 1, "old");
  f.runtime(2);
  old.resolve(ack("config", "old"));
  await setImmediate();
  assert.deepEqual(f.removed, []);
  w.catalog("stale", 3, "old");
  f.watch().catalog("current", 1, "new");
  current.resolve(ack("config", "new"));
  await setImmediate();
  f.runtime(1, "unavailable");
  f.runtime(1);
  w.change("next", 2);
  assert.equal(f.config.length, 2);
  assert.deepEqual(w.models, ["current", "next"]);
  f.runtime(3);
  f.syncer.disposeAll();
  f.runtime(4);
  await setImmediate();
  assert.deepEqual(f.removed, []);
});

test("同路径远端隔离；补帧先于 ACK，期间新缺口仅从已应用水位追赶，旧恢复回执不重订新代", async (t) => {
  const a = remote("a");
  const b = remote("b");
  const requests: ZCodeAgentConversationResyncParams[] = [];
  const repair = Promise.withResolvers<V4SessionsIndexSubscribeResult>();
  const old = Promise.withResolvers<V4SessionsIndexSubscribeResult>();
  const f = await fixture(t, {
    resyncWorkspaceConfigV4: (params) => {
      requests.push(params);
      return requests.length === 1 ? repair.promise : old.promise;
    },
  });
  const left = f.watch(a);
  const right = f.watch(b);
  f.runtime(1, "available", a);
  f.runtime(1, "available", b);
  left.seed("left", 12);
  right.seed("right");
  left.catalog("", 3);
  right.catalog("safe");
  await setImmediate();
  left.change("gap", 7);
  left.catalog("recovered", 6, "e", "recovery");
  left.change("needs replay", 7);
  left.update("rename", 13);
  right.change("independent", 2);
  repair.resolve(ack("config"));
  await setImmediate();
  for (const [i, request] of requests.entries()) {
    assert.equal(request.workspaceIdentity, a.workspaceIdentity);
    assert.equal(request.runtimePolicy, "existing-only");
    assert.deepEqual(request.base, { logEpoch: "e", seq: [3, 6][i] });
  }
  assert.equal(requests.length, 2);
  assert.equal((await left.task())?.title, "rename");
  assert.equal((await right.task())?.title, "right");
  assert.deepEqual(left.models, ["recovered"]);
  assert.deepEqual(right.models, ["safe", "independent"]);
  f.runtime(2, "available", a);
  left.catalog("new");
  old.resolve(ack("wrong"));
  await setImmediate();
  left.catalog("late recovery", 7, "e", "recovery");
  left.change("live", 2);
  assert.deepEqual(left.models, ["recovered", "new", "live"]);
  assert.deepEqual(f.removed, []);
});

test("订阅 ACK 不是基线；缺损恢复只重建断档的一侧，关闭取消重试和补帧", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t, {
    subscribeWorkspaceConfigV4: async () => {
      if (f.config.length > 1) throw new Error("transient");
      return ack("config");
    },
  });
  const w = f.watch();
  f.runtime(1);
  w.seed("base");
  w.change("missing snapshot", 2);
  await setImmediate();
  assert.equal(f.resyncs[0]?.forceSnapshot, true);
  assert.equal(f.resyncs[0]?.base, null);
  t.mock.timers.tick(PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
  await setImmediate();
  w.update("continues", 2);
  w.update("gap", 5);
  await setImmediate();
  assert.equal((await w.task())?.title, "continues");
  assert.deepEqual(f.resyncs[1]?.base, { logEpoch: "e", seq: 2 });
  assert.deepEqual(f.removed, ["existing-only:config"]);
  f.syncer.disposeAll();
  t.mock.timers.tick(60_000);
  f.runtime(2);
  assert.deepEqual([f.index.length, f.config.length, f.resyncs.length], [1, 2, 2]);
  assert.deepEqual(f.removed, ["existing-only:config", "existing-only:index"]);
});

test("新代首帧补入上代未收到的历史，不唤醒会话、不把空闲占位当作任务完成", async (t) => {
  const reads: string[] = [];
  const f = await fixture(t, {
    async readSession({ sessionId }) {
      reads.push(sessionId);
      throw new Error("Session is not active");
    },
  });
  const w = f.watch();
  const turns: string[] = [];
  f.syncer.onSessionTerminalEvent((event) => turns.push(event.kind));
  f.syncer.onSessionReadyEvent((event) => turns.push(event.reason));
  f.runtime(1);
  w.seed("working");
  await setImmediate();
  await f.repo.updateTaskState({
    ...local,
    taskId: "same",
    patch: { archived: true, title: "user title", titleOverridden: true },
  });
  f.runtime(1, "unavailable");
  f.runtime(2);
  w.history([
    { title: "working" },
    { sessionId: "imported", title: "history", lastOutcome: "error" },
    { sessionId: "draft", phase: "draft" },
  ]);
  await setImmediate();
  const imported = await f.repo.getTaskMeta({ ...local, taskId: "imported" });
  assert.equal(imported?.title, "history");
  assert.equal(imported?.status, "error");
  assert.equal(await f.repo.getTaskMeta({ ...local, taskId: "draft" }), null);
  const [archived] = await f.repo.listTaskMetas({ ...local, archived: true });
  assert.equal(archived?.title, "user title");
  assert.deepEqual(reads, []);
  assert.deepEqual(turns, []);
  assert.deepEqual(w.changes, []);
});

test("终态先于 ready 且只发一次；旧代尚在读取的正文不能覆盖新标题", async (t) => {
  const read = Promise.withResolvers<ZCodeSessionStateSnapshot>();
  const policies: unknown[] = [];
  const f = await fixture(t, {
    readSession: (params) => {
      policies.push(params.runtimePolicy);
      return read.promise;
    },
  });
  const w = f.watch();
  const turns: string[] = [];
  f.syncer.onSessionTerminalEvent((event) => turns.push(event.kind));
  f.syncer.onSessionReadyEvent((event) => turns.push(event.reason));
  f.runtime(1);
  w.seed("before");
  await setImmediate();
  w.update("before", 2, "error");
  w.update("before", 2, "error");
  await setImmediate();
  assert.deepEqual(turns, ["turn.failed", "prompt_failed"]);
  assert.deepEqual(policies, ["existing-only"]);
  f.runtime(2);
  w.seed("after");
  await setImmediate();
  read.resolve(
    zcodeSessionStateSnapshotSchema.parse({
      protocol: { name: ZCODE_PROTOCOL_NAME, version: ZCODE_PROTOCOL_VERSION },
      session: {
        sessionId: "same",
        workspace: { ...local, workspaceKey: local.workspacePath },
        sessionKind: "interactive",
        title: "stale",
        mode: "build",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
      },
      settings: {
        model: { available: [] },
        thoughtLevel: { enabled: false, available: [] },
        mode: { current: "build" },
      },
      projection: {
        sessionId: "same",
        status: "idle",
        mode: "build",
        turnCount: 1,
        totalTokenCount: 0,
        contextUsed: 0,
        contextWindow: 200000,
        pendingPermissions: [],
        activeToolCalls: [],
        backgroundJobs: [],
      },
      runtime: { eventSeq: 4, stateRevision: 3, pendingRequestIds: [] },
      messages: [],
    }),
  );
  await setImmediate();
  assert.equal((await w.task())?.title, "after");
  assert.deepEqual(w.changes, [
    ["task_status_changed", "background_terminal"],
    ["task_title_changed", undefined],
  ]);
});
