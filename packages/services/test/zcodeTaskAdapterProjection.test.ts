import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  resolveWorkspaceKey,
  zcodeSessionEventSchema,
  zcodeSessionStateSnapshotSchema,
  type ZCodeSessionEvent,
  type ZCodeStreamEvent,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import type { SessionsIndexReconcileResult } from "@zcode/shared/zcode-protocol-v4";
import { collectServiceMemoryDiagnostics } from "../src/memoryDiagnostics.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";
import type {
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentServiceEvent,
  ZCodeAgentSessionSubscribeParams,
} from "../src/zcode-agent/zcodeAgent.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";

const target = { taskId: "task-1", workspacePath: "/workspace" };
const result = { success: true, content: "done" };
const toolMemoryTasks = () => collectServiceMemoryDiagnostics()["task.toolMemoryTasks"];

function createAdapter(t: TestContext, repo?: TaskIndexRepo) {
  type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];
  const sources = new Map<string, Emitter<ZCodeAgentServiceEvent>>();
  const lifecycle = new Emitter<ZCodeAgentRuntimeLifecycleEvent>();
  type Receiver = (event: ZCodeAgentServiceEvent) => void;
  let latestReceiver: Receiver;
  const disposable = () => ({ dispose() {} });
  const agent = {
    onAgentRuntimeLifecycle: lifecycle.event,
    onDynamicSessionEvent(params: ZCodeAgentSessionSubscribeParams) {
      const source = sources.get(JSON.stringify([resolveWorkspaceKey(params), params.sessionId]))!;
      return (receive: Receiver) => {
        latestReceiver = receive;
        return source.event(receive);
      };
    },
    async resumeSession() {
      return assistantSnapshot();
    },
    async closeSession() {
      return true;
    },
    async reconcileSessionsIndexV4(params: {
      sessionIds: string[];
      checkDeletion?: boolean;
    }): Promise<SessionsIndexReconcileResult> {
      return {
        sessions: params.sessionIds.map((sessionId) => ({
          sessionId,
          exists: true,
          deleted: false,
          canDelete: params.checkDeletion,
          title: sessionId,
          titleSource: "generated",
          createdAt: 1,
          updatedAt: 2,
        })),
      };
    },
    async disposeWorkspace() {},
    disposeAll() {},
  };
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: agent as unknown as Options["zcodeAgentService"],
    taskIndexRepo:
      repo ??
      ({
        async applyAgentPatch() {},
        async syncTaskMeta({ meta }: { meta: ZCodeTaskMeta }) {
          return meta;
        },
        close() {},
      } as unknown as Options["taskIndexRepo"]),
    taskIndexSyncer: {
      ensureWorkspaceSubscription() {},
      onSessionTerminalEvent: disposable,
      onSessionReadyEvent: disposable,
      emitWorkspaceTaskListChanged() {},
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  }) as IZCodeTaskService & {
    disposeAll(): void;
    disposeAllAndWait(): Promise<void>;
  };
  t.after(() => service.disposeAll());

  function runtime(
    state: ZCodeAgentRuntimeLifecycleEvent["state"],
    generation: number,
    workspaceIdentity?: string,
  ) {
    const workspace = { workspacePath: target.workspacePath, workspaceIdentity };
    const workspaceKey = resolveWorkspaceKey(workspace);
    lifecycle.fire({
      ...workspace,
      workspaceKey,
      state,
      runtimeIdentity: { workspaceKey, generation, identity: `${workspaceKey}:${generation}` },
    });
  }

  let seq = 0;
  function watch(
    workspaceIdentity?: string,
    deliveryKind: "continuous" | "replayable" | "bot-channel-continuous" = "bot-channel-continuous",
    taskId = target.taskId,
  ) {
    const params = { ...target, workspaceIdentity, taskId };
    const key = JSON.stringify([resolveWorkspaceKey(params), taskId]);
    const source = sources.get(key) ?? new Emitter<ZCodeAgentServiceEvent>();
    sources.set(key, source);
    const events: ZCodeStreamEvent[] = [];
    const subscription = service.onDynamicTaskEvent({ ...params, deliveryKind })((event) =>
      events.push(event),
    );
    function packet(type: ZCodeSessionEvent["type"], payload: unknown, turnId = "turn-1") {
      const event = zcodeSessionEventSchema.parse({
        eventId: `event-${++seq}`,
        sessionId: taskId,
        turnId,
        timestamp: seq,
        seq,
        type,
        payload,
      });
      return { type: "session.event" as const, event };
    }
    function emit(type: ZCodeSessionEvent["type"], payload: unknown, turnId?: string) {
      const envelope = packet(type, payload, turnId);
      source.fire(envelope);
      return envelope;
    }
    function schedule(toolCallId: string, toolName: string) {
      return emit("tool.updated", {
        kind: "scheduled",
        toolCallId,
        toolName,
        input: { toolCallId },
      });
    }
    function finish(toolCallId: string) {
      emit("tool.updated", { kind: "result", toolCallId, result, duration: 1 });
      const update = events.at(-1);
      assert.equal(update?.type, "tool_call_update");
      assert.deepEqual(update.input, { toolCallId });
      return update;
    }
    return { events, subscription, packet, emit, schedule, finish, receive: latestReceiver };
  }
  return { agent, runtime, service, watch };
}

