import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  BOT_TASK_STREAM_BROADCAST_CHANNEL,
  DEFAULT_BOT_COMMANDS,
  type BotContextState,
  type BotOutboundMessage,
  type BotsConfigFile,
  type TaskStreamMirrorableEvent,
  type ZCodeStreamEvent,
} from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { getBotStateKey } from "../src/bots/groupSessions.js";
import type {
  BotProviderAdapter,
  BotStreamingReplyCardState,
} from "../src/bots/providers/types.js";

const taskId = "shared-task";
const botId = "bot";
const chatId = "oc_chat";
const workspacePath = "/workspace";
const actor = { botId, provider: "feishu", chatType: "private", providerUserId: "owner" } as const;

// 同一任务同时有私聊、群和话题常驻订阅。只替换渠道适配器，不启动轮询、不发外部请求。
async function bind(t: TestContext, respondPermission?: () => Promise<boolean>) {
  const config: BotsConfigFile = {
    version: 3,
    bots: [
      {
        id: botId,
        name: botId,
        enabled: true,
        provider: "feishu",
        providerUserId: actor.providerUserId,
        allowedWorkspaces: ["*"],
        allowedCommands: DEFAULT_BOT_COMMANDS,
        currentOptions: {},
        replyMode: "streaming_card",
      },
    ],
  };
  const state: { bots: Record<string, BotContextState> } = { bots: {} };
  for (const threadId of [null, undefined, "topic"]) {
    const context: BotContextState = {
      botId,
      workspacePath,
      mode: "task",
      activeTaskId: taskId,
      updatedAt: 1,
      ...(threadId === null
        ? { privateBindingId: "binding" }
        : {
            group: {
              chatId,
              threadId,
              name: "chat",
              ownerId: actor.providerUserId,
              enabled: false,
              currentOptions: {},
              taskIds: [taskId],
            },
          }),
    };
    state.bots[getBotStateKey(context)] = context;
  }
  const messages: BotOutboundMessage[] = [];
  const cards: BotStreamingReplyCardState[] = [];
  const broadcasts: ZCodeStreamEvent[] = [];
  let failPrivate = false;
  const provider: BotProviderAdapter = {
    test: async () => ({ ok: true, message: "" }),
    parseCallback: () => [],
    async send(_bot, message) {
      messages.push(message);
    },
    async createStreamingReplyCard(_bot, card) {
      cards.push(card);
      if (failPrivate) throw new Error("offline");
      return { providerMessageId: "card" };
    },
    async updateStreamingReplyCard(_bot, _handle, card) {
      cards.push(card);
    },
  };
  let receive!: (event: ZCodeStreamEvent) => Promise<void>;
  const meta = {
    taskId,
    workspacePath,
    title: "Chat",
    status: "running",
    cronAutomationId: "cron",
  };
  const service = createBotsService({
    runStartupBackgroundTasks: false,
    providers: { feishu: provider },
    credentialService: { load: async () => null, save: async () => {}, delete: async () => {} },
    repo: {
      readConfig: async () => config,
      writeConfig: async () => config,
      readState: async () => structuredClone(state),
      writeState: async (next: typeof state) => {
        state.bots = next.bots;
      },
    } as never,
    settingService: {
      get: async () => ({ lastWorkspaceSession: [{ kind: "local", workspacePath }] }),
    } as never,
    modelSelectionService: { getView: async () => ({}) } as never,
    broadcastService: {
      send: async ({
        channel,
        payload,
      }: {
        channel: string;
        payload: { event: ZCodeStreamEvent };
      }) => {
        if (channel === BOT_TASK_STREAM_BROADCAST_CHANNEL) broadcasts.push(payload.event);
      },
    } as never,
    zcodeTaskService: {
      respondPermission,
      onDynamicTaskEvent: () => (listener: typeof receive) => {
        receive = listener;
        return { dispose() {} };
      },
      getTaskConfigOptions: async () => [],
      listTasks: async () => [meta],
      getTaskSnapshot: async () => ({
        meta,
        messages: [{ role: "assistant", content: "local-only progress", turnIndex: 9 }],
        fileChanges: [
          {
            turnIndex: 2,
            snapshots: [
              { path: "visible.ts", beforeContent: "", afterContent: "a", writeCount: 1 },
            ],
          },
          {
            turnIndex: 9,
            snapshots: [
              { path: "local-only.ts", beforeContent: "", afterContent: "b", writeCount: 1 },
            ],
          },
        ],
      }),
    } as never,
  });
  t.after(() => service.disposeAllAndWait());
  await service.saveConfig(config);
  await service.setGroupEnabled!({ botId, chatId, enabled: true });
  const emit = async (event: ZCodeStreamEvent) => {
    if (event.type === "task_run_started") meta.status = "running";
    if (event.type === "task_complete") meta.status = "completed";
    if (event.type === "task_error") meta.status = "error";
    await receive(event);
  };
  return {
    messages,
    cards,
    broadcasts,
    service,
    emit,
    state,
    fail: () => {
      failPrivate = true;
    },
  };
}

