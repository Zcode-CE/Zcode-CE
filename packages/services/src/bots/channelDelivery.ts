// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 拆出渠道投递、回执核对与重发（Apache-2.0）。
import { createHash } from "node:crypto";
import {
  isFeishuBotProvider,
  type BotConfig,
  type BotContextState,
  type BotGroupDelivery,
  type BotGroupSession,
  type BotOutboundMessage,
  type BotProvider,
  type Locale,
} from "@zcode/shared";
import type { IBroadcastService } from "../broadcast/broadcast.js";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { findBot } from "./botConfigHelpers.js";
import type { IBotsService } from "./bots.js";
import { replyToBotChannel } from "./channelReply.js";
import { createGroupDeliveryThrottle } from "./groupDeliveryThrottle.js";
import { createGroupResultDelivery, type GroupResultDelivery } from "./groupResultDelivery.js";
import { getBotConversationKey } from "./groupSessions.js";
import { splitFeishuText } from "./providers/feishuProvider.js";
import type { BotProviderAdapter, BotTransientInteractionCardHandle } from "./providers/types.js";
import type { BotsRepo } from "./repo.js";

const logger = createServiceLogger("bots");

interface ChannelDeliveryDeps {
  repo: Pick<BotsRepo, "readConfig" | "readState" | "writeState">;
  providers: Record<BotProvider, BotProviderAdapter | null>;
  credentialService: Pick<ICredentialService, "load">;
  broadcastService?: Pick<IBroadcastService, "send">;
  queueCards: { attach(key: string, cardMessageId: string): Promise<void> };
  serializeStateWrite(operation: () => Promise<void>): Promise<void>;
  readMessageLocale(): Promise<Locale | undefined>;
  onDeliveryResult(bot: BotConfig, deliveryError: string | undefined): void;
}

export function weixinContextKey(bot: BotConfig, userId: string): string {
  // 凭证按账号和接收人隔离；不进入普通 Bot 状态或日志。
  return `bot-weixin-context-${createHash("sha256")
    .update(JSON.stringify([bot.id, bot.providerUserId, bot.credentialRef, userId]))
    .digest("hex")}`;
}

export function queueCardKey(
  botId: string,
  group: Pick<BotGroupSession, "chatId" | "authorizationId" | "threadId"> & {
    conversationThreadId?: string | null;
  },
  taskId: string | null,
  inputId: string,
): string {
  const thread =
    group.conversationThreadId !== undefined ? group.conversationThreadId : group.threadId;
  return JSON.stringify([botId, group.chatId, taskId, group.authorizationId, inputId, thread]);
}

export function invalidateUnsentDeliveries(deliveries: BotGroupSession["deliveries"]) {
  return Object.fromEntries(
    Object.entries(deliveries ?? {}).map(([id, result]) => [
      id,
      result.status === "sent" ? result : { ...result, status: "invalidated" as const },
    ]),
  );
}

function groupKey(botId: string, chatId: string, threadId?: string): string {
  return getBotConversationKey({ botId, chatType: "group", chatId, threadId });
}

function currentTaskGroup(
  bot: BotConfig | null,
  context: BotContextState | undefined,
  taskId: string,
): BotGroupSession | undefined {
  if (
    bot?.enabled &&
    context?.group?.enabled &&
    context.group.ownerId === bot.providerUserId &&
    context.activeTaskId === taskId
  )
    return context.group;
}

function isCurrentDelivery(context: BotContextState, result: BotGroupDelivery): boolean {
  return Boolean(
    context.group?.enabled &&
    context.activeTaskId === result.taskId &&
    context.group.deliveries?.[result.id]?.status !== "invalidated" &&
    (!result.authorizationId || result.authorizationId === context.group.authorizationId),
  );
}

function rejected(message: string) {
  return Object.assign(new Error(message), { deliveryRejected: true });
}