test("文本流不建工具表；同名任务按工作区隔离，交错完成只释放已清空的条目", (t) => {
  const { watch } = createAdapter(t);
  const local = watch();
  const remote = watch(" remote ", "replayable");
  local.emit("model.streaming", { kind: "text_delta", delta: "hello" });
  assert.equal(local.events.at(-1)?.type, "agent_message_chunk");
  remote.emit("turn.completed", {
    response: "remote answer",
    tokenCount: 1,
    toolCallCount: 0,
    duration: 1,
    resultType: "success",
  });
  const reply = remote.events.at(-2);
  assert.equal(reply?.type, "agent_message_chunk");
  assert.equal(reply.content, "remote answer");
  assert.equal(toolMemoryTasks(), 0);
  local.schedule("a", "Read");
  local.schedule("b", "Write");
  remote.schedule("a", "Edit");
  assert.equal(toolMemoryTasks(), 2);
  assert.equal(local.finish("a").toolName, "Read");
  assert.equal(toolMemoryTasks(), 2);
  assert.equal(remote.finish("a").toolName, "Edit");
  assert.equal(toolMemoryTasks(), 1);
  local.emit("tool.updated", {
    kind: "error",
    toolCallId: "b",
    error: { type: "io", message: "failed" },
  });
  const failed = local.events.at(-1);
  assert.equal(failed?.type, "tool_call_update");
  assert.equal(failed.toolName, "Write");
  assert.equal(failed.status, "failed");
  assert.equal(toolMemoryTasks(), 0);
});

test("同任务多端只投影一次实时广播，独立重放和新订阅仍可补全结果", (t) => {
  const { service, watch } = createAdapter(t);
  const bot = watch();
  const mobile = watch(undefined, "replayable");
  const secondBot = watch();
  const mirror: ZCodeStreamEvent[] = [];
  const subscribeMirror = service.onDynamicStreamEvent(target.taskId);
  const firstMirror = subscribeMirror((event) => mirror.push(event));
  const live = bot.schedule("a", "Read");
  bot.finish("a");
  for (const events of [bot.events, mobile.events, secondBot.events, mirror]) {
    assert.deepEqual(
      events.map((event) => event.type),
      ["tool_call", "tool_call_update"],
    );
    const update = events[1];
    assert.equal(update?.type, "tool_call_update");
    assert.equal(update.toolName, "Read");
    assert.deepEqual(update.input, { toolCallId: "a" });
  }
  bot.subscription.dispose();
  secondBot.subscription.dispose();
  firstMirror.dispose();
  // 同一 live 包从订阅缓冲晚到不能重新写入；独立重放则由上游另建包装，不能按 ID 吞掉。
  mobile.receive(live);
  assert.equal(toolMemoryTasks(), 0);
  const nextMirror: ZCodeStreamEvent[] = [];
  subscribeMirror((event) => nextMirror.push(event));
  mobile.receive({ ...live });
  assert.equal(mobile.finish("a").toolName, "Read");
  assert.deepEqual(
    nextMirror.map((event) => event.type),
    ["tool_call", "tool_call_update"],
  );
  mobile.subscription.dispose();
  assert.equal(collectServiceMemoryDiagnostics()["task.taskEmitters"], 0);
  const next = watch();
  bot.receive({ ...live });
  assert.equal(toolMemoryTasks(), 0);
  next.schedule("a", "Write");
  assert.equal(next.finish("a").toolName, "Write");
});