const start = (id: string, automationId?: string): TaskStreamMirrorableEvent => ({
  type: "task_run_started",
  taskId,
  traceId: id,
  inputId: id,
  startedAt: 1,
  automationId,
  turnIndex: 2,
});
const chunk = (id: string, content: string): TaskStreamMirrorableEvent => ({
  type: "agent_message_chunk",
  taskId,
  traceId: id,
  content,
});
const end = (id: string): TaskStreamMirrorableEvent => ({
  type: "task_complete",
  taskId,
  traceId: id,
  inputId: id,
  stopReason: "success",
});

test("重连和镜像批中的定时、立即运行不进私聊、群、话题；交错的正常回答和文件仍按原轮投递", async (t) => {
  const { emit, messages, broadcasts, cards, service, state } = await bind(t);
  await emit(chunk("before-reconnect", "local-only"));
  await emit(end("before-reconnect"));
  await emit(start("schedule", "cron"));
  await emit(chunk("schedule", "local-only"));
  await emit({
    type: "tool_call",
    taskId,
    traceId: "schedule",
    toolId: "write",
    kind: "Write",
    input: {},
    raw: {},
    title: "local-only",
  });
  await emit({
    type: "permission_request",
    taskId,
    traceId: "schedule",
    requestId: "permission",
    description: "local-only",
    kind: "Write",
    raw: {},
    options: [],
  });
  await emit({
    type: "elicitation_request",
    taskId,
    traceId: "schedule",
    requestId: "ask",
    message: "local-only",
    options: [],
  });
  const status = await service.handleInboundMessage({ botId, actor, text: "/status" });
  assert.match(status[0]!.text, /Chat/);
  assert.doesNotMatch(status[0]!.text, /local-only/);
  await emit(end("schedule"));
  await emit(end("schedule"));
  // 旧端重放可能只剩原始命令号，不可据此重新认定为普通输入。
  await emit(start("schedule"));
  await emit(chunk("schedule", "local-only"));
  assert.deepEqual([messages, cards, broadcasts], [[], [], []]);
  for (const context of Object.values(state.bots)) {
    assert.equal(context.pendingElicitation, undefined);
    assert.equal(context.pendingPermissionOptions, undefined);
    assert.deepEqual(context.group?.deliveries ?? {}, {});
  }
  const events = [
    start("chat"),
    chunk("chat", "hello "),
    start("manual", "cron"),
    chunk("manual", "local-only"),
    chunk("chat", "world"),
    end("manual"),
    chunk("schedule", "local-only"),
  ];
  await emit({
    type: "task_stream_mirror_batch",
    taskId,
    workspacePath,
    workspaceKey: workspacePath,
    traceId: "batch",
    runId: "batch",
    batchSeq: 1,
    fromSeq: 1,
    toSeq: events.length,
    terminal: false,
    ops: events.map((event, index) => ({ kind: "stream_event", event, seq: index + 1 })),
  });
  await emit(end("chat"));
  await emit(end("chat"));
  assert.deepEqual(
    messages
      .filter((message) => message.text.includes("hello world"))
      .map((message) => message.threadId ?? "group")
      .sort(),
    ["group", "topic"],
  );
  assert.match(JSON.stringify(cards.at(-1)), /hello world/);
  assert.match(JSON.stringify(messages), /visible\.ts/);
  assert.doesNotMatch(
    JSON.stringify({ messages, cards, broadcasts, state }),
    /local-only|schedule|manual/,
  );
});

