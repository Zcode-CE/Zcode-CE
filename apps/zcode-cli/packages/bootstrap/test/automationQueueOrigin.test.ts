import assert from "node:assert/strict";
import test from "node:test";
import {
  createSessionEvent,
  SessionEventType,
  type SessionId,
  type TurnId,
} from "@zcode/contracts";
import { queueItemSchema } from "@zcode/shared/zcode-protocol-v4";
import type { SendInputOptions } from "../src/app/types.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import type { V4CommandCoreHost } from "../src/zcode-protocol-v4/commands/types.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

test("guide 模式下自动化按独立输入排队；提升沿用原命令归属，不沿用聊天地址", async () => {
  const sessionId = "session" as SessionId;
  const turnId = "chat-turn" as TurnId;
  const projection = new ProductProjection(sessionId, "epoch");
  const sent: SendInputOptions[] = [];
  const record = {
    activeAutomationId: undefined as string | undefined,
    app: {
      sessionId,
      runtime: {
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease() {},
      },
      async sendInput({ text }: { text: string }, options: SendInputOptions) {
        sent.push(options);
        if (options.requireIdle) return { kind: "started_turn", completion: Promise.resolve() };
        projection.applyEvent(
          createSessionEvent(
            SessionEventType.TurnSteerQueued,
            sessionId,
            {
              input: text,
              inputPreview: text,
              inputSize: text.length,
              inputId: options.inputId,
              intent: options.intent,
              delivery: options.queueDelivery ?? "queue",
              queueLength: 1,
              pendingInputId: options.intent!.queueItemId,
              targetTurnId: turnId,
            },
            { turnId },
          ),
        );
        return { kind: "queued" };
      },
      reserveQueueItem: async () => true,
      markQueueItemPromoting: async () => true,
      removeQueueItem: async () => true,
    },
  };
  const host = {
    getRecord: () => record,
    getInputRoutingMode: () => "guide",
    getQueueItem: () => queueItemSchema.parse(projection.getSnapshot().queue.items[0]),
  } as unknown as V4CommandCoreHost;
  const envelope = { sessionId, clientId: "client", issuedAt: 1 };
  const commandId = "opaque-input-id";
  await NATIVE_HANDLERS.sendText(host, {
    ...envelope,
    commandId,
    type: "sendText",
    payload: {
      text: "private",
      automationId: "cron",
      botDeliveryTarget: {
        provider: "feishu",
        chatType: "private",
        botId: "bot",
        providerUserId: "recipient",
      },
    },
  });
  const item = projection.getSnapshot().queue.items[0]!;
  assert.equal(item.delivery.admitted, "queue");
  assert.doesNotMatch(JSON.stringify(item), /recipient/);
  await NATIVE_HANDLERS.sendQueuedNow(host, {
    ...envelope,
    commandId: "promote",
    type: "sendQueuedNow",
    payload: { queueItemId: item.queueItemId },
  });
  assert.equal(sent[1]?.inputId, commandId);
  assert.equal(sent[1]?.automationId, "cron");
  record.activeAutomationId = "cron";
  await NATIVE_HANDLERS.sendText(host, {
    ...envelope,
    commandId: "chat",
    type: "sendText",
    payload: { text: "hello" },
  });
  const queuedChat = projection
    .getSnapshot()
    .queue.items.find((row) => row.sourceCommandId === "chat");
  assert.equal(queuedChat?.delivery.admitted, "queue");
  assert.equal(queuedChat.automationId, undefined);
  record.activeAutomationId = undefined;
  await NATIVE_HANDLERS.sendText(host, {
    ...envelope,
    commandId: "guide",
    type: "sendText",
    payload: { text: "continue" },
  });
  const guide = projection.getSnapshot().queue.items.find((row) => row.sourceCommandId === "guide");
  assert.equal(guide?.delivery.admitted, "guide");
});