test("连续端先退出，重放端排空缓冲时只补投未处理的最终结果", (t) => {
  const { watch } = createAdapter(t);
  const bot = watch();
  const mobile = watch(undefined, "replayable");
  const started = bot.packet("tool.updated", {
    kind: "scheduled",
    toolCallId: "a",
    toolName: "Read",
    input: { file: "a" },
  });
  const finished = bot.packet("tool.updated", {
    kind: "result",
    toolCallId: "a",
    result,
    duration: 1,
  });
  // agentService 为尚未建立的订阅缓存同一 live 包；另一端已交付 started 就退订。
  bot.receive(started);
  bot.subscription.dispose();
  for (const packet of [started, finished]) mobile.receive(packet);
  assert.deepEqual(
    mobile.events.map((event) => event.type),
    ["tool_call", "tool_call_update"],
  );
  const update = mobile.events.at(-1);
  assert.equal(update?.type, "tool_call_update");
  assert.equal(update.toolName, "Read");
  assert.deepEqual(update.input, { file: "a" });
  assert.equal(toolMemoryTasks(), 0);
});

test("后台 Agent 的启动 ACK、轮次终态和重新订阅都不能截断后续结果", (t) => {
  const { watch } = createAdapter(t);
  const first = watch(" remote ");
  first.schedule("agent", "Agent");
  first.emit("tool.updated", {
    kind: "result",
    toolCallId: "agent",
    result: { success: true, content: '{"status":"backgrounded","backgroundTaskId":"job"}' },
    duration: 1,
  });
  first.emit("turn.completed", {
    response: "",
    tokenCount: 0,
    toolCallCount: 1,
    duration: 1,
    resultType: "success",
  });
  first.emit("session.closed", {});
  first.subscription.dispose();
  const other = watch("remote");
  const next = watch("remote");
  first.subscription.dispose();
  other.subscription.dispose();
  assert.equal(next.finish("agent").toolName, "Agent");
  assert.equal(toolMemoryTasks(), 0);
});

async function seed(repo: TaskIndexRepo, taskId = target.taskId, archived = false) {
  await repo.syncTaskMeta({
    meta: {
      ...target,
      taskId,
      title: taskId,
      traceId: `trace-${taskId}`,
      mode: "build",
      provider: "glm",
      createdAt: 1,
      updatedAt: 2,
    },
    archived,
  });
}

async function assertNoLiveTools(service: IZCodeTaskService) {
  for (const clientMode of ["desktop-continuous", "web-remote-replayable"] as const) {
    const snapshot = await service.getTaskSnapshot({
      ...target,
      clientMode,
      resumeModelPolicy: "ui-resolved-only",
    });
    assert.ok(snapshot?.messages[0]);
    assert.equal(snapshot.messages[0].tools?.length ?? 0, 0);
  }
}

test("索引删除收回该任务两端的投影，迟到回调不能污染同名任务或新订阅", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { service, watch } = createAdapter(t, repo);
  await seed(repo);
  const local = watch("  ", "continuous");
  const mobile = watch(undefined, "replayable");
  const remote = watch("remote");
  const old = local.schedule("a", "Read");
  remote.schedule("a", "Edit");
  await service.deleteTask(target);
  assert.deepEqual(await service.listDeletedTaskIds(target), [target.taskId]);
  assert.equal(collectServiceMemoryDiagnostics()["task.overlays"], 0);
  mobile.receive({ ...old });
  assert.equal(toolMemoryTasks(), 1);
  await assertNoLiveTools(service);
  const next = watch();
  next.schedule("a", "Write");
  local.receive({ ...old });
  mobile.subscription.dispose();
  assert.equal(next.finish("a").toolName, "Write");
  assert.equal(remote.finish("a").toolName, "Edit");
  assert.equal(toolMemoryTasks(), 0);
});