test("群主从真实菜单审批，群和话题独立；流终态和新请求先于回执时不能恢复旧菜单", async (t) => {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<boolean>();
  let submissions = 0;
  const { emit, state, service, messages } = await bind(t, async () => {
    submissions++;
    started.resolve();
    return result.promise;
  });
  const request = (requestId: string) =>
    emit({
      type: "permission_request",
      taskId,
      traceId: "chat",
      requestId,
      description: "Write",
      kind: "Write",
      raw: {},
      options: [
        { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny" } },
        { optionId: "allow", kind: "allow", name: "Allow", response: { decision: "allow" } },
      ],
    });
  await emit(start("chat"));
  await request("first");
  const contexts = Object.values(state.bots);
  assert.equal(state.bots[botId]?.pendingPermissionOptions, undefined);
  const groupKey = getBotStateKey(contexts.find((item) => item.group && !item.group.threadId)!);
  const topicKey = getBotStateKey(contexts.find((item) => item.group?.threadId === "topic")!);
  const menu = messages.find((message) => message.threadId === "topic" && message.selection);
  assert.ok(menu?.selection);
  const topic = { ...actor, chatId, threadId: "topic", chatType: "group" as const };
  const submit = (
    providerUserId: string,
    authorizationId: string,
    text = menu.selection!.options[0]!.id,
  ) =>
    service.handleInboundMessage({
      botId,
      actor: { ...topic, providerUserId },
      groupCardAction: true,
      groupCard: { chatId, threadId: "topic", taskId, authorizationId },
      text,
    });
  const access = state.bots[topicKey]!.group!.authorizationId!;
  await submit("outsider", access);
  await submit(actor.providerUserId, "revoked");
  assert.equal(submissions, 0);
  const pending = submit(actor.providerUserId, access);
  await started.promise;
  assert.equal(state.bots[groupKey]?.pendingPermissionOptions?.[0]?.handledAt, undefined);
  await request("second");
  await emit({
    type: "permission_response",
    taskId,
    traceId: "chat",
    requestId: "first",
    optionId: "deny",
    response: { decision: "deny" },
  });
  result.resolve(true);
  assert.equal((await pending)[0]?.callbackToastOnly, true);
  assert.equal(submissions, 1);
  for (const key of [groupKey, topicKey]) {
    const current = state.bots[key]?.pendingPermissionOptions;
    assert.equal(current?.[0]?.requestId, "second");
    assert.equal(current?.[0]?.handledAt, undefined);
  }
  const denied = await submit(actor.providerUserId, access, "/deny second");
  assert.match(denied[0]!.text, /已拒绝权限请求/);
  assert.ok(state.bots[topicKey]?.pendingPermissionOptions?.[0]?.handledAt);
  assert.equal(state.bots[groupKey]?.pendingPermissionOptions?.[0]?.handledAt, undefined);
  await emit({
    type: "permission_response",
    taskId,
    traceId: "chat",
    requestId: "second",
    optionId: "deny",
    response: { decision: "deny" },
  });
  assert.equal(state.bots[topicKey]?.pendingPermissionOptions, undefined);
  assert.equal(state.bots[groupKey]?.pendingPermissionOptions, undefined);
  await request("third");
  await emit(end("chat"));
  assert.equal(state.bots[topicKey]?.pendingPermissionOptions, undefined);
  assert.equal(state.bots[groupKey]?.pendingPermissionOptions, undefined);
});

test("普通轮投递失败时，交错的自动化失败不能生成或覆盖私聊重发内容", async (t) => {
  const { emit, messages, service, fail } = await bind(t);
  fail();
  await emit(start("chat"));
  await emit(chunk("chat", "normal reply"));
  await emit(start("manual", "cron"));
  await emit({ type: "task_error", taskId, traceId: "manual", error: "local-only failure" });
  assert.equal(messages.length, 0);
  assert.equal((await service.getStatus()).botRuntime[0]?.deliveryRetryId, undefined);
  await emit(end("chat"));
  const id = (await service.getStatus()).botRuntime.find(
    (entry) => entry.botId === botId,
  )?.deliveryRetryId;
  assert.ok(id);
  await emit({ type: "task_error", taskId, traceId: "manual", error: "local-only failure" });
  assert.doesNotMatch(JSON.stringify(messages), /local-only/);
  assert.equal(
    (await service.getStatus()).botRuntime.find((entry) => entry.botId === botId)?.deliveryRetryId,
    id,
  );
  await service.retryPrivateDelivery!({ botId, deliveryId: id });
  assert.equal(messages.at(-1)?.providerUserId, actor.providerUserId);
  assert.match(messages.at(-1)!.text, /normal reply/);
  assert.doesNotMatch(messages.at(-1)!.text, /local-only/);
});