/** 每个服务共用一个群限流器；回执和在途投递按会话隔离，所有写入仍排入服务的串行写链。 */
export function createChannelDelivery(deps: ChannelDeliveryDeps) {
  const { repo, providers } = deps;
  const waitForSlot = createGroupDeliveryThrottle();
  const senders = new Map<string, GroupResultDelivery>();

  async function notify(botId: string, chatId: string) {
    await deps.broadcastService
      ?.send({ channel: "bots:group-state", payload: { botId, chatId } })
      .catch(() => undefined);
  }

  function senderFor(bot: BotConfig, chatId: string, threadId?: string) {
    const key = groupKey(bot.id, chatId, threadId);
    const existing = senders.get(key);
    if (existing) return existing;
    const authorized = async (result: BotGroupDelivery): Promise<boolean> => {
      const context = (await repo.readState()).bots[key];
      const current = findBot(await repo.readConfig(), bot.id);
      return Boolean(
        current?.enabled &&
        (!result.appId || result.appId === current.feishuAppId) &&
        context?.group &&
        context.group.ownerId === current.providerUserId &&
        isCurrentDelivery(context, result) &&
        (!result.contentParts ||
          !["cancelled", "discarded", "stopped"].includes(
            context.group.inputs?.[result.sourceCommandId ?? ""]?.progress?.status ?? "",
          )),
      );
    };
    const sender = createGroupResultDelivery({
      onSettled: () => notify(bot.id, chatId),
      read: async (id) => (await repo.readState()).bots[key]?.group?.deliveries?.[id],
      authorized,
      write: async (result) => {
        await deps.serializeStateWrite(async () => {
          const state = await repo.readState();
          const context = state.bots[key];
          if (!context?.group) return;
          // 投递期间可能停用或换绑，迟到的发送回执不能恢复已失效的记录。
          const current = isCurrentDelivery(context, result);
          context.group.deliveries = {
            ...context.group.deliveries,
            [result.id]: current ? result : { ...result, status: "invalidated" },
          };
          await repo.writeState(state);
        });
        await notify(bot.id, chatId);
      },
      send: async (result) => {
        await waitForSlot(`${bot.provider}:${chatId}`);
        if (!(await authorized(result))) throw rejected("Group delivery authorization changed");
        const current = findBot(await repo.readConfig(), bot.id);
        const adapter = current && providers[current.provider];
        if (!adapter || !current) throw rejected("Bot provider unavailable");
        if (
          result.contentParts &&
          (current.provider !== bot.provider || current.feishuAppId !== result.appId)
        )
          throw rejected("Channel reply application changed");
        return adapter.send(current, {
          botId: bot.id,
          provider: bot.provider,
          providerUserId: chatId,
          text: result.text,
          deliveryId: result.id,
          replyToMessageId: result.replyToMessageId,
          mentionedUserIds: result.mentionedUserIds,
          contentParts: result.contentParts,
          trace: result.trace,
          threadId: result.threadId ?? threadId,
          rootMessageId:
            result.rootMessageId ?? (await repo.readState()).bots[key]?.group?.rootMessageId,
        });
      },
    });
    senders.set(key, sender);
    return sender;
  }

  async function sendOutbound(bot: BotConfig, message: BotOutboundMessage): Promise<void> {
    const { providerUserId: chatId, groupTaskId, deliveryId } = message;
    if (isFeishuBotProvider(bot.provider)) {
      // null 显式指向群默认任务，原生 threadId 仍用于实际回复。
      const threadId =
        message.conversationThreadId !== undefined
          ? (message.conversationThreadId ?? undefined)
          : message.threadId;
      if (groupTaskId && deliveryId) {
        const parts = splitFeishuText(message.text);
        const group = (await repo.readState()).bots[groupKey(bot.id, chatId, threadId)]?.group;
        const authorizationId = message.groupCard?.authorizationId ?? group?.authorizationId;
        const send = senderFor(bot, chatId, threadId);
        for (const [index, text] of parts.entries()) {
          await send({
            authorizationId,
            id: createHash("sha256").update(`${deliveryId}:${index}`).digest("hex"),
            taskId: groupTaskId,
            sourceCommandId: message.groupSourceCommandId,
            text,
            replyToMessageId: message.replyToMessageId,
            mentionedUserIds: index === 0 ? message.mentionedUserIds : undefined,
            threadId: message.threadId,
            rootMessageId: message.rootMessageId,
            status: "pending",
            updatedAt: Date.now(),
          });
        }
        return;
      }
      if (chatId.startsWith("oc_")) await waitForSlot(`${bot.provider}:${chatId}`);
      if (groupTaskId) {
        const context = (await repo.readState()).bots[groupKey(bot.id, chatId, threadId)];
        const current = findBot(await repo.readConfig(), bot.id);
        if (!currentTaskGroup(current, context, groupTaskId)) return;
      }
    }
    const adapter = providers[bot.provider];
    if (!adapter) return;
    if (bot.provider === "weixin") {
      const token = await deps.credentialService.load(weixinContextKey(bot, chatId));
      if (token) message = { ...message, providerContextToken: token };
    }
    let handle: BotTransientInteractionCardHandle | void;
    try {
      handle = await adapter.send(bot, message);
      deps.onDeliveryResult(bot, undefined);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const locale = await deps.readMessageLocale();
      deps.onDeliveryResult(
        bot,
        bot.provider === "weixin"
          ? locale === "en-US"
            ? `${detail}. Send a message to the bot in Weixin, then retry.`
            : `${detail}。请在微信给机器人发一条消息后重试。`
          : detail,
      );
      throw error;
    }
    const { groupCard, groupSourceCommandId } = message;
    if (
      message.selection?.action === "queue.cancel" &&
      groupSourceCommandId &&
      groupCard?.taskId &&
      handle?.providerMessageId
    ) {
      await deps.queueCards
        .attach(
          queueCardKey(bot.id, groupCard, groupCard.taskId, groupSourceCommandId),
          handle.providerMessageId,
        )
        .catch((error) => {
          logger.warn(
            undefined,
            `queue card catch-up failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
  }

  const replyToChannel: NonNullable<IBotsService["replyToChannel"]> = (request) =>
    replyToBotChannel(request, {
      readState: () => repo.readState(),
      readConfig: () => repo.readConfig(),
      listMembers: async (bot, chatId) => {
        const read = providers[bot.provider]?.getGroupMemberNames;
        if (!read) throw new Error("Channel member lookup unavailable");
        return read(bot, chatId);
      },
      deliver: (bot, chatId, threadId, result) => senderFor(bot, chatId, threadId)(result),
    });

  const reconcileGroupResult: NonNullable<IBotsService["reconcileGroupResult"]> = async (
    params,
  ) => {
    const { botId, chatId, threadId, deliveryId } = params;
    const key = groupKey(botId, chatId, threadId);
    let reconciled: BotGroupDelivery | undefined;
    await deps.serializeStateWrite(async () => {
      const bot = findBot(await repo.readConfig(), botId);
      const state = await repo.readState();
      const context = state.bots[key];
      const result = context?.group?.deliveries?.[deliveryId];
      const group = result && currentTaskGroup(bot, context, result.taskId);
      if (
        !result ||
        !group ||
        result.status !== "unknown" ||
        senders.get(key)?.isInFlight(deliveryId)
      )
        throw new Error("Saved group result cannot be reconciled in the current state");
      reconciled = {
        ...result,
        status: params.received ? "sent" : "failed",
        lastError: undefined,
        updatedAt: Date.now(),
      };
      group.deliveries = { ...group.deliveries, [result.id]: reconciled };
      await repo.writeState(state);
    });
    await notify(botId, chatId);
    return reconciled!;
  };

  const resendGroupResult: NonNullable<IBotsService["resendGroupResult"]> = async (params) => {
    const { botId, chatId, threadId, deliveryId } = params;
    const bot = findBot(await repo.readConfig(), botId);
    if (!bot || !isFeishuBotProvider(bot.provider)) throw new Error("Group bot unavailable");
    const key = groupKey(botId, chatId, threadId);
    const result = (await repo.readState()).bots[key]?.group?.deliveries?.[deliveryId];
    if (!result) throw new Error("Saved group result unavailable");
    await senderFor(bot, chatId, threadId)(result, true);
    return (await repo.readState()).bots[key]?.group?.deliveries?.[deliveryId] ?? result;
  };

  function projectDeliveries(key: string, group: BotGroupSession) {
    const sender = senders.get(key);
    if (!sender) return group;
    return {
      ...group,
      deliveries: Object.fromEntries(
        Object.entries(group.deliveries ?? {}).map(([id, result]) => [id, sender.project(result)]),
      ),
    };
  }

  return {
    sendOutbound,
    replyToChannel,
    reconcileGroupResult,
    resendGroupResult,
    projectDeliveries,
  };
}