test("归档、恢复、条件跳过和批内写失败保留工具，仅逐项提交成功才回收", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { service, watch } = createAdapter(t, repo);
  await seed(repo);
  for (const id of ["restored", "failed", "deleted"]) await seed(repo, id, true);
  const single = watch();
  const restored = watch(undefined, "continuous", "restored");
  const failed = watch(undefined, "replayable", "failed");
  const deleted = watch(undefined, "continuous", "deleted");
  for (const stream of [single, restored, failed, deleted]) stream.schedule("a", "Read");
  await service.archiveTask(target);
  await service.unarchiveTask({ ...target, taskId: "restored" });
  assert.equal(await service.deleteArchivedTask({ ...target, taskId: "restored" }), false);
  assert.equal(toolMemoryTasks(), 4);
  assert.equal(await service.deleteArchivedTask(target), true);
  assert.equal(toolMemoryTasks(), 3);
  // restored 已不在归档，不应参与写入。首个仍在归档的任务写失败，后续任务独立提交。
  t.mock.method(
    repo,
    "updateTaskState",
    () => {
      throw new Error("write failed");
    },
    { times: 1 },
  );
  assert.deepEqual(
    await service.deleteArchivedTasks({
      workspacePath: target.workspacePath,
      taskIds: ["restored", "failed", "deleted", "deleted"],
    }),
    { deletedTaskIds: ["deleted"], skippedTaskIds: ["restored"], failedTaskIds: ["failed"] },
  );
  deleted.schedule("b", "Write");
  assert.equal(toolMemoryTasks(), 2);
  assert.equal(failed.finish("a").toolName, "Read");
  assert.equal(restored.finish("a").toolName, "Read");
  assert.equal(toolMemoryTasks(), 0);
});

test("删除只接受本批明确同意的 ID，未命中、旧 CLI、删除中和忙碌都保留索引", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { agent, service } = createAdapter(t, repo);
  const ids = ["wrong-owner", "old", "deleting", "busy", "allowed"];
  for (const id of [...ids, "outside"]) await seed(repo, id, true);
  const query = agent.reconcileSessionsIndexV4;
  agent.reconcileSessionsIndexV4 = async (params) => {
    const { sessions } = await query({ ...params, sessionIds: [...params.sessionIds, "outside"] });
    return {
      sessions: sessions.map((item) => {
        if (!item.exists || item.sessionId === "wrong-owner")
          return { sessionId: item.sessionId, exists: false, deleted: false };
        if (item.sessionId === "old") return { ...item, canDelete: undefined };
        if (item.sessionId === "deleting") return { ...item, deleted: true };
        if (item.sessionId === "busy") return { ...item, canDelete: false };
        return item;
      }),
    };
  };
  assert.deepEqual(await service.deleteArchivedTasks({ ...target, taskIds: ids }), {
    deletedTaskIds: ["allowed"],
    skippedTaskIds: ids.slice(0, -1),
    failedTaskIds: [],
  });
  await assert.rejects(service.deleteTask({ ...target, taskId: "wrong-owner" }), /preflight/);
  assert.deepEqual(await service.listDeletedTaskIds(target), ["allowed"]);
});

test("预检等待时重新运行、恢复、改名或 Agent 换代，均不能用旧回执删除", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { agent, service, runtime, watch } = createAdapter(t, repo);
  runtime("available", 1);
  const taskIds = ["started", "restored", "renamed", "switched"];
  for (const id of taskIds) await seed(repo, id, true);
  const stream = watch(undefined, "continuous", "started");
  const query = agent.reconcileSessionsIndexV4;
  agent.reconcileSessionsIndexV4 = async (params) => {
    const result = await query(params);
    stream.emit("turn.started", { inputId: "input-2", turnNumber: 2, input: "continue" });
    await service.unarchiveTask({ ...target, taskId: "restored" });
    await repo.updateTaskState({ ...target, taskId: "renamed", patch: { title: "new" } });
    return result;
  };
  const batch = await service.deleteArchivedTasks({ ...target, taskIds: taskIds.slice(0, 3) });
  assert.deepEqual(batch.skippedTaskIds, taskIds.slice(0, 3));
  agent.reconcileSessionsIndexV4 = async (params) => {
    const result = await query(params);
    runtime("unavailable", 1);
    runtime("available", 2);
    return result;
  };
  assert.equal(await service.deleteArchivedTask({ ...target, taskId: "switched" }), false);
  assert.deepEqual(await service.listDeletedTaskIds(target), []);
});

