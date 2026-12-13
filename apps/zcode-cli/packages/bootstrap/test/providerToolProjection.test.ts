import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { zcodeToolUpdatedEventPayloadSchema } from "@zcode/shared";
import {
  applyConversationDeltas,
  conversationTopicFrameSchema,
  type ConversationSnapshot,
  type ConversationTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { ConversationTopicPublisher } from "../src/zcode-protocol-v4/conversation-topic-publisher.js";

function receive(frame: ConversationTopicFrame | null, base?: ConversationSnapshot) {
  const { payload, fromSeq, toSeq } = conversationTopicFrameSchema.parse(frame);
  if (payload.kind === "snapshot") return payload.snapshot;
  assert.ok(base);
  assert.equal(fromSeq, base.seq);
  return { ...applyConversationDeltas(base, payload.deltas), seq: toSeq };
}

function tools(snapshot: ConversationSnapshot) {
  return snapshot.rows.window.filter((row) => row.kind === "toolCall");
}

test("服务端同名调用逆序完成：连续流、断线补发和快照按调用位置收口，不认领本地计划", () => {
  const publisher = new ConversationTopicPublisher("session", "epoch");
  const desktop = publisher.subscribe({ connectionId: "desktop", deliveryProfile: "continuous" });
  let live = receive(desktop.frame);
  let sequenceNumber = 0;
  let turnId = "turn";
  function emit(type: SessionEventType, payload: unknown, sourceTurn = turnId) {
    sequenceNumber += 1;
    publisher.ingest({
      type,
      payload,
      sequenceNumber,
      timestamp: new Date(1_000 + sequenceNumber),
      id: `event_${sequenceNumber}` as SessionEvent["id"],
      sessionId: "session" as SessionEvent["sessionId"],
      turnId: sourceTurn as SessionEvent["turnId"],
      traceId: "trace" as SessionEvent["traceId"],
    });
    live = receive(publisher.flush(desktop.ack.subscriptionId), live);
  }
  const assistantMessageId = "assistant";
  function stream(kind: string, fields: Record<string, unknown> = {}) {
    emit(SessionEventType.ModelStreaming, {
      assistantMessageId,
      kind,
      done: false,
      delta: "",
      ...fields,
    });
  }
  function text(delta: string) {
    stream("text_start");
    stream("text_delta", { delta });
    stream("text_end");
  }
  const preview = { toolCallId: "a", toolName: "TodoWrite", providerExecuted: true };
  const first = { ...preview, input: { todos: ["a"] } };
  const second = { ...preview, toolCallId: "b", input: { todos: ["b"] } };
  function schedule(call: typeof preview & { input: unknown }) {
    const payload = {
      ...call,
      assistantMessageId,
      schedule: { executionOrder: [], parallelGroups: [] },
    };
    const { kind, ...scheduled } = zcodeToolUpdatedEventPayloadSchema.parse({
      kind: "scheduled",
      ...payload,
    });
    assert.equal(kind, "scheduled");
    emit(SessionEventType.ToolCallScheduled, scheduled);
  }
  function result(toolCallId: string, content: string, success = true) {
    emit(SessionEventType.ToolCallResult, {
      toolCallId,
      duration: 1,
      result: {
        success,
        content,
        ...(!success ? { error: { type: "tool_failed", message: content } } : {}),
      },
    });
  }

  emit(SessionEventType.TurnStarted, { turnNumber: 1, input: "show tools", messageId: "user" });
  text("before");
  stream("tool_input_start", preview);
  stream("tool_input_delta", { toolCallId: "a", delta: '{"todos":' });
  assert.equal(tools(live)[0]?.providerExecuted, true);
  assert.equal(tools(live)[0]?.inputText, '{"todos":');
  const web = publisher.subscribe({ connectionId: "phone", deliveryProfile: "replayable" });
  const base = receive(web.frame);
  assert.equal(tools(base)[0]?.providerExecuted, true);
  publisher.unsubscribe(web.ack.subscriptionId);

  stream("tool_call", first);
  text("between");
  stream("tool_input_start", { toolCallId: "b", toolName: second.toolName });
  stream("tool_call", second);
  assert.equal(tools(live)[1]?.providerExecuted, true, "定稿必须补齐预览中缺失的来源");
  text("after");
  schedule(first);
  schedule(second);
  assert.deepEqual(
    tools(live).map((row) => row.status),
    ["running", "running"],
  );
  assert.equal(live.plan, null);
  result("b", "provider failed", false);
  result("a", '{"todos":["not a local plan"]}');
  result("b", "stale duplicate");
  schedule({
    toolCallId: "c",
    toolName: "ExitPlanMode",
    input: { plan: "not a local plan" },
    providerExecuted: true,
  });
  result("c", "null");
  schedule({ toolCallId: "missing", toolName: "Agent", input: {}, providerExecuted: true });
  emit(SessionEventType.TurnComplete, {
    resultType: "success",
    duration: 20,
    toolCallCount: 0,
    tokenCount: 1,
    response: "after",
  });

  const resume = publisher.subscribe({
    connectionId: "phone",
    deliveryProfile: "replayable",
    base,
  });
  assert.equal(resume.ack.mode, "resume");
  const replay = receive(resume.frame, base);
  const snapshot = receive(publisher.subscribe({ connectionId: "new" }).frame);
  assert.deepEqual(replay.rows, live.rows);
  assert.deepEqual(snapshot.rows, live.rows);
  assert.deepEqual(
    live.rows.window.flatMap((row) =>
      row.kind === "toolCall" ? [row.toolCallId] : row.kind === "assistantText" ? [row.text] : [],
    ),
    ["before", "a", "between", "b", "after", "c", "missing"],
  );
  for (const row of tools(live)) {
    assert.equal(row.assistantResponseId, assistantMessageId);
    assert.equal(row.providerExecuted, true);
  }
  assert.deepEqual(
    tools(live).map((row) => [row.status, row.inputText, row.output?.text]),
    [
      ["success", JSON.stringify(first.input), '{"todos":["not a local plan"]}'],
      ["error", JSON.stringify(second.input), "provider failed"],
      ["success", '{"plan":"not a local plan"}', "null"],
      ["error", "{}", undefined],
    ],
  );
  assert.equal(tools(live)[1]?.error?.message, "provider failed");
  assert.equal(live.plan, null);
  assert.deepEqual(publisher.getPlans().plans, []);
  assert.deepEqual(live.pendingInteractions, []);

  // 提供方只保证一次响应内的调用 ID 唯一，下一轮复用 ID 不能覆盖旧的错误行。
  turnId = "turn-2";
  emit(SessionEventType.TurnStarted, { turnNumber: 2, input: "again", messageId: "user-2" });
  stream("tool_input_start", { ...preview, assistantMessageId: "assistant-2", toolCallId: "b" });
  emit(SessionEventType.ToolCallScheduled, {
    ...second,
    assistantMessageId: "assistant-2",
    schedule: { executionOrder: [], parallelGroups: [] },
  });
  emit(
    SessionEventType.ToolCallResult,
    { toolCallId: "b", duration: 1, result: { success: true, content: "previous turn" } },
    "turn",
  );
  result("b", "new result");
  assert.deepEqual(
    tools(live)
      .filter((row) => row.toolCallId === "b")
      .map((row) => [row.assistantResponseId, row.status, row.output?.text]),
    [
      [assistantMessageId, "error", "provider failed"],
      ["assistant-2", "success", "new result"],
    ],
  );
});
