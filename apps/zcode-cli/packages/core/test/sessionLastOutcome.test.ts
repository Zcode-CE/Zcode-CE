import assert from "node:assert/strict";
import test from "node:test";
import {
  createInMemorySessionEventStore,
  createMessageId,
  createRootTraceContext,
  createSessionEvent,
  createSessionId,
  SessionEventType,
  type UpdateSessionInput,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { emitControlOnlyUserTurn } from "../src/runtime/methods/control-only-turn.js";
import { appendEvent, createEvent } from "../src/runtime/methods/events.js";

const sessionId = createSessionId("terminal-outcome");
const trace = createRootTraceContext({ sessionId });

function runtimeFor(updateSession: (input: UpdateSessionInput) => Promise<void>) {
  const published: string[] = [];
  const runtime = {
    sessionPersisted: true,
    eventStore: createInMemorySessionEventStore(),
    sessionStore: { updateSession },
    notifyEventSinks: async () => published.push("published"),
  } as unknown as AgentRuntimeInternal;
  return { runtime, published };
}

test("只有真实轮次结果按事件时间落库，发布者必须等写入完成", async () => {
  const writes: UpdateSessionInput[] = [];
  const { runtime, published } = runtimeFor(async (input) => {
    await Promise.resolve();
    assert.equal(published.length, writes.length);
    writes.push(input);
  });
  for (const [type, payload, lastOutcome] of [
    [SessionEventType.TurnComplete, { resultType: "success" }, "completed"],
    [SessionEventType.TurnComplete, { resultType: "cancelled" }, "interrupted"],
    [SessionEventType.TurnComplete, { resultType: "error_max_turns" }, "error"],
    [SessionEventType.TurnError, { turnPhase: "execution" }, "error"],
  ] as const) {
    const event = {
      ...createSessionEvent(type, sessionId, payload),
      timestamp: new Date(500 + writes.length),
    };
    await appendEvent.call(runtime, event, trace);
    assert.deepEqual(writes.at(-1), {
      id: sessionId,
      timeUpdated: event.timestamp.getTime(),
      lastOutcome,
    });
    assert.equal(published.length, writes.length);
  }
});

test("启动、未知完成载荷和未持久化草稿不能补造成功；写失败不发布终态", async () => {
  const { runtime, published } = runtimeFor(async () => {
    throw new Error("write failed");
  });
  await appendEvent.call(
    runtime,
    createSessionEvent(SessionEventType.TurnStarted, sessionId, {}),
    trace,
  );
  await appendEvent.call(
    runtime,
    createSessionEvent(SessionEventType.TurnComplete, sessionId, {}),
    trace,
  );
  runtime.sessionPersisted = false;
  const failed = createSessionEvent(SessionEventType.TurnError, sessionId, {});
  await appendEvent.call(runtime, failed, trace);
  runtime.sessionPersisted = true;
  await assert.rejects(appendEvent.call(runtime, failed, trace), /write failed/);
  assert.equal(published.length, 3);
});

test("失败后设置目标只写控制轮时间线，不把上次 Agent 执行结果改为成功", async () => {
  const outcomes: UpdateSessionInput["lastOutcome"][] = [];
  const { runtime, published } = runtimeFor(async (input) => {
    outcomes.push(input.lastOutcome);
  });
  Object.assign(runtime, {
    sessionId,
    turnNumber: 1,
    appendEvent,
    createEvent,
    ensureContextInitialized: async () => {},
    ensureSessionPersisted: async () => {},
    messageHistory: { addUser() {}, setCacheMiss() {} },
  });
  await appendEvent.call(
    runtime,
    createSessionEvent(SessionEventType.TurnError, sessionId, {}),
    trace,
  );
  await emitControlOnlyUserTurn.call(runtime, {
    messageId: createMessageId(),
    titleInput: "目标",
    historyText: "目标",
    turnInput: "目标",
    traceContext: trace,
    persistMessage: async () => {},
  });
  assert.equal(published.length, 3);
  assert.deepEqual(outcomes, ["error"]);
});