test("超出协议上限的归档按批核验，后一批离线不影响已提交项", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { agent, service } = createAdapter(t, repo);
  const taskIds = Array.from({ length: 257 }, (_, index) => `task-${index}`);
  for (const id of taskIds) await seed(repo, id, true);
  const query = agent.reconcileSessionsIndexV4;
  agent.reconcileSessionsIndexV4 = (params) => {
    if (params.sessionIds.includes("task-256")) throw new Error("offline");
    return query(params);
  };
  const result = await service.deleteArchivedTasks({ ...target, taskIds });
  assert.deepEqual(result.deletedTaskIds, taskIds.slice(0, 256));
  assert.deepEqual(result.failedTaskIds, ["task-256"]);
  assert.deepEqual(
    (await repo.listTaskMetas({ archived: true })).map((t) => t.taskId),
    ["task-256"],
  );
});

test("删除写失败或关闭被拒不能预清；明确销毁后索引失败也不能沿用旧实例", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { agent, service, watch } = createAdapter(t, repo);
  await seed(repo);
  const stream = watch();
  stream.schedule("a", "Edit");
  repo.updateTaskState = async () => {
    throw new Error("write failed");
  };
  await assert.rejects(service.deleteTask(target), /write failed/);
  assert.equal(stream.finish("a").toolName, "Edit");
  stream.schedule("b", "Read");
  agent.closeSession = async () => false;
  await assert.rejects(service.closeTask(target), /not closed/);
  assert.equal(stream.finish("b").toolName, "Read");
  const stale = stream.schedule("c", "Write");
  agent.closeSession = async () => true;
  await assert.rejects(service.closeTask(target), /write failed/);
  stream.receive({ ...stale });
  assert.equal(toolMemoryTasks(), 0);
  assert.deepEqual(await service.listDeletedTaskIds(target), []);
  await assertNoLiveTools(service);
});

test("旧进程的关闭回执不能删除已重连的任务", async (t) => {
  const repo = new TaskIndexRepo(":memory:");
  const { agent, runtime, service, watch } = createAdapter(t, repo);
  await seed(repo);
  runtime("available", 1);
  const stream = watch();
  stream.schedule("a", "Read");
  const ack = Promise.withResolvers<boolean>();
  agent.closeSession = () => ack.promise;
  const pending = service.closeTask(target);
  runtime("unavailable", 1);
  runtime("available", 2);
  stream.schedule("a", "Edit");
  ack.resolve(true);
  await assert.rejects(pending, /stale/i);
  assert.deepEqual(await service.listDeletedTaskIds(target), []);
  assert.equal(stream.finish("a").toolName, "Edit");
});

test("进程退出清理离线任务并挂起旧流；换代重接两端，旧回调和重启返回不影响新工具", async (t) => {
  const { agent, runtime, service, watch } = createAdapter(t);
  const desktop = watch(undefined, "continuous");
  runtime("available", 1);
  const mobile = watch(undefined, "replayable");
  const idle = watch(undefined, "continuous", "idle");
  const remote = watch("remote");
  const old = desktop.schedule("a", "Read");
  idle.schedule("a", "Write");
  idle.subscription.dispose();
  remote.schedule("a", "Edit");
  const restart = Promise.withResolvers<void>();
  agent.disposeWorkspace = () => restart.promise;
  const pending = service.restartWorkspaceProcess(target);
  assert.equal(toolMemoryTasks(), 3);
  runtime("unavailable", 1);
  desktop.receive({ ...old });
  assert.equal(toolMemoryTasks(), 1);
  await assertNoLiveTools(service);
  runtime("available", 2);
  desktop.schedule("a", "Write");
  assert.deepEqual(mobile.events, desktop.events);
  desktop.subscription.dispose();
  mobile.receive({ ...old });
  runtime("unavailable", 1);
  restart.resolve();
  await pending;
  assert.equal(mobile.finish("a").toolName, "Write");
  assert.equal(remote.finish("a").toolName, "Edit");
  assert.equal(toolMemoryTasks(), 0);
});

