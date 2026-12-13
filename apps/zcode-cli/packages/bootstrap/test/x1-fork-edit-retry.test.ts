import assert from "node:assert/strict";
import test from "node:test";
// 经 handlers 注册表入口导入（同 queueHeldResetWiring.test.ts 的 TDZ 规避理由）。
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import type { CommandEnvelope, CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import type { ModelSelection, TraceContext, TurnInputIntentMetadata } from "@zcode/contracts";
import type { SendInputOptions, SendInputResult, ZCodeApp } from "../src/app/types.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

const { editUserQuery, retryTurn } = NATIVE_HANDLERS;

const HIGHSPEED_PROVIDER = "account:zai-highspeed-card";
const SESSION_MODEL: ModelSelection = { providerId: "glm", modelId: "glm-5" };

interface SentInput {
  text: string;
  intent?: TurnInputIntentMetadata;
  modelExecution?: unknown;
  requireQueue?: boolean;
  requireIdle?: boolean;
}

function makeEnvelope(payload: Partial<CommandPayloadMap["editUserQuery"]>): CommandEnvelope {
  return {
    commandId: "cmd-edit-1",
    sessionId: "s1",
    type: "editUserQuery",
    payload: { target: { rowId: 5, entityId: "e1" }, newText: "edited text", ...payload },
    clientId: "cli",
  } as unknown as CommandEnvelope;
}

function retryEnvelope(): CommandEnvelope {
  return {
    ...makeEnvelope({}),
    type: "retryTurn",
    payload: { target: { rowId: 6, entityId: "assistant" } },
  };
}

function makeCard(options: { taskId?: string; expiresAt?: number } = {}) {
  const now = Date.now();
  return {
    schemaVersion: 1 as const,
    cardId: "card-1",
    taskId: options.taskId ?? "s1",
    provider: HIGHSPEED_PROVIDER,
    model: "highspeed-x",
    issuedAt: now - 1000,
    expiresAt: options.expiresAt ?? now + 60_000,
  };
}

function createHarness(options: {
  editTargetModelSelection?: ModelSelection;
  admissions: SendInputResult[];
  activeRuntimeTurn?: boolean;
  kind?: "sendText" | "sendGoalCommand";
}) {
  const events: string[] = [];
  const sent: SentInput[] = [];
  const warns: string[] = [];
  const infos: string[] = [];
  const queuedExecutions = new Map<string, unknown>();
  let activeTurnReleased = options.activeRuntimeTurn !== true;

  const editTarget = {
    entityId: "e1",
    productTurnId: "t1",
    transcriptMessageId: "m1",
    coveredByStableCompact: false,
    intent: {
      kind: options.kind ?? "sendText",
      sourceCommandId: "original",
      text: "original text",
      modelSelection: options.editTargetModelSelection,
    },
  };

  const source = {
    ok: true,
    row: { rowId: 5, turnId: "t1" },
    editTarget,
    messageId: "assistant-message",
    messageIds: ["m1"],
  };
  const app = {
    sessionId: "s1",
    listModels: () => {
      events.push("catalog");
      return [{ ref: SESSION_MODEL }];
    },
    setTarget: async ({ objective }: { objective: string }) => events.push(`goal:${objective}`),
    continueActiveTarget: async () => events.push("continue"),
    sendInput: async (input: { text: string }, opts: SendInputOptions) => {
      events.push(opts.requireQueue ? "queue" : "send");
      sent.push({
        text: input.text,
        intent: opts.intent,
        modelExecution: opts.modelExecution,
        requireQueue: opts.requireQueue,
        requireIdle: opts.requireIdle,
      });
      return options.admissions[sent.length - 1];
    },
    readTarget: async () => undefined,
    getModel: () => "glm/glm-5",
    runtime: {
      // X1 bug 场景：turn 由 Core runtime 持有（无 Bootstrap activeAbortController）。
      getActiveTurnInfo: () => (activeTurnReleased ? undefined : { turnId: "t-running" }),
      getActiveForegroundExecutionId: () =>
        activeTurnReleased ? undefined : "exec-running",
      stopActiveForegroundExecution: () => {
        events.push("stop");
        activeTurnReleased = true;
        return { kind: "stopped" as const };
      },
      previewWorkspaceFileRewind: async () => {
        events.push("preview");
        return { canApply: true, safeFiles: [{}], ignoredFiles: [], unsafeFiles: [] };
      },
      rewindConversationToMessage: async ({ targetMessageId }: { targetMessageId: string }) => {
        events.push(`rewind:${targetMessageId}`);
        return { strategy: "active_chain" };
      },
      getSessionModelSelection: () => SESSION_MODEL,
    },
  } as unknown as ZCodeApp;

  const record = {
    app,
    traceContext: { traceId: "tr1", sessionId: "s1" } as TraceContext,
    persistence: "immediate" as const,
    activeAbortController: undefined,
    workspace: { workspacePath: "." },
  } as unknown as V4SessionRecordView;

  const host = {
    getRecord: (sessionId: string) => (sessionId === "s1" ? record : undefined),
    resolveRowActionTarget: () => source,
    ensureModelReady: async () => {
      events.push("ready");
    },
    afterLegacyStateMutation: async () => {},
    logger: {
      warn: (message: string) => warns.push(message),
      info: (message: string) => infos.push(message),
    },
    retainQueuedTurnExecution: (_sessionId: string, commandId: string, execution: unknown) => {
      queuedExecutions.set(commandId, execution);
    },
    readQueuedTurnExecution: (_sessionId: string, commandId: string) =>
      queuedExecutions.get(commandId),
    deleteQueuedTurnExecution: (_sessionId: string, commandId: string) => {
      queuedExecutions.delete(commandId);
    },
    clearQueuedTurnExecutions: () => {
      queuedExecutions.clear();
    },
  } as unknown as V4CommandCoreHost;

  return { host, record, sent, warns, infos, events, source, queuedExecutions };
}

const STARTED = {
  kind: "started_turn" as const,
  turnId: "t-new" as never,
  completion: Promise.resolve(),
};
const REJECTED_STEER = {
  kind: "rejected" as const,
  activeTurnId: "t-running" as never,
  reason: "turn_not_steerable" as never,
};
const QUEUED = {
  kind: "queued" as const,
  pendingInputId: "pending-1",
  queueLength: 1,
  turnId: "t-queued" as never,
};

test("X1-1 跨会话卡不应用：taskId ≠ sessionId 时退回会话常驻 Selection", async () => {
  const harness = createHarness({
    editTargetModelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
    admissions: [STARTED],
  });
  const result = await editUserQuery(
    harness.host,
    makeEnvelope({
      highspeedMeta: makeCard({ taskId: "another-session" }),
      modelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
      modelExecution: { selectionScope: "execution" },
    }),
  );
  assert.equal(result?.disposition, "rewind");
  const sent = harness.sent[0];
  assert.equal(sent?.text, "edited text");
  assert.equal(sent?.intent?.highspeed, undefined, "跨会话卡不得进入 intent");
  assert.equal(
    sent?.intent?.modelSelection?.providerId,
    SESSION_MODEL.providerId,
    "旧加速 Selection 必须回落会话常驻模型",
  );
  assert.equal(sent?.modelExecution, undefined, "回落时不得残留执行材料");
});

test("X1-2 过期卡退回会话常驻 Selection（只删卡标记而留 provider 是 bug）", async () => {
  const harness = createHarness({
    editTargetModelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
    admissions: [STARTED],
  });
  await editUserQuery(
    harness.host,
    makeEnvelope({
      highspeedMeta: makeCard({ expiresAt: Date.now() - 60_000 }),
      modelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
      modelExecution: { selectionScope: "execution" },
    }),
  );
  const sent = harness.sent[0];
  assert.equal(sent?.intent?.highspeed, undefined, "过期卡不得进入 intent");
  assert.equal(sent?.intent?.modelSelection?.providerId, SESSION_MODEL.providerId);
  assert.equal(sent?.modelExecution, undefined);
});

test("X1-3 同会话有效卡且真指向加速 Provider：写卡快照、换 Selection、带执行材料", async () => {
  const harness = createHarness({ admissions: [STARTED] });
  const card = makeCard();
  await editUserQuery(
    harness.host,
    makeEnvelope({
      highspeedMeta: card,
      modelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
      modelExecution: { selectionScope: "execution" },
    }),
  );
  const sent = harness.sent[0];
  assert.equal(sent?.intent?.highspeed?.cardId, "card-1", "卡快照进 intent");
  assert.equal(
    sent?.intent?.modelSelection?.providerId,
    HIGHSPEED_PROVIDER,
    "canonical intent 换成本次卡的 Selection",
  );
  assert.notEqual(sent?.modelExecution, undefined, "执行材料随重发提交");
});

test("X1-4 admission 竞态：rewind 已提交后 Core 拒 steer → 原子入队，消息不丢", async () => {
  const harness = createHarness({
    admissions: [REJECTED_STEER, QUEUED],
    activeRuntimeTurn: true,
  });
  const result = await editUserQuery(
    harness.host,
    makeEnvelope({ highspeedMeta: makeCard(), modelExecution: { selectionScope: "execution" } }),
  );
  // 第一条被 turn_not_steerable 拒（Core 仍在收口旧 turn）；修复前这里就抛出、
  // 旧消息已截断而新文本随异常丢失。
  assert.equal(result?.disposition, "rewind");
  assert.equal(harness.sent.length, 2, "必须重试一次");
  assert.deepEqual(harness.events, ["ready", "catalog", "stop", "rewind:m1", "send", "queue"]);
  assert.deepEqual(
    harness.sent.map((sent) => Boolean(sent.requireQueue)),
    [false, true],
    "重试必须以 requireQueue 原子入队",
  );
  assert.equal(
    harness.sent[1]?.text,
    "edited text",
    "重试提交的是编辑后的新文本，不是旧文本",
  );
  assert.ok(
    harness.warns.some((message) => message.includes("recovered by queue")),
    "竞态恢复必须有 warn 审计日志",
  );
});

test("X1-5 纯引用编辑放行：正文空但带 conversationQuotes 不被 empty 拒绝", async () => {
  const harness = createHarness({ admissions: [STARTED] });
  await editUserQuery(
    harness.host,
    makeEnvelope({ newText: "", conversationQuotes: [{ text: "引用上文" }] }),
  );
  assert.equal(harness.sent[0]?.text, "");
  assert.deepEqual(harness.sent[0]?.intent?.conversationQuotes, [{ text: "引用上文" }]);
});

for (const action of ["editUserQuery", "retryTurn"] as const) {
  const run = (host: V4CommandCoreHost, payload: Partial<CommandPayloadMap["editUserQuery"]> = {}) =>
    action === "editUserQuery"
      ? editUserQuery(host, makeEnvelope(payload))
      : retryTurn(host, retryEnvelope());

  test(`${action} 模型已下架：不抢占、不撤销文件、不切分支、不发送`, async () => {
    const h = createHarness({
      admissions: [STARTED],
      activeRuntimeTurn: action === "editUserQuery",
      editTargetModelSelection: { ...SESSION_MODEL, modelId: "removed" },
    });
    await assert.rejects(run(h.host, { workspaceMode: "rewind" }), {
      reasonCode: "modelUnavailable",
    });
    assert.deepEqual(h.events, ["ready", "catalog"]);
  });

  test(`${action} 预检一次，按正确锚点切分支后仅投递一次并保留原始来源`, async () => {
    const h = createHarness({ admissions: [STARTED], editTargetModelSelection: SESSION_MODEL });
    await run(h.host);
    const edit = action === "editUserQuery";
    const rewind = edit ? "rewind:m1" : "rewind:assistant-message";
    assert.deepEqual(h.events, ["ready", "catalog", rewind, "send"]);
    assert.equal(h.sent[0]?.text, edit ? "edited text" : "original text");
    assert.equal(h.sent[0]?.intent?.provenance?.sourceCommandId, "original");
    assert.equal(h.sent[0]?.intent?.sourceCommandId, "cmd-edit-1");
  });

  test(`${action} 预检期间源变更：不能用迟到结果抢占或截断新分支`, async () => {
    const h = createHarness({ admissions: [STARTED], activeRuntimeTurn: action === "editUserQuery" });
    h.host.ensureModelReady = async () => {
      if (action === "editUserQuery") h.source.editTarget.intent.sourceCommandId = "new-source";
      else h.source.messageId = "new-reply";
    };
    await assert.rejects(run(h.host), {
      reasonCode:
        action === "editUserQuery" ? "guard.latestQueryEditOnly" : "guard.latestAssistantRetryOnly",
    });
    assert.deepEqual(h.events, ["catalog"]);
  });
}

test("预检取消原样上抛，不能停止在跑的 turn 或触发撤销", async () => {
  const h = createHarness({ admissions: [STARTED], activeRuntimeTurn: true });
  h.host.ensureModelReady = async () => {
    throw new DOMException("cancelled", "AbortError");
  };
  await assert.rejects(editUserQuery(h.host, makeEnvelope({ workspaceMode: "rewind" })), {
    name: "AbortError",
  });
  assert.deepEqual(h.events, []);
});

test("组合撤销：写入时会话被替换，提交回调拒绝并交由文件事务补偿", async () => {
  const h = createHarness({ admissions: [STARTED] });
  h.record.app.runtime.applyWorkspaceFileRewind = async (options) => {
    h.host.getRecord = () => ({ ...h.record });
    await options!.commitAfterApply!();
    assert.fail("已失去会话的提交回调必须拒绝");
  };
  await assert.rejects(editUserQuery(h.host, makeEnvelope({ workspaceMode: "rewind" })), {
    reasonCode: "guard.latestQueryEditOnly",
  });
  assert.deepEqual(h.events, ["ready", "catalog", "preview"]);
});

test("模型通过预检后目标命令仍按目标续跑，不重复检查或发普通文本", async () => {
  const h = createHarness({ kind: "sendGoalCommand", admissions: [] });
  await retryTurn(h.host, retryEnvelope());
  assert.deepEqual(h.events, [
    "ready",
    "catalog",
    "rewind:assistant-message",
    "goal:original text",
    "continue",
  ]);
});

test("非抢占竞态的拒绝不得重投队列", async () => {
  const h = createHarness({ admissions: [{ ...REJECTED_STEER, reason: "input_too_large" }] });
  await assert.rejects(editUserQuery(h.host, makeEnvelope({})), { reasonCode: "activePrompt" });
  assert.deepEqual(h.events, ["ready", "catalog", "rewind:m1", "send"]);
});

test("带加速执行材料的编辑遇到抢占竞态：仅暂存凭据，提升前不重复检查", async () => {
  const h = createHarness({ admissions: [REJECTED_STEER, QUEUED] });
  const execution = { selectionScope: "execution" as const };
  await editUserQuery(
    h.host,
    makeEnvelope({
      highspeedMeta: makeCard(),
      modelExecution: execution,
      modelSelection: { providerId: HIGHSPEED_PROVIDER, modelId: "highspeed-x" },
    }),
  );
  assert.deepEqual(h.events, ["rewind:m1", "send", "queue"]);
  assert.deepEqual(h.queuedExecutions.get("cmd-edit-1"), execution);
  assert.equal(h.sent[1]?.modelExecution, undefined);
  assert.equal(h.sent[1]?.intent?.modelSelection?.providerId, HIGHSPEED_PROVIDER);
});