test("释放预热失败不推断退出；无重启的退出也回收，已退订的监听不重接", async (t) => {
  const { agent, runtime, service, watch } = createAdapter(t);
  runtime("available", 1, "remote");
  const stream = watch(" remote ");
  const other = watch("remote", "replayable");
  stream.schedule("a", "Read");
  agent.disposeWorkspace = async () => {
    throw new Error("dispose failed");
  };
  await assert.rejects(
    service.releaseWorkspacePreparation({ ...target, workspaceIdentity: "remote" }),
    /dispose failed/,
  );
  assert.equal(stream.finish("a").toolName, "Read");
  stream.schedule("b", "Write");
  runtime("unavailable", 1, "remote");
  assert.equal(toolMemoryTasks(), 0);
  other.subscription.dispose();
  runtime("available", 2, "remote");
  stream.schedule("b", "Edit");
  assert.equal(stream.finish("b").toolName, "Edit");
  assert.equal(other.events.length, 3);
});

test("定时和普通输入按实际轮次分流；迟到的权限、正文、终态不能借用新输入身份", (t) => {
  const { watch, service } = createAdapter(t);
  const stream = watch();
  const outcomes: unknown[] = [];
  const subscription = service.onDynamicTaskTerminalOutcome(target.taskId)((outcome) =>
    outcomes.push(outcome),
  );
  t.after(() => subscription.dispose());
  stream.emit(
    "turn.started",
    {
      input: "private",
      turnNumber: 1,
      automationId: "cron",
      intent: { sourceCommandId: "scheduled" },
    },
    "old",
  );
  const started = stream.events.at(-1);
  assert.equal(started?.type, "task_run_started");
  assert.equal(started.automationId, "cron");
  assert.equal(started.inputId, "scheduled");
  stream.emit("turn.started", { input: "chat", inputId: "human", turnNumber: 2 }, "current");
  const chat = stream.events.at(-1);
  assert.equal(chat?.type, "task_run_started");
  assert.equal(chat.automationId, undefined);
  assert.equal(chat.turnIndex, 2);
  stream.emit("model.streaming", { kind: "text_delta", delta: "private" }, "old");
  assert.equal(stream.events.at(-1)?.inputId, "scheduled");
  stream.receive({
    type: "userInput.request",
    request: { sessionId: target.taskId, turnId: "old", requestId: "q", prompt: "private" },
  });
  assert.equal(stream.events.at(-1)?.inputId, "scheduled");
  stream.receive({
    type: "permission.request",
    request: {
      sessionId: target.taskId,
      turnId: "current",
      requestId: "p",
      toolCallId: "read",
      toolName: "Read",
      riskLevel: "low",
      reason: "review",
      options: [],
      input: {},
    },
  });
  assert.equal(stream.events.at(-1)?.inputId, "human");
  stream.emit(
    "turn.completed",
    {
      resultType: "cancelled",
      tokenCount: 0,
      toolCallCount: 0,
      duration: 1,
      response: "",
    },
    "old",
  );
  stream.emit("model.streaming", { kind: "text_delta", delta: "late" }, "old");
  assert.notEqual(stream.events.at(-1)?.inputId, "human");
  stream.emit("model.streaming", { kind: "text_delta", delta: "visible" }, "current");
  assert.equal(stream.events.at(-1)?.inputId, "human");
  stream.emit(
    "turn.failed",
    { error: { type: "api", message: "failed" }, turnPhase: "model" },
    "current",
  );
  assert.deepEqual(outcomes, [
    { taskId: target.taskId, inputId: "scheduled", outcome: "stopped" },
    { taskId: target.taskId, inputId: "human", outcome: "failed", error: "failed" },
  ]);
});

test("派发排队的定时命令不夺走普通输入；旧事件只有原命令 ID 时也能关联本次自动化", async (t) => {
  const { agent, watch, service } = createAdapter(t);
  const stream = watch();
  stream.emit("turn.started", { inputId: "chat", turnNumber: 0, input: "read" });
  stream.emit("model.streaming", {
    kind: "tool_input_delta",
    toolCallId: "a",
    delta: '{"toolCallId":"a"}',
  });
  const commands: unknown[] = [];
  Object.assign(agent, {
    async sendConversationCommandV4({ envelope }: { envelope: unknown }) {
      commands.push(envelope);
      return { status: "accepted" };
    },
  });
  await service.sendPrompt({
    taskId: target.taskId,
    traceId: "opaque",
    content: "private",
    automationId: "cron",
  });
  assert.partialDeepStrictEqual(commands, [
    { commandId: "opaque", payload: { automationId: "cron", text: "private" } },
  ]);
  stream.emit("model.streaming", { kind: "tool_call", toolCallId: "a", toolName: "Read" });
  assert.equal(stream.finish("a").inputId, "chat");
  stream.emit("turn.started", { turnNumber: 1, input: "private", inputId: "opaque" }, "turn-2");
  const started = stream.events.at(-1);
  assert.equal(started?.type, "task_run_started");
  assert.equal(started.automationId, "cron");
});

test("过期终态不能清掉当前输入的流式参数和归属", (t) => {
  const { watch } = createAdapter(t);
  const stream = watch();
  stream.emit("turn.started", { inputId: "current", turnNumber: 2, input: "read" });
  stream.emit("model.streaming", {
    kind: "tool_input_delta",
    toolCallId: "a",
    delta: '{"toolCallId":"a"}',
  });
  stream.emit(
    "turn.failed",
    { inputId: "previous", error: { type: "api", message: "failed" }, turnPhase: "model" },
    "previous-turn",
  );
  stream.emit("model.streaming", { kind: "tool_call", toolCallId: "a", toolName: "Read" });
  assert.equal(stream.finish("a").inputId, "current");
  assert.equal(toolMemoryTasks(), 0);
});

test("只有未完成输入的失败轮次释放空表，异步关闭注销诊断", async (t) => {
  const { service, watch } = createAdapter(t);
  const stream = watch();
  stream.emit("model.streaming", { kind: "tool_input_start", toolCallId: "pending" });
  assert.equal(toolMemoryTasks(), 1);
  stream.emit("turn.failed", { error: { type: "api", message: "failed" }, turnPhase: "model" });
  assert.equal(stream.events.at(-1)?.type, "task_error");
  assert.equal(toolMemoryTasks(), 0);
  stream.schedule("a", "Read");
  await service.disposeAllAndWait();
  assert.equal(toolMemoryTasks(), undefined);
});

test("工具收口后，两种快照按首次出现顺序保留最新状态", async (t) => {
  const { service, watch } = createAdapter(t);
  const stream = watch();
  stream.schedule("a", "Read");
  stream.schedule("b", "Write");
  stream.finish("b");
  stream.finish("a");
  assert.equal(toolMemoryTasks(), 0);
  for (const clientMode of ["desktop-continuous", "web-remote-replayable"] as const) {
    const snapshot = await service.getTaskSnapshot({
      ...target,
      clientMode,
      resumeModelPolicy: "ui-resolved-only",
    });
    assert.deepEqual(
      snapshot?.messages[0]?.tools?.map((tool) => [tool.toolName, tool.status]),
      [
        ["Read", "completed"],
        ["Write", "completed"],
      ],
    );
  }
});

function assistantSnapshot() {
  const { taskId: sessionId, workspacePath } = target;
  return zcodeSessionStateSnapshotSchema.parse({
    protocol: { name: ZCODE_PROTOCOL_NAME, version: ZCODE_PROTOCOL_VERSION },
    session: {
      sessionId,
      workspace: { workspacePath, workspaceKey: workspacePath },
      sessionKind: "interactive",
      title: "Tools",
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
      sessionId,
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
    messages: [
      {
        info: {
          sessionId,
          messageId: "answer",
          parentMessageId: "prompt",
          role: "assistant",
          time: { created: 1 },
          agent: "main",
          path: { cwd: workspacePath, root: workspacePath },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
      },
    ],
  });
}
