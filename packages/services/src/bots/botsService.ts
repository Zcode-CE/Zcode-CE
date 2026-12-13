// Modified by ZCode: 群会话与话题准备、本地加固，拆分菜单、状态展示、入站附件、渠道投递和绑定审批（Apache-2.0）。
import { createBotBindCodes, validateBotConfig, type BotBindResult } from "./botBindings.js";
import {
  createBotApprovals,
  resolvePermissionChoice,
  type BotPermissionCommand,
} from "./botApprovals.js";
import {
  encodeAttachmentData,
  formatAttachmentRejectedReason,
  prepareBotMessageContent,
  type PreparedBotMessageContent,
} from "./inboundAttachments.js";
import {
  createChannelDelivery,
  invalidateUnsentDeliveries,
  queueCardKey,
  weixinContextKey,
} from "./channelDelivery.js";
import { formatBotTaskFailureMessage } from "./taskFailureMessage.js";
import {
  BotAdminRequiredError,
  BotReplyError,
  createGroupAdminAttention,
} from "./groupAdminAttention.js";
import { createTopicPreparationState } from "./topicPreparationState.js";
import { createTopicContinuation } from "./topicContinuation.js";
import { TopicHistoryPermissionError } from "./topicHistory.js";
import { createTopicHistoryAttachment, botGroupCommandId } from "./topicHistoryAttachment.js";
import { createGroupQueueCardSync } from "./groupQueueCard.js";
import { readAuthorizedTopicResource, authorizeTopicResource } from "./topicResource.js";
import {
  getBotConversationKey,
  getBotStateKey,
  isGroupOwnerCommand,
  canAnswerGroupQuestion,
} from "./groupSessions.js";
/* eslint-disable max-lines -- Bots 服务仍复用原 RPC 文件名，先把鉴权、命令路由、ZCode Agent 桥接收口集中在同一服务内。 */
import { Buffer } from "node:buffer";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IDisposable } from "@zcode/rpc";
import {
  CONVERSATION_SELECTION_MAX_TEXT_LENGTH,
  generateTraceId,
  normalizeAgentProviderToZCodeAgent,
  ZCODE_AGENT_PROVIDER,
  BOT_TASK_BROADCAST_CHANNEL,
  BOT_TASK_STREAM_BROADCAST_CHANNEL,
  appendAssistantMessagePart,
  buildZCodeAssistantPresentation,
  normalizeBotReplyGranularity,
  type ZCodeConfigOption,
  type ZCodeElicitationQuestion,
  type ZCodePromptAttachment,
  type ZCodeTaskMode,
  type ZCodeAssistantMessagePart,
  type ZCodeProvider,
  type ZCodeStreamEvent,
  type TaskStreamMirrorableEvent,
  type ZCodeTaskMeta,
  type BotActor,
  type BotTaskBroadcastPayload,
  type BotTaskStreamBroadcastPayload,
  type BotConfig,
  type BotContextState,
  type BotDraftOptions,
  type BotCommand,
  type BotInboundMessage,
  type BotOutboundMessage,
  type BotGroupInputProgress,
  type BotGroupInputStatus,
  type BotPendingElicitation,
  type BotStructuredElicitationResponse,
  isFeishuBotProvider,
  type BotProvider,
  type BotProviderCallbackResult,
  type BotReplyGranularity,
  type BotRuntimeInfo,
  type BotWorkspaceRef,
  type ModelSelection,
  type BotsConfigFile,
  type Locale,
  type SelectionPrompt,
} from "@zcode/shared";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import { resolveProviderModeIdFromConfigOptions } from "../session/sessionModeOptions.js";
import { deriveSessionTitle as deriveTaskTitle } from "../session/sessionTitle.js";
import type { IBroadcastService } from "../broadcast/broadcast.js";
import type { ICredentialService } from "../credential/credential.js";
import type { ISettingService } from "../setting/setting.js";
import type {
  IModelSelectionService,
  ModelSelectionView,
} from "../model-provider/providerFacadeServices.js";
import type { ZCodeAgentAppRuntimePreferences } from "../zcode-agent/zcodeAgent.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type {
  BotListWorkspaceRefsParams,
  BotSaveBotParams,
  BotTestResult,
  BotUserConfigOptionsParams,
  IBotsService,
} from "./bots.js";
import {
  beginFeishuAppRegistration,
  pollFeishuAppRegistration,
} from "./providers/feishuAppRegistration.js";
import {
  buildBotCredentialKey,
  buildBotWebhookSecretKey,
  getDefaultBotReplyGranularity,
  normalizeBotCommandPolicy,
  normalizeBotCurrentOptions,
} from "./config.js";
import {
  BOT_ELICITATION_SUBMIT_OPTION_ID,
  parseBotCommand,
  parseNumberedSelection,
  resolveElicitationQuestionValue,
  resolveElicitationTextValues,
  resolveOptionByValue,
} from "./commandParser.js";
import {
  BOT_ELICITATION_CUSTOM_OPTION_ID,
  createBotElicitationRequestSnapshot,
  createBotElicitationSelection,
  elicitationSkipOptionId,
  getPendingElicitationSelectionToken,
  outboundElicitation,
  projectElicitationQuestions,
} from "./elicitationChoices.js";
import {
  buildHelpText,
  createPermissionSelection,
  createReplySelection,
  formatWorkspaceOptionLabel,
  prepareSelection,
  resolveReplyGranularityByValue,
} from "./selectionPrompts.js";
import { BotsRepo } from "./repo.js";
import type {
  BotProviderAdapter,
  BotStreamingReplyCardBlock,
  BotStreamingReplyCardHandle,
  BotTransientInteractionCardHandle,
  BotTypingTarget,
} from "./providers/types.js";
import { createTelegramBotProvider } from "./providers/telegramProvider.js";
import { createWebhookBotProvider } from "./providers/webhookProvider.js";
import { createWeixinBotProvider } from "./providers/weixinProvider.js";
import {
  beginWeixinRegistration as beginWeixinQrRegistration,
  pollWeixinRegistration as pollWeixinQrRegistration,
} from "./providers/weixinRegistration.js";
import { createFeishuBotProvider } from "./providers/feishuProvider.js";
import { formatBotMessage as msg } from "./messages.js";
import {
  extractBotAssistantResponseMessages,
  formatBotAssistantReplyBlocks,
  formatBotToolCallSummaryLine,
  formatBotToolCallReply,
  isBotToolCallReplyTerminal,
  updateBotReplyToolCalls,
  type BotAssistantReplyBlock,
  type BotReplyToolCallState,
} from "./replyFormatter.js";
import {
  findBoundUser,
  findAuthorizedBot,
  findCallbackBot,
  findBot,
  isUserCommandAllowed,
  normalizeBotConfig,
  normalizeConfigBots,
} from "./botConfigHelpers.js";
import {
  firstAllowedWorkspace,
  createWorkspaceRef,
  filterAllowedWorkspaces,
  getWorkspaceLabel,
  getWorkspaceKey,
  isWorkspaceAllowed,
  normalizeAllowedWorkspaces,
  normalizeConfiguredAllowedWorkspaces,
  resolveWorkspaceByValue,
} from "./workspaceHelpers.js";
import {
  createConfigSelection,
  createModelProviderSelection,
  createModelSelection,
  draftReasoningChoices,
  formatBotModelSelectionValue,
  formatStatusModelLabel,
  readConfigSelectCurrentValue,
  readModelLabelParts,
  resolveConfigChoice,
  resolveDraftModelSelection,
  resolveModelChoice,
  resolveModelProviderChoice,
  taskConfigChoices,
  type ConfigChoices,
} from "./modelSelectionHelpers.js";
import {
  formatBotStatus,
  formatStatusStreamToolProgress,
  normalizeStatusProgressText,
  readAssistantTurnChangeSummary,
  readTaskWorkedDurationMs,
  taskStatus,
  truncateLiveStatusProgressText,
} from "./statusFormatting.js";
import { createTelegramChannelRuntime } from "./telegramChannelRuntime.js";
import { createBotTaskStreamHub } from "./taskStreamHub.js";
import { createWeixinChannelRuntime } from "./weixinChannelRuntime.js";
import { createFeishuChannelRuntime } from "./feishuChannelRuntime.js";
import { registerMemoryDiagnosticsProvider } from "../memoryDiagnostics.js";

const botsLogger = createServiceLogger("bots");

const FEISHU_STREAMING_CARD_MIN_UPDATE_INTERVAL_MS = 1_000;
const FEISHU_STREAMING_CARD_REQUEST_TIMEOUT_MS = 15_000;
const FEISHU_STREAMING_CARD_FAILURE_BACKOFF_BASE_MS = 1_000;
const FEISHU_STREAMING_CARD_FAILURE_CIRCUIT_THRESHOLD = 3;
const BOT_ELICITATION_PROGRESS_BROADCAST_TIMEOUT_MS = 1_000;
const BOT_PROVIDER_CALLBACK_ACK_TIMEOUT_MS = 3_000;

type StreamingCardTimelineBlock =
  | {
      type: "message";
      text: string;
    }
  | {
      type: "tools";
      toolIds: string[];
    };

interface BotsServiceDeps {
  credentialService: ICredentialService;
  zcodeTaskService: IZCodeTaskService;
  broadcastService?: IBroadcastService;
  settingService?: ISettingService;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
  remoteWorkspaceService?: BotRemoteWorkspaceService;
  repo?: BotsRepo;
  providers?: Partial<Record<BotProvider, BotProviderAdapter>>;
  // 修复原因：desktop-attached 远端启动阶段不应抢跑 bot 轮询、runtime lock 和模型候选缓存；
  // 这些后台任务属于本地桌面 host，不属于 SSH/Docker 远端首屏连接路径。
  runStartupBackgroundTasks?: boolean;
}

interface BotRemoteWorkspaceTarget {
  workspacePath: string;
  workspaceIdentity: string;
}

interface BotRemoteWorkspaceReconnectResult {
  ok: boolean;
  message?: string;
}

interface BotRemoteWorkspaceService {
  isConnected(target: BotRemoteWorkspaceTarget): Promise<boolean>;
  ensureConnected(target: BotRemoteWorkspaceTarget): Promise<BotRemoteWorkspaceReconnectResult>;
  getZCodeTaskService?(target: BotRemoteWorkspaceTarget): Promise<IZCodeTaskService | null>;
  getModelSelectionService?(
    target: BotRemoteWorkspaceTarget,
  ): Promise<Pick<IModelSelectionService, "getView"> | null>;
  syncAppRuntimePreferences?(preferences: ZCodeAgentAppRuntimePreferences): Promise<void>;
}

interface PreparedTopicMessage {
  generation: number;
  message: BotInboundMessage;
  prepared: PreparedBotMessageContent;
}

type BotAuthorizedCommand =
  | "help"
  | "status"
  | "new"
  | "reconnect"
  | "workspace"
  | "model"
  | "mode"
  | "thoughtLevel"
  | "task"
  | "reply"
  | "stop"
  | "message"
  | "approve";

interface BotTaskSelectionEntry {
  task: ZCodeTaskMeta;
  workspacePath: string;
  workspaceIdentity?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readNestedRecord(
  value: Record<string, unknown> | null | undefined,
  key: string,
): Record<string, unknown> | null {
  const nested = value?.[key];
  return isRecord(nested) ? nested : null;
}

function readNestedString(
  value: Record<string, unknown> | null | undefined,
  key: string,
): string | undefined {
  const nested = value?.[key];
  return typeof nested === "string" && nested.trim().length > 0 ? nested : undefined;
}

function summarizeCallbackPayload(payload: unknown): string {
  if (!isRecord(payload)) {
    return `type=${typeof payload}`;
  }
  const header = readNestedRecord(payload, "header");
  const event = readNestedRecord(payload, "event") ?? payload;
  const message = readNestedRecord(event, "message");
  const context = readNestedRecord(payload, "context");
  const action = readNestedRecord(payload, "action");
  const keys = Object.keys(payload).slice(0, 16).join(",");
  return [
    `keys=${keys || "none"}`,
    `botId=${readNestedString(payload, "botId") ?? "none"}`,
    `eventType=${readNestedString(header, "event_type") ?? readNestedString(header, "type") ?? readNestedString(payload, "event_type") ?? "none"}`,
    `messageType=${readNestedString(message, "message_type") ?? "none"}`,
    `chatType=${readNestedString(message, "chat_type") ?? readNestedString(context, "chat_type") ?? readNestedString(payload, "chat_type") ?? "none"}`,
    `hasAction=${action ? "true" : "false"}`,
  ].join(" ");
}

function createOutbound(
  actor: BotActor,
  text: string,
  selection?: SelectionPrompt,
  extras: Pick<
    BotOutboundMessage,
    "elicitation" | "locale" | "groupSourceCommandId" | "groupTaskId"
  > = {},
): BotOutboundMessage {
  return {
    botId: actor.botId,
    provider: actor.provider,
    providerUserId: actor.chatId ?? actor.providerUserId,
    ...(isFeishuBotProvider(actor.provider) && actor.chatType === "group" && actor.providerMessageId
      ? {
          replyToMessageId: actor.providerMessageId,
          mentionedUserIds:
            !actor.threadId || actor.mentionedBot === true ? [actor.providerUserId] : undefined,
        }
      : {}),
    ...(actor.threadId ? { threadId: actor.threadId, rootMessageId: actor.rootMessageId } : {}),
    ...(actor.conversationThreadId !== undefined
      ? { conversationThreadId: actor.conversationThreadId }
      : {}),
    text,
    ...(selection ? { selection } : {}),
    ...extras,
    ...(actor.providerContextToken ? { providerContextToken: actor.providerContextToken } : {}),
  };
}

function groupCardFor(
  actor: BotActor,
  context: BotContextState,
): import("@zcode/shared").BotGroupCard {
  const group = context.group!;
  const threadId = actor.threadId ?? group.threadId;
  return {
    chatId: group.chatId,
    threadId,
    taskId: context.activeTaskId,
    authorizationId: group.authorizationId!,
    ...(threadId !== group.threadId ? { conversationThreadId: group.threadId ?? null } : {}),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 私聊强制 yolo；群聊保留独立模式和审批流程。
const BOT_FORCED_MODE = "yolo";
const BOT_TYPING_INTERVAL_MS = 4_000;
const BOT_TASK_META_RETRY_DELAYS_MS = [80, 160, 320] as const;
const BOT_WORKSPACE_REFS_CACHE_TTL_MS = 5_000;
const REMOTE_RECONNECT_DEDUPE_TTL_MS = 3_000;
const BOT_INBOUND_DELIVERY_DEDUPE_TTL_MS = 2 * 60_000;
const BOT_ELICITATION_FORM_VALUE_PREFIX = "__form__:";

function isConstantTimeEqual(actual: string | undefined, expected: string): boolean {
  const actualBytes = Buffer.from(actual ?? "", "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (actualBytes.length !== expectedBytes.length) {
    return false;
  }
  return timingSafeEqual(actualBytes, expectedBytes);
}

export function createBotsService(
  deps: BotsServiceDeps,
): IBotsService & { disposeAll(): void; disposeAllAndWait(): Promise<void> } {
  const runStartupBackgroundTasks = deps.runStartupBackgroundTasks !== false;
  const repo = deps.repo ?? new BotsRepo();
  const bindCodes = createBotBindCodes();
  const approvals = createBotApprovals(repo, serializeStateWrite);
  const streamSubscriptions = new Map<string, IDisposable>();
  const taskStreamHub = createBotTaskStreamHub<ZCodeStreamEvent | TaskStreamMirrorableEvent>();
  const failedPrivateDeliveries = new Map<
    string,
    {
      id: string;
      message: BotOutboundMessage;
      bindingId: string | undefined;
      taskId: string;
      sending: boolean;
    }
  >();
  const privateReconciliations = new Map<string, Promise<void>>();
  const privateImTraces = new Set<string>();
  const watchStarts = new Map<string, Promise<void>>();
  const privateWatches = new Map<string, { signature: string; key: string }>();
  const forwardedTaskEvents = new WeakSet<object>();
  let privateRecoveryTimer: ReturnType<typeof setInterval> | undefined;
  let privateRecoveryPending = false;
  const streamingCardRequestControllers = new Set<AbortController>();
  const transientInteractionCards = new Map<
    string,
    {
      bot: BotConfig;
      taskId: string;
      handle: BotTransientInteractionCardHandle;
    }
  >();
  const typingIntervals = new Map<string, ReturnType<typeof setInterval>>();
  const typingTargets = new Map<string, { bot: BotConfig; target: BotTypingTarget }>();
  const runningTasks = new Set<string>();
  const topicContinuations = new Map<
    string,
    ReturnType<typeof createTopicContinuation<PreparedTopicMessage>>
  >();
  const topicHistoryReady = new Map<string, string>();
  const botHistoryEpoch = new Map<string, number>();
  const groupHistoryEpoch = new Map<string, number>();
  const topicStops = new Map<string, Promise<void>>();
  const topicPreparation = createTopicPreparationState();
  const publishTopicPreparation = () =>
    deps.broadcastService?.send({ channel: "bots:group-state", payload: {} });
  const topicGenerations = new Map<string, number>();
  const topicReplies = new Map<string, Map<string, (replies: BotOutboundMessage[]) => void>>();

  const liveStatusProgressByStream = new Map<
    string,
    { kind: "message" | "thought" | "tool"; text: string }
  >();
  const runtimeByBotId = new Map<string, BotRuntimeInfo>();
  const pendingSelectionsByContext = new Map<string, SelectionPrompt>();
  // 只读取任务订阅和运行状态的数量，不暴露消息内容。
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("bots", () => ({
    streamSubs: streamSubscriptions.size,
    runningTasks: runningTasks.size,
    typingIntervals: typingIntervals.size,
    liveStatusProgress: liveStatusProgressByStream.size,
  }));
  const pendingTaskSelectionsByContext = new Map<string, Map<string, BotTaskSelectionEntry>>();
  const pendingWorkspaceSelectionsByContext = new Map<string, Map<string, BotWorkspaceRef>>();
  const pendingRemoteReconnectsByKey = new Map<string, Promise<BotOutboundMessage[]>>();
  const recentRemoteReconnectAtByKey = new Map<string, number>();
  const recentRemoteReconnectDeliveryAtByKey = new Map<string, number>();
  const recentInboundDeliveryAtByKey = new Map<string, number>();
  const inboundProcessingQueuesByContext = new Map<string, Promise<void>>();
  let botStorageMigrationPromise: Promise<void> | null = null;
  const cachedWorkspaceRefsByKey = new Map<
    string,
    { expiresAt: number; value: BotWorkspaceRef[] }
  >();
  let cachedLocale: Locale | undefined;
  const providers: Record<BotProvider, BotProviderAdapter | null> = {
    telegram: createTelegramBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    webhook: createWebhookBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    feishu: createFeishuBotProvider({
      onDeliveryResult,
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    lark: createFeishuBotProvider({
      onDeliveryResult,
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    weixin: createWeixinBotProvider({
      loadCredential: (key) => deps.credentialService.load(key),
    }),
    discord: null,
    wecom: null,
    ...deps.providers,
  };
  let service: IBotsService & {
    disposeAll(): void;
    disposeAllAndWait(): Promise<void>;
  };
  let shutdownPromise: Promise<void> | null = null;

  function onDeliveryResult(bot: BotConfig, deliveryError: string | undefined): void {
    // 收消息正常不代表回复已投递，不能把投递错误混成连接错误。
    const current = runtimeByBotId.get(bot.id);
    setRuntimeStatus({
      botId: bot.id,
      provider: bot.provider,
      status: current?.status ?? (bot.enabled ? "idle" : "disabled"),
      deliveryError:
        deliveryError ?? (failedPrivateDeliveries.has(bot.id) ? current?.deliveryError : undefined),
    });
  }

  function setRuntimeStatus(status: BotRuntimeInfo): void {
    runtimeByBotId.set(status.botId, {
      ...runtimeByBotId.get(status.botId),
      ...status,
      lastUpdateAt: Date.now(),
    });
  }

  const statusSink = {
    getRuntimeStatus(botId: string) {
      return runtimeByBotId.get(botId);
    },
    setRuntimeStatus,
  };
  const telegramRuntime = createTelegramChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    telegramProvider: providers.telegram,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    readTelegramOffset: async (botId) => (await repo.readState()).bots[botId]?.telegramOffset,
    writeTelegramOffset: (botId, telegramOffset) => writePollingCursor(botId, { telegramOffset }),
    processProviderCallback,
  });
  const weixinRuntime = createWeixinChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    readWeixinGetUpdatesBuf: async (botId) =>
      (await repo.readState()).bots[botId]?.weixinGetUpdatesBuf,
    writeWeixinGetUpdatesBuf: (botId, weixinGetUpdatesBuf) =>
      writePollingCursor(botId, { weixinGetUpdatesBuf }),
    processProviderCallback,
  });
  const feishuRuntime = createFeishuChannelRuntime({
    runBackgroundTasks: runStartupBackgroundTasks,
    credentialService: deps.credentialService,
    logger: botsLogger,
    statusSink,
    ensureBotStorageMigrated,
    readConfig: () => repo.readConfig(),
    summarizeCallbackPayload,
    onConnectionInvalidated: (botId) =>
      botHistoryEpoch.set(botId, (botHistoryEpoch.get(botId) ?? 0) + 1),
    processProviderCallback,
  });

  // 渠道只在回调消费成功后推进游标；首次轮询可先于私聊上下文创建。
  function writePollingCursor(
    botId: string,
    cursor: { telegramOffset: number } | { weixinGetUpdatesBuf: string },
  ): Promise<void> {
    return serializeStateWrite(async () => {
      const state = await repo.readState();
      const existing = state.bots[botId];
      if (existing) {
        state.bots[botId] = { ...existing, ...cursor, updatedAt: Date.now() };
      } else {
        const bot = findBot(await repo.readConfig(), botId);
        const workspace = bot ? firstAllowedWorkspace(await listWorkspaceRefs(), bot) : null;
        if (bot && workspace) {
          state.bots[botId] = {
            botId,
            workspacePath: workspace.workspacePath,
            workspaceIdentity: workspace.workspaceIdentity,
            workspaceId: workspace.id,
            mode: "draft",
            activeTaskId: null,
            ...cursor,
            updatedAt: Date.now(),
          };
        }
      }
      await repo.writeState(state);
    });
  }

  async function readContext(actor: BotActor, bot: BotConfig): Promise<BotContextState | null> {
    await ensureBotStorageMigrated();
    const state = await repo.readState();
    const existing = state.bots[getBotConversationKey(actor)];
    if (existing) {
      const latestWorkspaces = await listWorkspaceRefs();
      const canonicalWorkspace = resolveCanonicalContextWorkspace(existing, latestWorkspaces);
      if (!canonicalWorkspace) {
        return existing;
      }
      const currentWorkspaceKey = getWorkspaceKey(
        existing.workspacePath,
        existing.workspaceIdentity,
      );
      const nextWorkspaceId =
        existing.workspaceId && existing.workspaceId !== currentWorkspaceKey
          ? existing.workspaceId
          : canonicalWorkspace.id;
      const nextContext: BotContextState = {
        ...existing,
        workspacePath: canonicalWorkspace.workspacePath,
        workspaceIdentity: canonicalWorkspace.workspaceIdentity,
        workspaceId: nextWorkspaceId,
      };
      if (
        nextContext.workspacePath === existing.workspacePath &&
        nextContext.workspaceIdentity === existing.workspaceIdentity &&
        nextContext.workspaceId === existing.workspaceId
      ) {
        return existing;
      }
      // Bugfix: 历史 Bot context 可能只有 workspacePath，没有持久化 remote workspaceIdentity。
      // 这样 createTask 虽然还能成功，但后续 bots:task 广播会因为 identity 不匹配被 UI 丢弃，
      // 最终表现成“第三方会话正常回复，侧栏任务列表却不刷新”。这里优先在服务层自愈旧 context。
      await writeContext(nextContext, false, existing.activeTaskId);
      return nextContext;
    }
    if (actor.chatType === "group") {
      if (!actor.threadId) return null;
      const parent =
        state.bots[
          getBotConversationKey({ ...actor, threadId: undefined, conversationThreadId: undefined })
        ];
      if (!parent?.group?.enabled || parent.group.ownerId !== bot.providerUserId) return null;
      let topicTitle = actor.topicTitle;
      let topicUrl = actor.topicUrl;
      let rootMessageId = actor.rootMessageId;
      if (!topicTitle && actor.providerMessageId) {
        try {
          const resolved = await providers[bot.provider]?.resolveTopic?.(bot, actor);
          topicTitle = resolved?.topicTitle;
          topicUrl = resolved?.topicUrl;
          rootMessageId = resolved?.rootMessageId ?? rootMessageId;
        } catch {
          // 原生事件已带话题身份时，缺少额外读取权限仅影响标题；不扩大历史读取范围。
          topicTitle = actor.threadId;
        }
      }
      // 话题只继承配置快照；不能复制默认任务的输入、问答或审批授权。
      const topic: BotContextState = {
        botId: bot.id,
        workspacePath: parent.workspacePath,
        workspaceIdentity: parent.workspaceIdentity,
        workspaceId: parent.workspaceId,
        mode: "draft",
        activeTaskId: null,
        updatedAt: Date.now(),
        draftOptions: { ...(await buildActiveTaskDraftOptions(parent)), mode: "default" },
        group: {
          chatId: parent.group.chatId,
          threadId: actor.threadId,
          rootMessageId,
          topicTitle,
          topicUrl,
          name: parent.group.name,
          ownerId: parent.group.ownerId,
          enabled: true,
          authorizationId: parent.group.authorizationId,
          taskIds: [],
          currentOptions: { ...parent.group.currentOptions, mode: "default" },
        },
      };
      await serializeStateWrite(async () => {
        const latest = await repo.readState();
        const currentParent = latest.bots[getBotStateKey(parent)];
        const key = getBotStateKey(topic);
        if (
          latest.bots[key] ||
          !currentParent?.group?.enabled ||
          currentParent.group.authorizationId !== topic.group!.authorizationId
        )
          return;
        latest.bots[key] = topic;
        await repo.writeState(latest);
      });
      return (await repo.readState()).bots[getBotStateKey(topic)] ?? null;
    }
    const workspace = firstAllowedWorkspace(await listWorkspaceRefs(), bot);
    if (!workspace) {
      return null;
    }
    return {
      botId: bot.id,
      workspacePath: workspace.workspacePath,
      workspaceIdentity: workspace.workspaceIdentity,
      workspaceId: workspace.id,
      mode: "draft",
      activeTaskId: null,
      draftOptions: await buildInitializedDraftOptions(workspace),
      updatedAt: Date.now(),
    };
  }

  let stateWriteTail: Promise<void> = Promise.resolve();
  async function readQueueCardScope(key: string) {
    const [botId, chatId, taskId, authorizationId, inputId, threadId] = JSON.parse(key) as string[];
    const state = await repo.readState();
    const context =
      state.bots[getBotConversationKey({ botId: botId!, chatType: "group", chatId, threadId })];
    const bot = findBot(await repo.readConfig(), botId!);
    const input = context?.group?.inputs?.[inputId!];
    if (
      !bot?.enabled ||
      !context?.group?.enabled ||
      context.group.ownerId !== bot.providerUserId ||
      context.group.authorizationId !== authorizationId ||
      context.activeTaskId !== taskId ||
      input?.taskId !== taskId
    )
      return undefined;
    return { state, context, bot, input };
  }
  const queueCards = createGroupQueueCardSync({
    read: async (key) => (await readQueueCardScope(key))?.input.progress ?? undefined,
    mutate: async (key, update) => {
      let result: BotGroupInputProgress | undefined;
      await serializeStateWrite(async () => {
        const scope = await readQueueCardScope(key);
        if (!scope) return;
        result = update(scope.input.progress ?? { status: "waiting" });
        scope.input.progress = result;
        await repo.writeState(scope.state);
      });
      return result;
    },
    render: async (key, providerMessageId, status) => {
      const scope = await readQueueCardScope(key);
      // 话题复用单向状态记录，但不渲染或更新历史遗留排队卡。
      if (!scope || scope.context.group?.threadId) return;
      const english = (await readMessageLocale()) === "en-US";
      const text: Record<BotGroupInputStatus, string> = english
        ? {
            waiting: "Waiting to run",
            working: "Running",
            done: "Completed",
            failed: "Failed",
            stopped: "Stopped",
            cancelled: "Cancelled",
            discarded: "Not executed",
          }
        : {
            waiting: "等待执行",
            working: "正在执行",
            done: "已完成",
            failed: "执行失败",
            stopped: "已停止",
            cancelled: "已取消",
            discarded: "未执行",
          };
      const adapter = providers[scope.bot.provider];
      if (!adapter?.updateTransientInteractionCard)
        throw new Error("Queue card update unavailable");
      await adapter.updateTransientInteractionCard(
        scope.bot,
        { providerMessageId },
        {
          botId: scope.bot.id,
          provider: scope.bot.provider,
          providerUserId: scope.context.group!.chatId,
          text: text[status],
        },
      );
    },
  });
  const delivery = createChannelDelivery({
    repo,
    providers,
    credentialService: deps.credentialService,
    broadcastService: deps.broadcastService,
    queueCards,
    serializeStateWrite,
    readMessageLocale,
    onDeliveryResult,
  });
  const { sendOutbound } = delivery;

  function serializeStateWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = stateWriteTail.then(operation);
    // 返回值和错误只交给发起者，后续写入只等待顺序，不持有上一份配置快照。
    stateWriteTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  async function writeBotConfig(
    update: (current: BotsConfigFile) => BotsConfigFile,
    redeemedCode?: string,
  ): Promise<BotsConfigFile> {
    const invalidatedTopics: BotActor[] = [];
    const changedBindings = new Set<string>();
    // 核销、配置提交、授权代际更新必须与审批写回共用一条写链；订阅和远端取消留在链外。
    const { saved, previous } = await serializeStateWrite(async () => {
      const previous = await repo.readConfig();
      const next = update(previous);
      if (next === previous) return { saved: previous, previous: undefined };
      const saved = await repo.writeConfig(next);
      for (const before of previous.bots) {
        const after = findBot(saved, before.id);
        if (
          !after ||
          before.providerUserId !== after.providerUserId ||
          before.provider !== after.provider ||
          before.feishuAppId !== after.feishuAppId ||
          before.credentialRef !== after.credentialRef
        )
          changedBindings.add(before.id);
      }
      bindCodes.committed(changedBindings, redeemedCode);
      for (const id of changedBindings) clearPrivatePendingSelectionsForBot(id);
      const state = await repo.readState();
      let changed = false;
      for (const [key, context] of Object.entries(state.bots)) {
        const group = context.group;
        if (!group) {
          const before = previous.bots.find((item) => item.id === context.botId);
          const after = saved.bots.find((item) => item.id === context.botId);
          if (changedBindings.has(context.botId) || before?.enabled !== after?.enabled) {
            if (
              changedBindings.has(context.botId) &&
              before?.provider === "weixin" &&
              context.privateRecipientId
            )
              await deps.credentialService.delete(
                weixinContextKey(before, context.privateRecipientId),
              );
            state.bots[key] = {
              ...context,
              privateBindingId: randomUUID(),
              pendingPermissionOptions: undefined,
              ...(changedBindings.has(context.botId) ? { privateRecipientId: undefined } : {}),
            };
            changed = true;
          }
          continue;
        }
        const current = saved.bots.find((bot) => bot.id === context.botId);
        if (!changedBindings.has(context.botId) && current?.providerUserId === group.ownerId)
          continue;
        const originalBot = previous.bots.find((bot) => bot.id === context.botId);
        if (group.threadId && originalBot)
          invalidatedTopics.push({
            botId: context.botId,
            provider: originalBot.provider,
            chatType: "group",
            chatId: group.chatId,
            threadId: group.threadId,
            providerUserId: group.ownerId,
          });
        state.bots[key] = {
          ...context,
          pendingPermissionOptions: undefined,
          group: {
            ...group,
            enabled: false,
            authorizationId: randomUUID(),
            deliveries: invalidateUnsentDeliveries(group.deliveries),
          },
        };
        changed = true;
      }
      if (changed) await repo.writeState(state);
      return { saved, previous };
    });
    if (!previous) return saved;
    // 授权变更还必须失效尚未提交的材料，不能等旧准备返回后再生成回复。
    await Promise.all(invalidatedTopics.map(cancelTopicInputs));
    if (changedBindings.size)
      await deps.broadcastService
        ?.send({ channel: "bots:group-state", payload: {} })
        .catch(() => undefined);
    for (const botId of new Set([...previous.bots, ...saved.bots].map((item) => item.id)))
      await reconcilePrivateSynchronization(botId);
    return saved;
  }

  async function writeContext(
    context: BotContextState,
    updateAuthorization = false,
    expectedTaskId?: string | null,
  ): Promise<void> {
    await serializeStateWrite(async () => {
      const state = await repo.readState();
      const key = getBotStateKey(context);
      const latest = state.bots[key];
      const latestGroup = latest?.group;
      if (
        !context.group &&
        expectedTaskId !== undefined &&
        (latest?.activeTaskId !== expectedTaskId ||
          latest?.privateBindingId !== context.privateBindingId)
      )
        return;
      // 群事件可能在停用、换绑或切换任务前开始处理；旧事件不能恢复已经撤销的关联。
      if (
        context.group &&
        !updateAuthorization &&
        (!latestGroup ||
          latestGroup.authorizationId !== context.group.authorizationId ||
          (expectedTaskId !== undefined && latest?.activeTaskId !== expectedTaskId))
      )
        return;
      const group =
        context.group && latestGroup && !updateAuthorization
          ? {
              ...context.group,
              enabled: latestGroup.enabled,
              ownerId: latestGroup.ownerId,
              authorizationId: latestGroup.authorizationId,
              // 其他话题可能已更新群级历史开关，旧输入回写不能覆盖最新配置。
              historyEnabled: latestGroup.historyEnabled,
              topicActive: latestGroup.topicActive ?? context.group.topicActive,
              taskIds: [...new Set([...latestGroup.taskIds, ...context.group.taskIds])],
              // 已确认的 admission 是终态，迟到的流事件不能写回 pending。
              inputs: Object.fromEntries(
                Object.entries({ ...latestGroup.inputs, ...context.group.inputs }).map(
                  ([id, input]) => {
                    const latestInput = latestGroup.inputs?.[id];
                    const selected =
                      latestInput?.admission === "accepted" || latestInput?.admission === "rejected"
                        ? latestInput
                        : input;
                    // 流事件可能先于 admission 返回；写回接收结果时保留已推进的卡片状态。
                    return [
                      id,
                      { ...selected, progress: latestInput?.progress ?? selected.progress },
                    ];
                  },
                ),
              ),
              taskWorkspaces: { ...latestGroup.taskWorkspaces, ...context.group.taskWorkspaces },
              topicAliases: latestGroup.topicAliases,
              deliveries: latestGroup.deliveries,
            }
          : context.group;
      // 自动互答次数由入口串行持久化；迟到的任务/授权回写不能用旧快照恢复额度。
      if (group && latestGroup?.autoReplyGuard) group.autoReplyGuard = latestGroup.autoReplyGuard;
      // 背景检查点由入口/接收提交更新，旧任务快照不能覆盖或复活它。
      if (group && latestGroup) group.backgroundHistory = latestGroup.backgroundHistory;
      if (group && (!group.enabled || state.bots[key]?.activeTaskId !== context.activeTaskId)) {
        group.deliveries = invalidateUnsentDeliveries(group.deliveries);
      }
      const taskIds =
        group && context.activeTaskId
          ? [...new Set([...group.taskIds, context.activeTaskId])]
          : group?.taskIds;
      const sameTask =
        latest?.activeTaskId === context.activeTaskId &&
        getWorkspaceKey(latest.workspacePath, latest.workspaceIdentity) ===
          getWorkspaceKey(context.workspacePath, context.workspaceIdentity);
      state.bots[key] = {
        ...context,
        // 流订阅持有的 context 可能早于按钮 ACK。普通写入不能恢复旧选项或抹掉 handledAt。
        pendingPermissionOptions:
          sameTask && !updateAuthorization ? latest.pendingPermissionOptions : undefined,
        ...(!group
          ? {
              privateBindingId: sameTask ? (latest.privateBindingId ?? randomUUID()) : randomUUID(),
            }
          : {}),
        ...(group
          ? {
              group: {
                ...group,
                taskIds: taskIds!,
                taskWorkspaces: {
                  ...group.taskWorkspaces,
                  ...(context.activeTaskId
                    ? {
                        [context.activeTaskId]: {
                          workspacePath: context.workspacePath,
                          workspaceIdentity: context.workspaceIdentity,
                        },
                      }
                    : {}),
                },
              },
            }
          : {}),
        updatedAt: Date.now(),
      };
      if (updateAuthorization && group && !group.threadId) {
        // 群授权是单一权威；停用或换绑必须在同一次写入中使所有话题卡片失效。
        for (const [topicKey, topic] of Object.entries(state.bots)) {
          if (
            topic.botId !== context.botId ||
            topic.group?.chatId !== group.chatId ||
            !topic.group.threadId
          )
            continue;
          stopGroupSynchronization(topic);
          state.bots[topicKey] = {
            ...topic,
            pendingPermissionOptions: undefined,
            group: {
              ...topic.group,
              enabled: group.enabled,
              ownerId: group.ownerId,
              authorizationId: group.authorizationId,
              deliveries: invalidateUnsentDeliveries(topic.group.deliveries),
            },
          };
        }
      }
      await repo.writeState(state);
    });
    if (!context.group) {
      context.privateBindingId = (await repo.readState()).bots[context.botId]?.privateBindingId;
      await reconcilePrivateSynchronization(context.botId);
    }
    if (context.group)
      await deps.broadcastService
        ?.send({
          channel: "bots:group-state",
          payload: { botId: context.botId, chatId: context.group.chatId },
        })
        .catch(() => undefined);
  }

  function privateSyncSupported(bot: BotConfig): boolean {
    return ["feishu", "lark", "telegram", "weixin"].includes(bot.provider);
  }

  function taskStreamKey(context: BotContextState, actor?: BotActor): string {
    return [
      getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
      context.activeTaskId,
      actor ? getBotConversationKey(actor) : getBotStateKey(context),
    ].join("::");
  }

  async function reconcilePrivateSynchronization(botId: string): Promise<void> {
    const previous = privateReconciliations.get(botId) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => restorePrivateSynchronization(botId))
      .catch(async (error: unknown) => {
        const bot = findBot(await repo.readConfig(), botId);
        if (bot) onDeliveryResult(bot, error instanceof Error ? error.message : String(error));
        botsLogger.warn(undefined, `Private Bot subscription failed bot=${botId}`);
      });
    privateReconciliations.set(botId, pending);
    try {
      await pending;
    } finally {
      if (privateReconciliations.get(botId) === pending) privateReconciliations.delete(botId);
    }
  }

  async function restorePrivateSynchronization(botId: string): Promise<void> {
    const bot = findBot(await repo.readConfig(), botId);
    let context = (await repo.readState()).bots[botId];
    const recipient =
      bot?.provider === "weixin" ? context?.privateRecipientId : bot?.providerUserId;
    const valid =
      !shutdownPromise &&
      bot?.enabled &&
      recipient &&
      privateSyncSupported(bot) &&
      context &&
      !context.group &&
      context.mode === "task" &&
      context.activeTaskId &&
      isWorkspaceAllowed(
        context.workspaceId ?? getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
        bot.allowedWorkspaces,
      ) &&
      (await isRemoteWorkspaceConnected(context));
    if (valid && context && !context.privateBindingId) {
      await serializeStateWrite(async () => {
        const state = await repo.readState();
        const latest = state.bots[botId];
        if (latest && !latest.privateBindingId) {
          state.bots[botId] = { ...latest, privateBindingId: randomUUID() };
          await repo.writeState(state);
        }
      });
      context = (await repo.readState()).bots[botId];
    }
    const signature = valid
      ? JSON.stringify([
          context?.privateBindingId,
          bot?.provider,
          recipient,
          context?.activeTaskId,
          context?.workspacePath,
          context?.workspaceIdentity,
        ])
      : "";
    const existing = privateWatches.get(botId);
    if (existing && existing.signature !== signature) {
      streamSubscriptions.get(existing.key)?.dispose();
      streamSubscriptions.delete(existing.key);
      privateWatches.delete(botId);
      failedPrivateDeliveries.delete(botId);
      const runtime = runtimeByBotId.get(botId);
      if (runtime)
        setRuntimeStatus({ ...runtime, deliveryRetryId: undefined, deliveryError: undefined });
    }
    if (!valid || !bot || !context || !signature || privateWatches.has(botId)) return;
    if (!(await isRemoteWorkspaceConnected(context))) return;
    const taskService = await resolveZCodeTaskServiceForContext(context);
    const deleted = await taskService.listDeletedTaskIds?.({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    if (deleted?.includes(context.activeTaskId!)) return;
    // 只读取权威快照以冷恢复，不提交输入，也不回放快照中的历史正文。
    await taskService.getTaskSnapshot({
      taskId: context.activeTaskId!,
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      clientMode: "desktop-continuous",
    });
    if (shutdownPromise) return;
    const actor: BotActor = {
      botId,
      provider: bot.provider,
      providerUserId: recipient!,
      chatType: "private",
    };
    const key = taskStreamKey(context, actor);
    await watchTaskStream(bot, actor, context, bot);
    privateWatches.set(botId, { signature, key });
  }

  async function capturePrivateContextToken(message: BotInboundMessage): Promise<void> {
    if (message.actor.provider !== "weixin" || message.actor.chatType !== "private") return;
    const bot = findAuthorizedBot(await repo.readConfig(), message.actor);
    if (!bot || bot.id !== message.botId) return;
    const context = await readContext(message.actor, bot);
    if (!context) return;
    // iLink 的 config.providerUserId 是机器人身份，不能把它当成出站接收人。
    await serializeStateWrite(async () => {
      const state = await repo.readState();
      const latest = state.bots[bot.id];
      if (!latest) return;
      if (latest.privateRecipientId !== message.actor.providerUserId) {
        state.bots[bot.id] = {
          ...latest,
          privateRecipientId: message.actor.providerUserId,
          privateBindingId: randomUUID(),
          pendingPermissionOptions: undefined,
        };
        await repo.writeState(state);
      }
    });
    if (message.actor.providerContextToken)
      await deps.credentialService.save(
        weixinContextKey(bot, message.actor.providerUserId),
        message.actor.providerContextToken,
      );
    await reconcilePrivateSynchronization(bot.id);
  }

  function stopGroupSynchronization(context: BotContextState): void {
    if (!context.group || !context.activeTaskId) return;
    const key = taskStreamKey(context);
    streamSubscriptions.get(key)?.dispose();
    streamSubscriptions.delete(key);
  }

  async function restoreGroupSynchronization(context: BotContextState): Promise<void> {
    if (!context.group?.enabled || !context.activeTaskId || shutdownPromise) return;
    const bot = findBot(await repo.readConfig(), context.botId);
    if (
      !bot?.enabled ||
      !isFeishuBotProvider(bot.provider) ||
      bot.providerUserId !== context.group.ownerId
    )
      return;
    // 恢复仅订阅后续事件；远端断开时不建立新连接，也不重放已接收输入。
    if (!(await isRemoteWorkspaceConnected(context))) return;
    await watchTaskStream(
      bot,
      {
        botId: bot.id,
        provider: bot.provider,
        chatType: "group",
        chatId: context.group.chatId,
        threadId: context.group.threadId,
        rootMessageId: context.group.rootMessageId,
        providerUserId: context.group.ownerId,
      },
      context,
      { ...bot, currentOptions: context.group.currentOptions, replyMode: "summary_changes" },
    );
  }

  async function handleGroupActivation(
    message: BotInboundMessage,
    enabled: boolean,
  ): Promise<BotOutboundMessage[]> {
    const locale = await readMessageLocale();
    const config = await repo.readConfig();
    const bot = findBot(config, message.botId);
    if (
      !bot?.enabled ||
      !isFeishuBotProvider(bot.provider) ||
      message.actor.chatType !== "group" ||
      !message.actor.chatId
    ) {
      return [createOutbound(message.actor, msg(locale, "privateChatOnly"))];
    }
    if (bot.providerUserId !== message.actor.providerUserId) {
      return [
        {
          ...administratorReply(
            message.actor,
            bot,
            "owner-command",
            createOutbound(message.actor, msg(locale, "groupOwnerOnly")),
          ),
          callbackToastOnly: true,
        },
      ];
    }
    // 群启用不等于平台授权；首次与再次启用都提供同一权限入口。
    const activationValues = {
      permissionsUrl:
        bot.provider === "lark" ? "https://open.larksuite.com/app" : "https://open.feishu.cn/app",
    };
    const key = getBotConversationKey({
      ...message.actor,
      threadId: undefined,
      conversationThreadId: undefined,
    });
    const existing = (await repo.readState()).bots[key];
    if (existing?.group?.ownerId === bot.providerUserId) {
      if (existing.group.enabled !== enabled) {
        stopGroupSynchronization(existing);
        const updated = {
          ...existing,
          group: { ...existing.group, enabled, authorizationId: randomUUID() },
        };
        await writeContext(updated, true);
        if (!enabled) await cancelGroupTopicInputs(message.actor);
        if (enabled) {
          for (const candidate of Object.values((await repo.readState()).bots)) {
            if (candidate.botId === bot.id && candidate.group?.chatId === message.actor.chatId)
              await restoreGroupSynchronization(candidate);
          }
        }
      }
      return [
        createOutbound(
          message.actor,
          msg(locale, enabled ? "groupEnabled" : "groupDisabled", activationValues),
        ),
      ];
    }
    if (!enabled) return [createOutbound(message.actor, msg(locale, "groupDisabled"))];
    const privateContext = await readContext(
      { ...message.actor, chatType: "private", chatId: undefined },
      bot,
    );
    if (!privateContext)
      return [
        administratorReply(
          message.actor,
          bot,
          "workspace",
          createOutbound(message.actor, msg(locale, "noWorkspaceAllowed")),
        ),
      ];
    const inherited = await buildActiveTaskDraftOptions(privateContext);
    const info = await providers[bot.provider]?.getGroupInfo?.(bot, message.actor.chatId);
    const context: BotContextState = {
      botId: bot.id,
      workspacePath: privateContext.workspacePath,
      workspaceIdentity: privateContext.workspaceIdentity,
      workspaceId: privateContext.workspaceId,
      mode: "draft",
      activeTaskId: null,
      updatedAt: Date.now(),
      draftOptions: { ...inherited, mode: "default" },
      group: {
        chatId: message.actor.chatId,
        chatMode: info?.chatMode,
        name: info?.name ?? message.actor.chatId,
        ownerId: bot.providerUserId!,
        enabled: true,
        authorizationId: randomUUID(),
        taskIds: [],
        currentOptions: {
          // 模型重构后需继承完整选择，旧 model/thoughtLevel 字段已不再持久化。
          modelSelection: bot.currentOptions.modelSelection,
          mode: "default",
        },
      },
    };
    await writeContext(context, true);
    return [createOutbound(message.actor, msg(locale, "groupEnabled", activationValues))];
  }

  async function handleGroupHistory(
    message: BotInboundMessage,
    enabled?: boolean,
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "workspace");
    if (!auth.ok) return auth.reply;
    if (!auth.context.group)
      return [
        createOutbound(
          message.actor,
          auth.locale === "en-US"
            ? "Topic history is configured in a group."
            : "请在群里配置话题历史读取。",
        ),
      ];
    const key = getBotConversationKey({
      ...message.actor,
      threadId: undefined,
      conversationThreadId: undefined,
    });
    let active = false;
    await serializeStateWrite(async () => {
      const state = await repo.readState();
      const parent = state.bots[key];
      if (!parent?.group?.enabled || parent.group.ownerId !== message.actor.providerUserId)
        throw new Error("Group authorization changed");
      if (enabled !== undefined) {
        parent.group.historyEnabled = enabled;
        await repo.writeState(state);
      }
      if (enabled !== undefined) {
        const key = JSON.stringify([message.botId, parent.group.chatId]);
        groupHistoryEpoch.set(key, (groupHistoryEpoch.get(key) ?? 0) + 1);
      }
      active = parent.group.historyEnabled !== false;
    });
    if (enabled === false) await cancelGroupTopicInputs(message.actor);
    return [
      createOutbound(
        message.actor,
        auth.locale === "en-US"
          ? active
            ? "Topic history enabled. The next topic input reconciles discussion history."
            : "Topic history is off. Topic input is paused."
          : active
            ? "已开启话题历史读取。下次话题输入会补齐讨论历史。"
            : "话题历史读取已关闭，话题输入已暂停。",
      ),
    ];
  }

  async function writeDraftContext(
    context: BotContextState,
    draftOptions?: BotDraftOptions,
  ): Promise<BotContextState> {
    // Bugfix: 新建草稿状态以前散落在 /new 和 /workspace 分支里，各自手写 activeTaskId=null。
    // workspace 切换后如果还带着旧 task/pending permission，Telegram 权限按钮会命中错误上下文。
    // 这里把“进入新任务草稿”的服务端状态变更收口到同一个 helper，避免跨 workspace 复用旧任务状态。
    const draftContext: BotContextState = {
      ...context,
      mode: "draft",
      activeTaskId: null,
      draftOptions,
      pendingPermissionOptions: undefined,
      pendingElicitation: undefined,
    };
    if (context.group) {
      const prefix = `${context.botId}::`;
      for (const key of pendingSelectionsByContext.keys()) {
        if (key.startsWith(prefix) && key.includes(`::${context.group.chatId}::`)) {
          pendingSelectionsByContext.delete(key);
          pendingTaskSelectionsByContext.delete(key);
          pendingWorkspaceSelectionsByContext.delete(key);
        }
      }
    } else clearPrivatePendingSelectionsForBot(context.botId);
    await writeContext(draftContext);
    stopGroupSynchronization(context);
    return draftContext;
  }

  async function handleWeixinFirstActivation(
    message: BotInboundMessage,
    command: BotCommand,
  ): Promise<BotOutboundMessage[] | null> {
    if (message.actor.provider !== "weixin" || command.type !== "message") {
      return null;
    }
    const state = await repo.readState();
    const existing = state.bots[message.botId];
    if (
      existing?.weixinActivatedAt ||
      existing?.draftOptions ||
      existing?.activeTaskId ||
      existing?.pendingPermissionOptions ||
      existing?.pendingElicitation
    ) {
      return null;
    }
    const auth = await withAuthorizedContext(message, "help");
    if (!auth.ok) {
      return auth.reply;
    }
    if (auth.context.weixinActivatedAt) {
      return null;
    }
    // Bugfix: 微信扫码登录只返回 bot token/id，不返回可投递的用户 id。
    // 第一条微信入站消息用于建立会话目标，因此只回激活说明，不把“你好”这类激活文本误当成任务 prompt。
    await writeContext({
      ...auth.context,
      weixinActivatedAt: Date.now(),
    });
    return [
      createOutbound(
        message.actor,
        [msg(auth.locale, "weixinActivatedWelcome"), buildHelpText(auth.locale, auth.bot)].join(
          "\n\n",
        ),
      ),
    ];
  }

  const adminAttention = createGroupAdminAttention();

  function administratorReply(
    actor: BotActor,
    bot: Pick<BotConfig, "providerUserId">,
    reason: string,
    reply: BotOutboundMessage,
  ): BotOutboundMessage {
    if (actor.chatType !== "group") return reply;
    const mentionedUserIds = adminAttention.mention(actor, bot.providerUserId, reason);
    return { ...reply, mentionedUserIds, administratorAttention: !!mentionedUserIds?.length };
  }

  function administratorErrorReply(
    actor: BotActor,
    bot: BotConfig | null | undefined,
    error: unknown,
    reply: BotOutboundMessage,
  ): BotOutboundMessage {
    if (!bot || actor.chatType !== "group" || !(error instanceof BotAdminRequiredError))
      return reply;
    const hint =
      error.reason === "model"
        ? cachedLocale === "en-US"
          ? "Please check this conversation's model configuration."
          : "请机器人管理员检查当前会话的模型配置。"
        : undefined;
    return administratorReply(
      actor,
      bot,
      error.reason,
      hint ? { ...reply, text: `${reply.text}\n\n${hint}` } : reply,
    );
  }

  async function readMessageLocale(): Promise<Locale | undefined> {
    const settings = await deps.settingService?.get().catch(() => null);
    cachedLocale = settings?.locale ?? cachedLocale;
    return cachedLocale;
  }

  function isSessionExpiredError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /\bSession (not found|is not active):/i.test(message);
  }

  function formatUserFacingBotError(error: unknown, locale: Locale | undefined): string {
    // Bugfix: 旧 bot 消息或脏 task index 会让协议层抛出 Session not found。
    // 直接把 session id 发给用户不可操作；这里保留日志原文，只引导用户新建任务恢复。
    if (isSessionExpiredError(error)) {
      return msg(locale, "sessionExpiredNewTaskHint");
    }
    return error instanceof Error ? error.message : String(error);
  }

  function requiresRemoteWorkspaceRuntime(requestedCommand: BotAuthorizedCommand): boolean {
    return (
      requestedCommand !== "help" &&
      requestedCommand !== "status" &&
      requestedCommand !== "workspace" &&
      requestedCommand !== "reconnect" &&
      requestedCommand !== "reply"
    );
  }

  async function isRemoteWorkspaceConnected(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
  ): Promise<boolean> {
    if (!context.workspaceIdentity) {
      return true;
    }
    if (!deps.remoteWorkspaceService) {
      // Bugfix: 远端 workspace 没有注入重连服务时，不能默认当作已连接。
      // 否则 Bot 会继续使用缓存模型创建 task，最终在远端 API 层才暴露“模型不存在”等误导性错误。
      return false;
    }
    return deps.remoteWorkspaceService
      .isConnected({
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      })
      .catch(() => false);
  }

  async function reconnectRemoteWorkspaceForBot(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
  ): Promise<BotRemoteWorkspaceReconnectResult> {
    if (!context.workspaceIdentity) {
      return { ok: true };
    }
    if (!deps.remoteWorkspaceService) {
      return {
        ok: false,
        message: "remote reconnect service unavailable",
      };
    }
    return deps.remoteWorkspaceService.ensureConnected({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
  }

  async function resolveZCodeTaskServiceForContext(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
  ): Promise<IZCodeTaskService> {
    if (!context.workspaceIdentity) {
      return deps.zcodeTaskService;
    }
    const remoteZCodeTaskService = await deps.remoteWorkspaceService?.getZCodeTaskService?.({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    if (remoteZCodeTaskService) {
      return remoteZCodeTaskService;
    }
    // Bugfix: 远端 workspace 的 bot 请求不能缺 runtime 时静默走本地 zcodeTaskService。
    // 否则 /root 这类远端路径会在 macOS/Windows 本地 host 创建任务，模型和文件系统都错位。
    throw new BotAdminRequiredError(
      "remote",
      `当前远端项目 ${context.workspacePath} runtime 不可用，请发送 **/重连** 后重试。`,
    );
  }

  async function resolveModelSelectionServiceForContext(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
  ): Promise<Pick<IModelSelectionService, "getView">> {
    if (!context.workspaceIdentity) return deps.modelSelectionService;
    const service = await deps.remoteWorkspaceService?.getModelSelectionService?.({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    if (service) return service;
    throw new BotAdminRequiredError(
      "remote",
      `当前远端项目 ${context.workspacePath} runtime 不可用，请发送 **/重连** 后重试。`,
    );
  }

  async function blockDisconnectedRemoteWorkspace(params: {
    message: BotInboundMessage;
    context: BotContextState;
    locale: Locale | undefined;
    requestedCommand: BotAuthorizedCommand;
  }): Promise<BotOutboundMessage[] | null> {
    if (
      !params.context.workspaceIdentity ||
      !requiresRemoteWorkspaceRuntime(params.requestedCommand)
    ) {
      return null;
    }
    if (await isRemoteWorkspaceConnected(params.context)) {
      adminAttention.clear(params.message.actor, params.context.group?.ownerId, "remote");
      return null;
    }
    // Bugfix: 普通消息、配置修改和权限响应不应该隐式改变远端连接状态。
    // 远端恢复只允许显式 /reconnect 触发，避免同一条消息有时执行、有时只是在后台打开连接。
    return [
      administratorReply(
        params.message.actor,
        { providerUserId: params.context.group?.ownerId },
        "remote",
        createOutbound(
          params.message.actor,
          msg(params.locale, "remoteDisconnected", {
            workspacePath: params.context.workspacePath,
          }),
        ),
      ),
    ];
  }

  function clearCandidateCaches(): void {
    cachedWorkspaceRefsByKey.clear();
  }

  async function listUserConfigOptions(
    _params: BotUserConfigOptionsParams,
  ): Promise<ZCodeConfigOption[]> {
    return [];
  }
  async function ensureBotStorageMigrated(): Promise<void> {
    // 单向导入已收口到 Repo；这里只等待初始化，不再读取旧模型字段或重写当前状态。
    if (!botStorageMigrationPromise) {
      botStorageMigrationPromise = Promise.all([repo.readConfig(), repo.readState()])
        .then(() => undefined)
        .catch((error: unknown) => {
          botStorageMigrationPromise = null;
          throw error;
        });
    }
    await botStorageMigrationPromise;
  }

  async function listActiveTaskConfigOptions(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    taskId: string,
  ): Promise<ZCodeConfigOption[]> {
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    return zcodeTaskService.getTaskConfigOptions({ taskId });
  }

  async function readModelSelectionView(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    selection?: ModelSelection,
  ): Promise<ModelSelectionView | null> {
    const service = await resolveModelSelectionServiceForContext(context).catch(() => null);
    if (!service) return null;
    return service.getView
      .call(service, selection ? { selection } : undefined)
      .catch((error: unknown) => {
        botsLogger.warn(
          undefined,
          `read model selection view for bot model display failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
  }

  async function readStatusModelLabel(
    model: string | undefined,
    context: BotContextState,
    view?: ModelSelectionView | null,
  ): Promise<string> {
    if (!model) return "-";
    const parts = readModelLabelParts(model);
    if (!parts) return model;
    // 仅用目标工作区的候选显示供应商名称，远端不可用时不借本地目录补选。
    return formatStatusModelLabel(
      model,
      parts,
      view === undefined ? await readModelSelectionView(context) : view,
    );
  }

  function resolveSupportedDraftMode(
    options: readonly ZCodeConfigOption[],
    mode: string | undefined,
    provider: ZCodeProvider,
  ): string | undefined {
    if (!mode) {
      return undefined;
    }
    return resolveProviderModeIdFromConfigOptions({
      configOptions: options,
      modeId: mode,
      provider,
    })
      ? mode
      : undefined;
  }

  function normalizeBotDraftOptions(draftOptions: BotDraftOptions): BotDraftOptions {
    // Bugfix: bot-state 里可能还残留旧三方 CLI 草稿 provider。
    // 如果直接复用，/new 后首条消息会重新创建第三方 runtime，绕过 ZCode Agent 单一事实源。
    return {
      ...draftOptions,
      provider: normalizeAgentProviderToZCodeAgent(draftOptions.provider),
    };
  }

  async function buildInitializedDraftOptions(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "group">,
  ): Promise<BotDraftOptions> {
    if (context.workspaceIdentity && !(await isRemoteWorkspaceConnected(context))) {
      // Bugfix: 远端断连时初始化草稿也不能偷偷申请远端 ZCode Agent runtime。
      // 只有 /reconnect 能恢复连接；草稿先保留最小默认值，重连成功后再刷新。
      return { provider: ZCODE_AGENT_PROVIDER };
    }
    return {
      provider: ZCODE_AGENT_PROVIDER,
      mode: context.group ? "default" : BOT_FORCED_MODE,
    };
  }

  async function buildActiveTaskDraftOptions(context: BotContextState): Promise<BotDraftOptions> {
    const activeTask = await readContextActiveTaskMeta(context);
    if (!context.activeTaskId || !activeTask?.provider) {
      return context.draftOptions
        ? normalizeBotDraftOptions(context.draftOptions)
        : buildInitializedDraftOptions(context);
    }
    const configOptions = await listActiveTaskConfigOptions(context, context.activeTaskId).catch(
      () => [],
    );
    const resolvedProvider = normalizeAgentProviderToZCodeAgent(activeTask.provider);
    const forcedMode = resolveSupportedDraftMode(
      configOptions,
      context.group ? "default" : BOT_FORCED_MODE,
      resolvedProvider,
    );
    // 继承的是领域选择，不是菜单显示值；显示值中的 $max 曾被误存为 modelId。
    // 由同一工作区的任务服务读取真实选择，保留 Provider、模型和显式思考等级。
    const taskService = await resolveZCodeTaskServiceForContext(context);
    const modelSelection = await taskService.getTaskModelSelection({
      taskId: context.activeTaskId,
    });
    return {
      provider: resolvedProvider,
      ...(modelSelection ? { modelSelection } : {}),
      ...(forcedMode ? { mode: forcedMode } : {}),
    };
  }

  async function ensureDraftOptions(context: BotContextState): Promise<BotDraftOptions> {
    if (context.draftOptions) {
      const normalizedDraftOptions = normalizeBotDraftOptions(context.draftOptions);
      if (normalizedDraftOptions.provider !== context.draftOptions.provider) {
        await writeContext({ ...context, draftOptions: normalizedDraftOptions });
      }
      return normalizedDraftOptions;
    }
    const draftOptions = await buildInitializedDraftOptions(context);
    await writeContext({ ...context, draftOptions });
    return draftOptions;
  }

  async function writeDraftOptions(
    context: BotContextState,
    draftOptions: BotDraftOptions,
  ): Promise<BotContextState> {
    const normalizedDraftOptions = normalizeBotDraftOptions(draftOptions);
    const nextContext: BotContextState = {
      ...context,
      mode: "draft",
      activeTaskId: null,
      draftOptions: normalizedDraftOptions,
    };
    await writeContext(nextContext);
    return nextContext;
  }

  async function applyDraftConfigOptions(
    context: BotContextState,
    taskId: string,
    traceId: string,
  ): Promise<void> {
    const draftOptions = context.draftOptions;
    if (!draftOptions) {
      return;
    }
    // Bugfix: workspace configOptions 描述的是切换前的工作区模型，不能用来校验新 task 的配置。
    // 例如 GLM 的 enabled 会被误下发给刚切换到的其他 provider 模型，导致首条微信消息回调失败。
    const configOptions = await listActiveTaskConfigOptions(context, taskId);
    const modeOption = configOptions.find(
      (option) => option.category === "mode" && option.type === "select",
    );
    const forcedDraftMode = resolveSupportedDraftMode(
      configOptions,
      context.group ? (draftOptions.mode ?? "default") : BOT_FORCED_MODE,
      draftOptions.provider,
    );
    if ((modeOption?.id && forcedDraftMode) || context.group) {
      const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
      await zcodeTaskService.setMode({
        taskId,
        mode: (forcedDraftMode ?? "default") as ZCodeTaskMode,
      });
    } else if (modeOption?.id) {
      // 任务未提供 yolo 时保持自身默认模式。
      botsLogger.debug(
        traceId,
        `skip forced yolo mode unsupported provider=${draftOptions.provider}`,
      );
    }
  }

  function getActorContextKey(actor: BotActor): string {
    return [
      actor.botId,
      actor.provider,
      actor.chatId?.trim() || actor.providerUserId,
      ...(actor.threadId ? [actor.threadId] : []),
      ...(actor.chatType === "group" ? [actor.providerUserId] : []),
    ].join("::");
  }

  function clearPrivatePendingSelectionsForBot(botId: string): void {
    // 私聊新建不能清掉群成员的菜单；群 key 额外包含发送者这一段。
    const matchesBot = (contextKey: string): boolean =>
      contextKey === botId ||
      (contextKey.startsWith(`${botId}::`) &&
        contextKey.slice(botId.length + 2).split("::").length === 2);
    for (const selections of [
      pendingSelectionsByContext,
      pendingTaskSelectionsByContext,
      pendingWorkspaceSelectionsByContext,
    ]) {
      for (const key of selections.keys()) {
        if (matchesBot(key)) selections.delete(key);
      }
    }
  }

  function resolvePendingSelectionOption(
    actor: BotActor,
    action: SelectionPrompt["action"],
    value: string,
  ): SelectionPrompt["options"][number] | null {
    const actorContextKey = getActorContextKey(actor);
    const selection = pendingSelectionsByContext.get(actorContextKey);
    if (selection?.action !== action) {
      return null;
    }
    const option = resolveOptionByValue(selection.options, value);
    if (option) {
      pendingSelectionsByContext.delete(actorContextKey);
    }
    return option;
  }

  function clearPendingSelection(actor: BotActor): void {
    const actorContextKey = getActorContextKey(actor);
    pendingSelectionsByContext.delete(actorContextKey);
    pendingTaskSelectionsByContext.delete(actorContextKey);
    pendingWorkspaceSelectionsByContext.delete(actorContextKey);
  }

  function resolvePendingSelectionCommand(actor: BotActor, value: string): BotCommand | null {
    const actorContextKey = getActorContextKey(actor);
    const selection = pendingSelectionsByContext.get(actorContextKey);
    if (!selection) {
      return null;
    }
    // 只有微信用数字承接菜单；其他渠道的普通聊天不能隐式触发选择。
    const command = actor.provider === "weixin" ? parseNumberedSelection(selection, value) : null;
    // 权限提交失败后仍须让微信按原序号重试，不能把重投的数字当成新输入。
    if (!command) clearPendingSelection(actor);
    else if (command.type !== "permission.respond")
      pendingSelectionsByContext.delete(actorContextKey);
    return command;
  }

  function shouldUseTransientInteractionCard(bot: BotConfig, user: BotConfig): boolean {
    const adapter = providers[bot.provider];
    return (
      isFeishuBotProvider(bot.provider) &&
      normalizeBotReplyGranularity(bot.provider, user.replyMode) === "streaming_card" &&
      Boolean(adapter?.createTransientInteractionCard) &&
      Boolean(adapter?.updateTransientInteractionCard)
    );
  }

  async function upsertTransientInteractionCard(
    bot: BotConfig,
    actor: BotActor,
    taskId: string,
    message: BotOutboundMessage,
  ): Promise<void> {
    const adapter = providers[bot.provider];
    const key = getActorContextKey(actor);
    const existing = transientInteractionCards.get(key);
    if (existing) {
      // 修复原因：交互推进时 POST 新卡再 DELETE 旧卡会显示撤回痕迹。
      // callback token 更新失败后的降级路径也只能 PATCH 原 message_id，保持单卡身份稳定。
      await adapter?.updateTransientInteractionCard?.(existing.bot, existing.handle, message);
      return;
    }
    const handle = await adapter?.createTransientInteractionCard?.(bot, message);
    if (!handle) {
      return;
    }
    transientInteractionCards.set(key, { bot, taskId, handle });
  }

  async function finalizeTransientInteractionCard(
    actor: BotActor,
    fallback: BotOutboundMessage,
  ): Promise<boolean> {
    const key = getActorContextKey(actor);
    const existing = transientInteractionCards.get(key);
    if (!existing) {
      return false;
    }
    const adapter = providers[existing.bot.provider];
    try {
      // 修复原因：交互完成后撤回卡片会让问答和计划从聊天历史消失，用户无法回看
      // 决策上下文。终态只更新为无控件卡片并释放运行时句柄，后续交互会创建新卡。
      await adapter?.updateTransientInteractionCard?.(existing.bot, existing.handle, fallback);
    } catch (error) {
      botsLogger.warn(
        undefined,
        `finalize interaction card failed bot=${existing.bot.id} task=${existing.taskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      transientInteractionCards.delete(key);
    }
    return true;
  }

  function buildInboundDeliveryKey(message: BotInboundMessage): string | null {
    const providerMessageId = message.actor.providerMessageId?.trim();
    if (!providerMessageId) {
      return null;
    }
    return [
      message.actor.botId,
      message.actor.provider,
      message.actor.chatId ?? message.actor.providerUserId,
      providerMessageId,
    ].join("::");
  }

  function releaseInboundDelivery(message: BotInboundMessage): void {
    const deliveryKey = buildInboundDeliveryKey(message);
    if (deliveryKey) {
      recentInboundDeliveryAtByKey.delete(deliveryKey);
    }
  }

  async function enqueueInboundProcessing<T>(
    actor: BotActor,
    task: () => Promise<T>,
    control = false,
  ): Promise<T> {
    // 控制请求独立串行，不能被等待附件或 admission 的普通输入挡住。
    const actorContextKey = `${getBotConversationKey(actor)}${control ? ":control" : ""}`;
    const previous = inboundProcessingQueuesByContext.get(actorContextKey) ?? Promise.resolve();
    let releaseQueue = (): void => undefined;
    const current = previous
      .catch(() => undefined)
      .then(
        () =>
          new Promise<void>((resolve) => {
            releaseQueue = resolve;
          }),
      );
    inboundProcessingQueuesByContext.set(actorContextKey, current);
    await previous.catch(() => undefined);
    try {
      // Bugfix: 同一个用户可能连续点击 AskUserQuestion 按钮或快速回复多条消息。
      // 这里按 actor 串行化入站处理，避免两个并发请求同时读取同一个 pendingElicitation 并重复 respondElicitation。
      return await task();
    } finally {
      releaseQueue();
      if (inboundProcessingQueuesByContext.get(actorContextKey) === current) {
        inboundProcessingQueuesByContext.delete(actorContextKey);
      }
    }
  }

  // 外部回调和 /reconnect 都按平台消息去重，但重连还可直接从 RPC 发起，且不随回复失败撤销。
  function markInboundDelivery(
    message: BotInboundMessage,
    deliveries: Map<string, number>,
    now: number,
  ): boolean {
    for (const [key, at] of deliveries) {
      if (now - at >= BOT_INBOUND_DELIVERY_DEDUPE_TTL_MS) deliveries.delete(key);
    }
    const key = buildInboundDeliveryKey(message);
    if (!key) return true;
    if (deliveries.has(key)) return false;
    deliveries.set(key, now);
    return true;
  }

  function typingTarget(actor: BotActor, providerUserId: string): BotTypingTarget {
    return {
      providerUserId,
      providerMessageId: actor.providerMessageId,
      providerContextToken: actor.providerContextToken,
    };
  }

  async function sendTyping(bot: BotConfig, actor: BotActor): Promise<void> {
    const adapter = providers[bot.provider];
    const targetId = actor.chatId ?? actor.providerUserId;
    if (!adapter?.sendTyping || !targetId) {
      return;
    }
    await adapter.sendTyping(bot, typingTarget(actor, targetId)).catch(() => undefined);
  }

  async function stopInboundTyping(bot: BotConfig, actor: BotActor): Promise<void> {
    const adapter = providers[bot.provider];
    const targetId = actor.chatId ?? actor.providerUserId;
    if (!adapter?.stopTyping || !targetId || !actor.providerMessageId) {
      return;
    }
    // 短命令清理自己的 reaction，已交给长任务维护的消息由 stopTyping 收尾。
    for (const { bot: owner, target } of typingTargets.values()) {
      if (owner.id === bot.id && target.providerMessageId === actor.providerMessageId) return;
    }
    await adapter.stopTyping(bot, typingTarget(actor, targetId)).catch(() => undefined);
  }

  function startTyping(bot: BotConfig, actor: BotActor, taskId: string): void {
    const adapter = providers[bot.provider];
    const targetId = actor.chatId ?? actor.providerUserId;
    if (!adapter || !targetId || typingTargets.has(taskId) || typingIntervals.has(taskId)) {
      return;
    }
    const target = typingTarget(actor, targetId);
    if (adapter.startTyping) {
      typingTargets.set(taskId, { bot, target });
      void adapter.startTyping(bot, target).catch(() => undefined);
      return;
    }
    if (adapter.sendTyping) {
      void adapter.sendTyping(bot, target).catch(() => undefined);
      typingIntervals.set(
        taskId,
        setInterval(() => {
          void adapter.sendTyping?.(bot, target).catch(() => undefined);
        }, BOT_TYPING_INTERVAL_MS),
      );
    }
  }

  function stopTyping(taskId: string): void {
    const activeTyping = typingTargets.get(taskId);
    if (activeTyping) {
      typingTargets.delete(taskId);
      const adapter = providers[activeTyping.bot.provider];
      void adapter?.stopTyping?.(activeTyping.bot, activeTyping.target).catch(() => undefined);
    }
    const intervalId = typingIntervals.get(taskId);
    if (!intervalId) {
      return;
    }
    clearInterval(intervalId);
    typingIntervals.delete(taskId);
  }

  function updateLiveStatusProgress(key: string, event: ZCodeStreamEvent): void {
    if (event.type === "agent_message_chunk" || event.type === "agent_thought_chunk") {
      const text = normalizeStatusProgressText(event.content);
      if (!text) {
        return;
      }
      const kind = event.type === "agent_message_chunk" ? "message" : "thought";
      const previous = liveStatusProgressByStream.get(key);
      liveStatusProgressByStream.set(key, {
        kind,
        text: truncateLiveStatusProgressText(
          previous?.kind === kind ? `${previous.text}${text}` : text,
        ),
      });
      return;
    }
    if (event.type === "tool_call" || event.type === "tool_call_update") {
      const text = formatStatusStreamToolProgress(event);
      if (text) {
        liveStatusProgressByStream.set(key, { kind: "tool", text });
      }
    }
  }

  async function broadcastTaskListChange(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    taskId: string,
    event: BotTaskBroadcastPayload["event"],
    extras: Partial<
      Pick<
        BotTaskBroadcastPayload,
        | "task"
        | "provider"
        | "configOptions"
        | "prompt"
        | "permissionRequest"
        | "elicitationRequest"
        | "requestId"
        | "error"
      >
    > = {},
  ): Promise<void> {
    await deps.broadcastService
      ?.send({
        channel: BOT_TASK_BROADCAST_CHANNEL,
        payload: {
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
          taskId,
          event,
          updatedAt: Date.now(),
          ...extras,
        },
      })
      .catch(() => undefined);
  }

  async function broadcastTaskStreamEvent(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    event: ZCodeStreamEvent,
  ): Promise<void> {
    const payload: BotTaskStreamBroadcastPayload = {
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
      taskId: event.taskId,
      event,
      updatedAt: Date.now(),
    };
    await deps.broadcastService
      ?.send({
        channel: BOT_TASK_STREAM_BROADCAST_CHANNEL,
        payload,
      })
      .catch(() => undefined);
  }

  async function listWorkspaceRefs(
    params: BotListWorkspaceRefsParams = {},
  ): Promise<BotWorkspaceRef[]> {
    const cacheKey = params.currentWorkspace
      ? getWorkspaceKey(
          params.currentWorkspace.workspacePath,
          params.currentWorkspace.workspaceIdentity,
        )
      : "__default__";
    const nowMs = Date.now();
    const cached = cachedWorkspaceRefsByKey.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }
    const workspaceByKey = new Map<string, BotWorkspaceRef>();
    if (params.currentWorkspace) {
      workspaceByKey.set(
        getWorkspaceKey(
          params.currentWorkspace.workspacePath,
          params.currentWorkspace.workspaceIdentity,
        ),
        params.currentWorkspace,
      );
    }

    const settings = await deps.settingService?.get().catch(() => null);
    for (const entry of settings?.lastWorkspaceSession ?? []) {
      const workspace = createWorkspaceRef(
        entry.workspacePath,
        entry.kind === "remote" ? entry.workspaceIdentity : undefined,
      );
      workspaceByKey.set(
        getWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity),
        workspace,
      );
    }

    const value = [...workspaceByKey.values()];
    cachedWorkspaceRefsByKey.set(cacheKey, {
      expiresAt: nowMs + BOT_WORKSPACE_REFS_CACHE_TTL_MS,
      value,
    });
    return value;
  }

  function resolveCanonicalContextWorkspace(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity" | "workspaceId">,
    workspaces: readonly BotWorkspaceRef[],
  ): BotWorkspaceRef | null {
    const currentWorkspaceKey = getWorkspaceKey(context.workspacePath, context.workspaceIdentity);
    const exactWorkspace = workspaces.find(
      (workspace) =>
        getWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity) ===
        currentWorkspaceKey,
    );
    if (exactWorkspace) {
      return exactWorkspace;
    }
    if (context.workspaceId) {
      const workspaceById = workspaces.find((workspace) => workspace.id === context.workspaceId);
      if (workspaceById) {
        return workspaceById;
      }
    }
    // Bugfix: path-only 旧状态只能靠 path 候选回填 remote identity。
    // 这里只在同 path 候选唯一时才升级，避免把两个不同 remote workspace 错绑到同一身份。
    // 已经带 workspaceIdentity 的远端 context 不能被同路径本地候选降级，否则 /workspace 会丢失远端项。
    if (context.workspaceIdentity) {
      return null;
    }
    const samePathWorkspaces = workspaces.filter(
      (workspace) => workspace.workspacePath === context.workspacePath,
    );
    return samePathWorkspaces.length === 1 ? samePathWorkspaces[0]! : null;
  }

  async function normalizeBotWorkspaceConfig(
    config: BotsConfigFile,
    bot: BotConfig,
    currentWorkspace?: BotWorkspaceRef,
  ): Promise<{
    config: BotsConfigFile;
    bot: BotConfig;
    user: BotConfig;
    workspaces: BotWorkspaceRef[];
  }> {
    const workspaces = await listWorkspaceRefs({ currentWorkspace });
    const nextAllowedWorkspaces = normalizeConfiguredAllowedWorkspaces(
      bot.allowedWorkspaces,
      workspaces,
    );
    const sameScope = (ids: string[]) =>
      ids.length === bot.allowedWorkspaces.length &&
      ids.every((id, index) => id === bot.allowedWorkspaces[index]);
    if (sameScope(nextAllowedWorkspaces)) return { config, bot, user: bot, workspaces };
    // 旧 path-only 授权按当前候选迁移。读取候选期间若已换绑或改授权，不得覆盖管理窗口的保存。
    const nextConfig = await writeBotConfig((current) => {
      const latest = findBot(current, bot.id);
      if (
        !latest ||
        latest.provider !== bot.provider ||
        latest.providerUserId !== bot.providerUserId ||
        !sameScope(latest.allowedWorkspaces)
      )
        return current;
      return {
        ...current,
        bots: current.bots.map((item) =>
          item === latest ? { ...item, allowedWorkspaces: nextAllowedWorkspaces } : item,
        ),
      };
    });
    const nextBot = findBot(nextConfig, bot.id);
    if (
      !nextBot?.enabled ||
      nextBot.provider !== bot.provider ||
      nextBot.providerUserId !== bot.providerUserId
    )
      throw new Error(msg(cachedLocale, "botDisabled"));
    return { config: nextConfig, bot: nextBot, user: nextBot, workspaces };
  }

  async function readTaskMeta(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    taskId: string,
  ): Promise<ZCodeTaskMeta | null> {
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    const tasks = await zcodeTaskService.listTasks({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    return tasks.find((task) => task.taskId === taskId) ?? null;
  }

  async function listContextTaskSelectionEntries(
    context: BotContextState,
    user: BotConfig,
  ): Promise<BotTaskSelectionEntry[]> {
    const currentWorkspace = createWorkspaceRef(context.workspacePath, context.workspaceIdentity);
    const currentWorkspaceKey = getWorkspaceKey(context.workspacePath, context.workspaceIdentity);
    const workspaceRefs = context.group
      ? [
          ...new Map(
            [
              currentWorkspace,
              ...Object.values(context.group.taskWorkspaces ?? {}).map((ref) =>
                createWorkspaceRef(ref.workspacePath, ref.workspaceIdentity),
              ),
            ].map((ref) => [getWorkspaceKey(ref.workspacePath, ref.workspaceIdentity), ref]),
          ).values(),
        ]
      : await listWorkspaceRefs({ currentWorkspace });
    const allowedWorkspaces = filterAllowedWorkspaces(workspaceRefs, user.allowedWorkspaces);
    const candidateWorkspaces = allowedWorkspaces.filter((workspace) => {
      if (context.group) return true;
      const workspaceKey = getWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity);
      return (
        workspaceKey === currentWorkspaceKey ||
        (!context.workspaceIdentity && workspace.workspacePath === context.workspacePath)
      );
    });
    const workspaces = candidateWorkspaces.length > 0 ? candidateWorkspaces : [currentWorkspace];
    const entries = (
      await Promise.all(
        workspaces.map(async (workspace) => {
          if (context.group && !(await isRemoteWorkspaceConnected(workspace))) return [];
          const zcodeTaskService = await resolveZCodeTaskServiceForContext(workspace);
          const tasks = await zcodeTaskService
            .listTasks({
              workspacePath: workspace.workspacePath,
              workspaceIdentity: workspace.workspaceIdentity,
            })
            .catch(() => []);
          return tasks.map((task) => ({
            task,
            workspacePath: workspace.workspacePath,
            workspaceIdentity: workspace.workspaceIdentity,
          }));
        }),
      )
    ).flat();
    const entryByKey = new Map<string, BotTaskSelectionEntry>();
    for (const entry of entries) {
      entryByKey.set(
        `${getWorkspaceKey(entry.workspacePath, entry.workspaceIdentity)}:${entry.task.taskId}`,
        entry,
      );
    }
    return [...entryByKey.values()].filter(
      (entry) => !context.group || context.group.taskIds.includes(entry.task.taskId),
    );
  }

  function resolvePendingEntry<T>(
    actor: BotActor,
    action: "task.set" | "workspace.set",
    value: string,
    selections: Map<string, Map<string, T>>,
  ): T | null {
    const entries = selections.get(getActorContextKey(actor));
    // 先按原始 ID 取展示时的工作区身份，再按菜单序号或标签解析。
    const direct = entries?.get(value.trim());
    if (direct) return direct;
    const option = resolvePendingSelectionOption(actor, action, value);
    return option ? (entries?.get(option.id) ?? null) : null;
  }

  function createCurrentWorkspaceRef(context: BotContextState): BotWorkspaceRef {
    return createWorkspaceRef(context.workspacePath, context.workspaceIdentity);
  }

  async function readContextActiveTaskMeta(
    context: BotContextState,
  ): Promise<ZCodeTaskMeta | null> {
    if (!context.activeTaskId) {
      return null;
    }
    const listedTask = await readTaskMeta(context, context.activeTaskId).catch(() => null);
    if (listedTask) {
      return listedTask;
    }
    return (
      (
        await (
          await resolveZCodeTaskServiceForContext(context)
        )
          .getTaskSnapshot({
            taskId: context.activeTaskId,
            workspacePath: context.workspacePath,
            workspaceIdentity: context.workspaceIdentity,
          })
          .catch(() => null)
      )?.meta ?? null
    );
  }

  async function readOptionTarget(
    message: BotInboundMessage,
    auth: {
      context: BotContextState;
      locale: Locale | undefined;
    },
  ): Promise<
    | {
        ok: true;
        kind: "task";
        taskId: string;
        task: ZCodeTaskMeta;
        configOptions: ZCodeConfigOption[];
      }
    | { ok: true; kind: "draft"; draft: BotDraftOptions }
    | { ok: false; reply: BotOutboundMessage[] }
  > {
    // 列表与提交都要先检查任务状态，运行中不留下不可用的菜单。
    const blockReason = await getContextTaskBlockReason(auth.context);
    if (blockReason) {
      return { ok: false, reply: [createOutbound(message.actor, msg(auth.locale, blockReason))] };
    }
    if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
      return { ok: true, kind: "draft", draft: await ensureDraftOptions(auth.context) };
    }
    const task = await readContextActiveTaskMeta(auth.context);
    if (!task) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))],
      };
    }
    const configOptions = await listActiveTaskConfigOptions(
      auth.context,
      auth.context.activeTaskId,
    );
    return {
      ok: true,
      kind: "task",
      taskId: auth.context.activeTaskId,
      task,
      configOptions,
    };
  }

  async function broadcastTaskConfigSync(params: {
    context: BotContextState;
    taskId: string;
    task?: ZCodeTaskMeta | null;
    provider?: ZCodeProvider;
    configOptions?: ZCodeConfigOption[];
  }): Promise<void> {
    await broadcastTaskListChange(params.context, params.taskId, "updated", {
      ...(params.task ? { task: params.task } : {}),
      ...(params.provider ? { provider: params.provider } : {}),
      ...(params.configOptions ? { configOptions: params.configOptions } : {}),
    });
  }

  function isTerminalTaskMeta(
    task: ZCodeTaskMeta | null,
    eventType: "task_complete" | "task_error",
  ): boolean {
    if (!task) {
      return false;
    }
    if (eventType === "task_error") {
      return task.status === "error";
    }
    return task.status === "completed";
  }

  async function readTerminalTaskMeta(
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
    taskId: string,
    eventType: "task_complete" | "task_error",
  ): Promise<ZCodeTaskMeta | null> {
    let latestTask = await readTaskMeta(context, taskId).catch(() => null);
    if (isTerminalTaskMeta(latestTask, eventType)) {
      return latestTask;
    }

    for (const retryDelayMs of BOT_TASK_META_RETRY_DELAYS_MS) {
      await delay(retryDelayMs);
      latestTask = await readTaskMeta(context, taskId).catch(() => latestTask);
      if (isTerminalTaskMeta(latestTask, eventType)) {
        return latestTask;
      }
    }

    return latestTask;
  }

  async function processProviderCallback(
    provider: BotProvider,
    payload: unknown,
  ): Promise<BotProviderCallbackResult> {
    const adapter = providers[provider];
    if (!adapter) {
      return { ok: false, replies: [], status: 400 };
    }
    const locale = await readMessageLocale();
    const config = await repo.readConfig();
    const callbackBot = findCallbackBot(config, provider, payload);
    // 在读取引用附件和处理退群事件之前验证回调，避免未验证事件产生读写副作用。
    if (callbackBot && isFeishuBotProvider(provider) && callbackBot.webhookSecretRef) {
      const expectedToken = await deps.credentialService.load(callbackBot.webhookSecretRef);
      const header = isRecord(payload) && isRecord(payload.header) ? payload.header : null;
      const inboundToken = isRecord(payload)
        ? (readNestedString(payload, "token") ?? readNestedString(header, "token"))
        : undefined;
      if (!expectedToken || expectedToken !== inboundToken) {
        return {
          ok: false,
          replies: [],
          status: 401,
          responseBody: { error: msg(locale, "webhookSecretInvalid") },
        };
      }
    }
    let materialPayload = payload;
    if (callbackBot && isFeishuBotProvider(provider) && isRecord(payload)) {
      const event = isRecord(payload.event) ? payload.event : payload;
      const native = isRecord(event.message) ? event.message : {};
      const chatId = readNestedString(native, "chat_id");
      const threadId = readNestedString(native, "thread_id");
      const topic =
        chatId && threadId
          ? (await repo.readState()).bots[
              getBotConversationKey({ botId: callbackBot.id, chatType: "group", chatId, threadId })
            ]
          : undefined;
      // 根引用属于首次输入，不属于 active 状态；退出再接入不能重复读取它。
      // 只信服务记录，外部回调不能声称已接收来跳过首次材料准备。
      materialPayload = {
        ...payload,
        zcodeTopicHasAcceptedInput: Object.values(topic?.group?.inputs ?? {}).some(
          (input) => input.admission === "accepted",
        ),
      };
    }
    const preparedPayload = callbackBot
      ? ((await adapter
          .prepareCallbackPayload?.(callbackBot, materialPayload)
          .catch((error: unknown) => ({
            zcodeCallbackPrepareError: error instanceof Error ? error.message : String(error),
          }))) ?? payload)
      : payload;
    if (
      isRecord(preparedPayload) &&
      typeof preparedPayload.zcodeCallbackPrepareError === "string"
    ) {
      return {
        ok: false,
        replies: [],
        responseBody: { error: preparedPayload.zcodeCallbackPrepareError },
        status: 401,
      };
    }
    const callbackResponse = callbackBot
      ? await adapter.handleCallbackResponse?.(callbackBot, preparedPayload)
      : null;
    if (callbackResponse?.responseBody !== undefined) {
      return {
        ok: (callbackResponse.status ?? 200) < 400,
        replies: [],
        responseBody: callbackResponse.responseBody,
        status: callbackResponse.status,
      };
    }
    if (
      callbackBot &&
      isFeishuBotProvider(provider) &&
      isRecord(preparedPayload) &&
      preparedPayload.zcodeBotRemoved === true
    ) {
      const event = isRecord(preparedPayload.event) ? preparedPayload.event : preparedPayload;
      const chatId = readNestedString(event, "chat_id");
      if (chatId) {
        const state = (await repo.readState()).bots[
          getBotConversationKey({ botId: callbackBot.id, chatType: "group", chatId })
        ];
        if (state?.group) {
          await writeContext(
            { ...state, group: { ...state.group, enabled: false, authorizationId: randomUUID() } },
            true,
          );
          await cancelGroupTopicInputs({
            botId: callbackBot.id,
            provider: callbackBot.provider,
            chatType: "group",
            chatId,
            providerUserId: state.group.ownerId,
          });
        }
      }
      return { ok: true, replies: [] };
    }
    let parsePayload =
      isFeishuBotProvider(provider) && isRecord(preparedPayload)
        ? { ...preparedPayload, zcodeProvider: provider }
        : preparedPayload;
    if (callbackBot && isFeishuBotProvider(provider) && isRecord(parsePayload)) {
      const event = isRecord(parsePayload.event) ? parsePayload.event : parsePayload;
      const cardContext = isRecord(event.context) ? event.context : null;
      const cardChatId =
        readNestedString(cardContext, "open_chat_id") ?? readNestedString(cardContext, "chat_id");
      if (cardChatId) {
        const states = await repo.readState();
        const group =
          states.bots[
            getBotConversationKey({ botId: callbackBot.id, chatType: "group", chatId: cardChatId })
          ];
        if (group?.group) parsePayload = { ...parsePayload, zcodeChatType: "group" };
      }
    }
    const parsedInboundMessages = adapter.parseCallback(parsePayload);
    if (isFeishuBotProvider(provider)) {
      // Bugfix: 飞书 WebSocket connected 只代表长连接已建成，不代表事件订阅已经推到本机。
      // 这里记录入口 payload 摘要和解析数量，方便区分“飞书未推事件”和“payload 形状未被解析”。
      botsLogger.debug(
        undefined,
        `provider callback parsed provider=${provider} count=${parsedInboundMessages.length} ${summarizeCallbackPayload(preparedPayload)}`,
      );
    }
    const replies: BotOutboundMessage[] = [];
    let hadBusinessFailure = false;
    const inboundSecret =
      isRecord(preparedPayload) && typeof preparedPayload.webhookSecret === "string"
        ? preparedPayload.webhookSecret
        : undefined;
    for (const inbound of parsedInboundMessages) {
      const bot = findBot(config, inbound.botId);
      if (bot?.provider === "webhook") {
        // 即使绕过 HTTP 入口直接调用服务，凭据缺失、不可读或不匹配也必须拒绝。
        const expectedSecret = bot.webhookSecretRef
          ? await deps.credentialService.load(bot.webhookSecretRef)
          : null;
        if (!expectedSecret || !isConstantTimeEqual(inboundSecret, expectedSecret)) {
          replies.push(createOutbound(inbound.actor, msg(locale, "webhookSecretInvalid")));
          // 失败回执不允许推进外部消费游标。
          hadBusinessFailure = true;
          continue;
        }
      }
      if (bot && isFeishuBotProvider(bot.provider) && bot.webhookSecretRef) {
        const expectedToken = await deps.credentialService.load(bot.webhookSecretRef);
        const payloadHeader =
          isRecord(preparedPayload) && isRecord(preparedPayload.header)
            ? preparedPayload.header
            : null;
        const inboundToken =
          isRecord(preparedPayload) && typeof preparedPayload.token === "string"
            ? preparedPayload.token
            : typeof payloadHeader?.token === "string"
              ? payloadHeader.token
              : undefined;
        if (expectedToken && expectedToken !== inboundToken) {
          replies.push(createOutbound(inbound.actor, msg(locale, "webhookSecretInvalid")));
          continue;
        }
      }
      let inboundMessage = inbound;
      if (bot && !inbound.actor.displayName && adapter.resolveActorDisplayName) {
        try {
          const displayName = await adapter.resolveActorDisplayName(bot, inbound.actor);
          if (displayName?.trim()) {
            inboundMessage = {
              ...inbound,
              actor: {
                ...inbound.actor,
                displayName: displayName.trim(),
              },
            };
          }
        } catch (error) {
          // Bugfix: 飞书 displayName 需要额外通讯录权限，权限缺失时不能阻断消息处理和绑定。
          botsLogger.debug(
            undefined,
            `resolve actor displayName failed provider=${provider} bot=${inbound.botId} user=${inbound.actor.providerUserId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!markInboundDelivery(inboundMessage, recentInboundDeliveryAtByKey, Date.now())) {
        botsLogger.debug(
          undefined,
          `provider callback duplicated provider=${provider} bot=${inboundMessage.botId} user=${inboundMessage.actor.providerUserId} messageId=${inboundMessage.actor.providerMessageId ?? ""}`,
        );
        continue;
      }
      // 日志只记消息长度和附件数，不记录正文或用户显示名。
      botsLogger.info(
        undefined,
        `provider callback provider=${provider} bot=${inboundMessage.botId} user=${inboundMessage.actor.providerUserId} textLen=${inboundMessage.text.length} attachments=${inboundMessage.attachments?.length ?? 0}`,
      );
      inboundMessage = {
        ...inboundMessage,
        actor: { ...inboundMessage.actor, mentionedBot: inboundMessage.mentionedBot === true },
      };
      let outbound: BotOutboundMessage[];
      let reconnectStartingReply: BotOutboundMessage | null = null;
      let inboundBusinessFailure = false;
      try {
        const command = parseBotCommand(inboundMessage.commandText ?? inboundMessage.text);
        if (bot && inboundMessage.senderType !== "app" && command.type === "reconnect") {
          outbound = await handleReconnect(inboundMessage, {
            onReconnectStart: async (auth) => {
              reconnectStartingReply = createOutbound(
                inboundMessage.actor,
                msg(auth.locale, "remoteReconnectStarting", {
                  workspacePath: auth.context.workspacePath,
                }),
              );
              await sendOutbound(bot, reconnectStartingReply);
            },
          });
        } else {
          outbound = await service.handleInboundMessage(inboundMessage);
        }
      } catch (error) {
        releaseInboundDelivery(inboundMessage);
        hadBusinessFailure = true;
        inboundBusinessFailure = true;
        const message = error instanceof Error ? error.message : String(error);
        const userFacingMessage = formatUserFacingBotError(error, locale);
        botsLogger.warn(
          undefined,
          `provider callback failed provider=${provider} bot=${inboundMessage.botId} user=${inboundMessage.actor.providerUserId}: ${message}`,
        );
        outbound = [
          administratorErrorReply(
            inboundMessage.actor,
            bot,
            error,
            createOutbound(
              inboundMessage.actor,
              isSessionExpiredError(error)
                ? userFacingMessage
                : msg(locale, "callbackFailed", { message: userFacingMessage }),
            ),
          ),
        ];
      }
      if (reconnectStartingReply) {
        replies.push(reconnectStartingReply);
      }
      replies.push(...outbound);
      if (inboundBusinessFailure) {
        // Bugfix：错误提示发送成功不等于业务消息已经消费成功。此处不能执行 callback ACK，
        // 否则飞书会移除按钮；最终 ok=false 也会阻止 Telegram/微信提交外部游标。
        if (bot) {
          for (const outboundMessage of outbound) {
            await sendOutbound(bot, outboundMessage).catch((sendError) => {
              botsLogger.warn(
                undefined,
                `provider callback failure notice failed provider=${provider} bot=${bot.id}: ${sendError instanceof Error ? sendError.message : String(sendError)}`,
              );
            });
          }
          await stopInboundTyping(bot, inboundMessage.actor).catch(() => undefined);
        }
        continue;
      }
      if (bot) {
        const transientCard = transientInteractionCards.get(
          getActorContextKey(inboundMessage.actor),
        );
        const handledByFeishuSynchronousCardAction =
          isFeishuBotProvider(provider) &&
          isRecord(preparedPayload) &&
          ((preparedPayload.zcodeFeishuSynchronousCardAction === true &&
            !(
              isRecord(preparedPayload.zcodeFeishuCardResponseState) &&
              preparedPayload.zcodeFeishuCardResponseState.deferred === true
            ) &&
            Boolean(outbound[0])) ||
            (inboundMessage.groupCardAction === true && outbound[0]?.callbackToastOnly === true));
        // Bugfix: 只做空 ACK 会让 Telegram 顶部 loading 消失但没有任何可见反馈。
        // 这里在业务处理后把结果写进 answerCallbackQuery 的 toast，即使后续 sendMessage 失败，用户也能看到按钮结果。
        const callbackText = outbound[0]?.text ?? msg(locale, "received");
        let acknowledgeResult:
          | Awaited<ReturnType<NonNullable<typeof adapter.acknowledgeCallback>>>
          | undefined;
        const acknowledgeController = new AbortController();
        const acknowledgeTimeout = setTimeout(() => {
          acknowledgeController.abort(
            new Error(
              `Bot provider callback acknowledgement timed out after ${BOT_PROVIDER_CALLBACK_ACK_TIMEOUT_MS}ms.`,
            ),
          );
        }, BOT_PROVIDER_CALLBACK_ACK_TIMEOUT_MS);
        try {
          acknowledgeResult = await Promise.race([
            handledByFeishuSynchronousCardAction || (transientCard && !outbound[0]?.elicitation)
              ? Promise.resolve(undefined)
              : adapter.acknowledgeCallback?.(
                  bot,
                  preparedPayload,
                  callbackText,
                  outbound[0],
                  acknowledgeController.signal,
                ),
            new Promise<never>((_resolve, reject) => {
              acknowledgeController.signal.addEventListener(
                "abort",
                () => reject(acknowledgeController.signal.reason),
                { once: true },
              );
            }),
          ]);
        } catch (error) {
          // 修复原因：飞书第二题原本必须等待 card/update 完成；credential 或 SDK 内部
          // 任一步骤悬挂都会压住 fallback。主流程自己设 deadline，超时后立即另发下一题。
          botsLogger.warn(
            undefined,
            `provider callback acknowledge failed provider=${provider} bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          clearTimeout(acknowledgeTimeout);
        }
        const callbackHandledByCardUpdate =
          handledByFeishuSynchronousCardAction || acknowledgeResult?.handled === true;
        const administratorNotice = outbound.find(
          (reply) => reply.callbackToastOnly && reply.administratorAttention,
        );
        if (callbackHandledByCardUpdate && administratorNotice) {
          await sendOutbound(bot, {
            ...administratorNotice,
            callbackToastOnly: undefined,
            administratorAttention: undefined,
          });
        }
        if (
          !handledByFeishuSynchronousCardAction &&
          callbackHandledByCardUpdate &&
          transientCard &&
          outbound[0]?.elicitation
        ) {
          // 修复原因：真实飞书日志确认 card/update 返回成功后客户端仍可能停在旧题。
          // callback token 负责点击 ACK，随后再 PATCH 同一 message_id 强制刷新可见结构；
          // 两次写入始终指向同一张卡，禁止退回“新建后撤回”的闪烁方案。
          await providers[transientCard.bot.provider]
            ?.updateTransientInteractionCard?.(transientCard.bot, transientCard.handle, outbound[0])
            .catch((error) => {
              // 业务回答已被 Agent 接受且 callback token 已完成 ACK，PATCH 失败不能让
              // Telegram/微信式外部游标重试整次回答，否则会重复提交同一交互。
              botsLogger.warn(
                undefined,
                `refresh transient interaction card failed provider=${provider} bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
        if (
          callbackHandledByCardUpdate &&
          transientCard &&
          !outbound[0]?.callbackToastOnly &&
          outbound[0]?.elicitation?.status !== "pending"
        ) {
          // 修复原因：card_update_token 已把同一消息更新为只读终态，此时只释放内存句柄，
          // 不能再 PATCH、DELETE 或另发结果卡。
          transientInteractionCards.delete(getActorContextKey(inboundMessage.actor));
        }
        // Bugfix: /reconnect 的“正在重连”必须在 ensureConnected 前实时发送。
        // handleReconnect 只返回最终结果，避免重连完成后才把过期的开始状态一起吐给用户。
        try {
          for (const outboundMessage of callbackHandledByCardUpdate ? [] : outbound) {
            if (transientCard && !outboundMessage.callbackToastOnly) {
              if (outboundMessage.selection || outboundMessage.elicitation?.status === "pending") {
                await upsertTransientInteractionCard(
                  bot,
                  inboundMessage.actor,
                  transientCard.taskId,
                  outboundMessage,
                );
                continue;
              }
              if (
                outboundMessage.elicitation ||
                /^\/(?:approve|deny)(?:\s|$)/u.test(inboundMessage.text)
              ) {
                await finalizeTransientInteractionCard(inboundMessage.actor, outboundMessage);
                continue;
              }
            }
            await sendOutbound(bot, outboundMessage);
          }
          await stopInboundTyping(bot, inboundMessage.actor);
        } catch (error) {
          releaseInboundDelivery(inboundMessage);
          throw error;
        }
      }
    }
    return {
      ok: !hadBusinessFailure,
      replies,
      ...(hadBusinessFailure ? { status: 503 } : {}),
    };
  }

  function createAssistantReplyBlocks(
    parts: readonly ZCodeAssistantMessagePart[],
    toolCalls: ReadonlyMap<string, BotReplyToolCallState>,
    mode: BotReplyGranularity | undefined,
    changeSummary: ZCodeTaskMeta["changeSummary"] | null | undefined,
  ): BotAssistantReplyBlock[] {
    const blocks: BotAssistantReplyBlock[] = [];
    const resolvedMode = mode ?? getDefaultBotReplyGranularity();
    const presentation = buildZCodeAssistantPresentation({
      content: "",
      toolCalls: [...toolCalls.values()].map((toolCall) => ({
        ...toolCall,
        kind: toolCall.kind ?? "tool",
        input: toolCall.input,
        status: toolCall.status ?? "pending",
      })),
      parts,
    });

    if (resolvedMode === "summary_changes") {
      if (presentation.latestPart?.content.trim()) {
        blocks.push({
          type: "content",
          content: presentation.latestPart.content,
        });
      }
    } else {
      for (const block of presentation.blocks) {
        if (block.type === "content" && block.content.trim()) {
          blocks.push({ type: "content", content: block.content });
          continue;
        }
        if (resolvedMode !== "assistant_toolcalls_changes" || block.type !== "tool-call") {
          continue;
        }
        const toolCall = toolCalls.get(block.toolCall.toolId);
        if (toolCall) {
          blocks.push({ type: "tool-call", toolCall });
        }
      }
    }

    if (changeSummary && changeSummary.fileCount > 0 && changeSummary.files.length > 0) {
      blocks.push({ type: "change-summary", changeSummary });
    }
    return blocks;
  }

  function getElicitationAnswerKey(questionIndex: number): string {
    return String(questionIndex);
  }

  function readElicitationAnswerValues(
    pending: BotPendingElicitation,
    questionIndex: number,
  ): string[] {
    return pending.answers[getElicitationAnswerKey(questionIndex)] ?? [];
  }

  function parseElicitationResponseValue(value: string): {
    token?: string;
    value: string;
  } {
    const trimmed = value.trim();
    const [maybeToken, ...rest] = trimmed.split(/\s+/u);
    if (maybeToken && rest.length > 0 && /^[a-f0-9]{12}$/iu.test(maybeToken)) {
      return { token: maybeToken.toLowerCase(), value: rest.join(" ") };
    }
    return { value: trimmed };
  }

  function parseElicitationFormValues(value: string): string[] | null {
    if (!value.startsWith(BOT_ELICITATION_FORM_VALUE_PREFIX)) {
      return null;
    }
    const encoded = value.slice(BOT_ELICITATION_FORM_VALUE_PREFIX.length);
    try {
      const parsed = JSON.parse(decodeURIComponent(encoded)) as unknown;
      const values = Array.isArray(parsed) ? parsed : [parsed];
      return values.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
    } catch {
      return [];
    }
  }

  function mergeElicitationFormValues(
    question: ZCodeElicitationQuestion,
    selectedValues: readonly string[],
    formValues: readonly string[],
  ): string[] {
    const customValues = formValues.filter(Boolean);
    if (!question.multiSelect) {
      return customValues.length > 0 ? customValues.slice(0, 1) : selectedValues.slice(0, 1);
    }
    const merged: string[] = [];
    for (const value of [...selectedValues, ...customValues]) {
      if (!value || merged.includes(value)) {
        continue;
      }
      merged.push(value);
    }
    return merged;
  }

  function toggleElicitationCustomAnswerExpanded(
    pending: BotPendingElicitation,
  ): BotPendingElicitation {
    const current = new Set(pending.expandedCustomAnswerQuestionIndexes ?? []);
    if (current.has(pending.currentQuestionIndex)) {
      current.delete(pending.currentQuestionIndex);
    } else {
      current.add(pending.currentQuestionIndex);
    }
    return {
      ...pending,
      expandedCustomAnswerQuestionIndexes: [...current].sort((left, right) => left - right),
    };
  }

  function isPendingElicitationOwnedByActor(
    pending: BotPendingElicitation,
    actor: BotActor,
  ): boolean {
    return (
      !pending.actorKey ||
      pending.actorKey === getActorContextKey(actor) ||
      (actor.chatType === "group" &&
        pending.actorKey.startsWith(`${actor.botId}::${actor.provider}::${actor.chatId}::`))
    );
  }

  function clearPendingElicitationSelection(pending: BotPendingElicitation): void {
    const token = getPendingElicitationSelectionToken(pending);
    for (const [contextKey, selection] of pendingSelectionsByContext) {
      if (
        selection.action === "elicitation.respond" &&
        (selection.token === token || selection.id.startsWith(`elicitation-${pending.requestId}-`))
      ) {
        pendingSelectionsByContext.delete(contextKey);
      }
    }
  }

  function buildBotElicitationContent(
    pending: BotPendingElicitation,
    answers: BotPendingElicitation["answers"] = pending.answers,
  ): Record<string, unknown> {
    // 修复原因：Bot 与桌面共用“缺少 key 表示跳过”的问答契约；未答题不能写成
    // 空字符串，否则 Agent 会把它误判为用户提供的偏好。
    const answerEntries = pending.questions.flatMap((question, index) => {
      const values = answers[getElicitationAnswerKey(index)] ?? [];
      const text = values.join(", ").trim();
      return text ? [[question.question, text]] : [];
    });
    const content: Record<string, unknown> = {
      answers: Object.fromEntries(answerEntries),
    };
    pending.questions.forEach((question, index) => {
      const values = answers[getElicitationAnswerKey(index)] ?? [];
      if (values.length > 0) {
        content[`answer_${index}`] = question.multiSelect ? values : values[0];
      }
    });
    if (pending.questions.length === 1) {
      const values = answers[getElicitationAnswerKey(0)] ?? [];
      if (values.length > 0) {
        content.answer = pending.questions[0]?.multiSelect ? values : values[0];
      }
    }
    return content;
  }

  async function broadcastPendingElicitationProgress(
    context: BotContextState,
    pending: BotPendingElicitation,
  ): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      broadcastTaskListChange(context, pending.taskId, "elicitation_request", {
        elicitationRequest: createBotElicitationRequestSnapshot(pending),
        requestId: pending.requestId,
      }).then(() => "broadcast" as const),
      new Promise<"timeout">((resolve) => {
        timeout = setTimeout(
          () => resolve("timeout"),
          BOT_ELICITATION_PROGRESS_BROADCAST_TIMEOUT_MS,
        );
      }),
    ]);
    if (timeout) {
      clearTimeout(timeout);
    }
    if (outcome === "timeout") {
      // 修复原因：v4/UI 进度广播只是辅助同步。广播 RPC 悬挂时若一直 await，
      // 飞书按钮回调无法生成下一题，也到不了 card/update，用户会永久停在第一题。
      botsLogger.warn(
        undefined,
        `elicitation progress broadcast timed out task=${pending.taskId} request=${pending.requestId}`,
      );
    }
  }

  function createElicitationReply(
    actor: BotActor,
    pending: BotPendingElicitation,
    locale: Locale | undefined,
  ): Promise<BotOutboundMessage[]> {
    return createSelectionReply(actor, createBotElicitationSelection(pending, locale), locale, {
      elicitation: outboundElicitation(pending, "pending"),
    });
  }

  function createCompletedElicitationOutbound(
    actor: BotActor,
    pending: BotPendingElicitation,
    locale: Locale | undefined,
    action: "accept" | "decline" | "cancel",
  ): BotOutboundMessage {
    const status = action === "cancel" ? "cancelled" : "completed";
    return createOutbound(
      actor,
      msg(locale, action === "accept" ? "elicitationSubmitted" : "elicitationCancelled"),
      undefined,
      {
        locale,
        elicitation: outboundElicitation(pending, status),
      },
    );
  }

  async function clearPendingElicitationForRequest(
    context: BotContextState,
    requestId: string,
  ): Promise<void> {
    if (context.pendingElicitation?.requestId !== requestId) {
      return;
    }
    clearPendingElicitationSelection(context.pendingElicitation);
    await writeContext({ ...context, pendingElicitation: undefined }, false, context.activeTaskId);
  }

  async function submitPendingElicitation(
    auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    },
    actor: BotActor,
    pending: BotPendingElicitation,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ): Promise<BotOutboundMessage[]> {
    if (!isPendingElicitationOwnedByActor(pending, actor)) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    if (pending.handledAt) {
      return [createOutbound(actor, msg(auth.locale, "elicitationHandled"))];
    }
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(auth.context);
    const submitted = await zcodeTaskService.respondElicitation({
      taskId: pending.taskId,
      workspacePath: auth.context.workspacePath,
      workspaceIdentity: auth.context.workspaceIdentity,
      runId: pending.runId,
      requestId: pending.requestId,
      action,
      content,
    });
    // 修复原因：v4 resolveInteraction 才是业务确认点。若在 ACK 前写 handledAt，
    // 瞬时失败后的同一按钮重试会被误判为已处理，Agent 将永久停在等待用户输入。
    const handledAt = Date.now();
    await writeContext({
      ...auth.context,
      pendingElicitation: { ...pending, handledAt },
    });
    clearPendingElicitationSelection(pending);
    await writeContext({ ...auth.context, pendingElicitation: undefined });
    await broadcastTaskListChange(auth.context, pending.taskId, "elicitation_resolved", {
      requestId: pending.requestId,
    });
    if (!submitted) {
      return [createOutbound(actor, msg(auth.locale, "elicitationHandled"))];
    }
    if (action === "accept") {
      startTyping(auth.bot, actor, pending.taskId);
      // Bugfix: AskUserQuestion 只是在回复问题，不属于命令配置成功；这里保留原问答提交文案，避免误回 /status。
      return [createCompletedElicitationOutbound(actor, pending, auth.locale, action)];
    }
    // Bugfix: 取消/拒绝问答也应使用问答自己的结果文案，避免第三方 Bot 里出现无关的任务状态。
    return [createCompletedElicitationOutbound(actor, pending, auth.locale, action)];
  }

  async function advancePendingElicitation(
    auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    },
    actor: BotActor,
    pending: BotPendingElicitation,
    answers: BotPendingElicitation["answers"],
  ): Promise<BotOutboundMessage[]> {
    if (pending.currentQuestionIndex >= pending.questions.length - 1) {
      return submitPendingElicitation(
        auth,
        actor,
        { ...pending, answers },
        "accept",
        buildBotElicitationContent(pending, answers),
      );
    }
    const nextPending: BotPendingElicitation = {
      ...pending,
      currentQuestionIndex: pending.currentQuestionIndex + 1,
      answers,
    };
    await writeContext({ ...auth.context, pendingElicitation: nextPending });
    // Bugfix: Bot 侧代选 AskUserQuestion 后，UI 只收到最终响应会停留在旧本地草稿。
    // 每次推进题号都同步当前题号和已选答案，让桌面/移动 Web 能保持同一选中态。
    await broadcastPendingElicitationProgress(auth.context, nextPending);
    return createElicitationReply(actor, nextPending, auth.locale);
  }

  async function handlePendingElicitationValue(
    auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    },
    actor: BotActor,
    value: string,
  ): Promise<BotOutboundMessage[]> {
    const pending = auth.context.pendingElicitation;
    if (!pending || pending.taskId !== auth.context.activeTaskId) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    if (!isPendingElicitationOwnedByActor(pending, actor)) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    const question = pending.questions[pending.currentQuestionIndex];
    if (!question) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    const parsedValue = parseElicitationResponseValue(value);
    const expectedToken = getPendingElicitationSelectionToken(pending);
    // 非微信通道必须带本轮短 token，避免上一轮按钮迟到时误答当前问题。
    if (actor.provider !== "weixin" && parsedValue.token !== expectedToken) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    const skipOptionId = elicitationSkipOptionId(expectedToken);
    if (parsedValue.value === skipOptionId) {
      return advancePendingElicitation(auth, actor, pending, pending.answers);
    }
    const formValues = parseElicitationFormValues(parsedValue.value);
    if (formValues) {
      const answerKey = getElicitationAnswerKey(pending.currentQuestionIndex);
      const nextValues = mergeElicitationFormValues(
        question,
        readElicitationAnswerValues(pending, pending.currentQuestionIndex),
        formValues,
      );
      if (nextValues.length === 0) {
        return createElicitationReply(actor, pending, auth.locale);
      }
      // Bugfix: 飞书/Lark 平铺选项由按钮维护草稿，表单只负责提交和自定义输入。
      // 提交时需要合并当前 radio/checkbox 草稿和自定义输入，避免空表单把已选项覆盖掉。
      return advancePendingElicitation(auth, actor, pending, {
        ...pending.answers,
        [answerKey]: nextValues,
      });
    }
    const selectionOption = resolvePendingSelectionOption(
      actor,
      "elicitation.respond",
      parsedValue.value,
    );
    if (selectionOption?.id === skipOptionId) {
      return advancePendingElicitation(auth, actor, pending, pending.answers);
    }
    const selectedValue = resolveElicitationQuestionValue(
      question,
      selectionOption?.id ?? parsedValue.value,
    );
    if (!selectedValue) {
      return createElicitationReply(actor, pending, auth.locale);
    }
    if (selectedValue === BOT_ELICITATION_SUBMIT_OPTION_ID) {
      return advancePendingElicitation(auth, actor, pending, pending.answers);
    }
    if (selectedValue === BOT_ELICITATION_CUSTOM_OPTION_ID) {
      const nextPending = toggleElicitationCustomAnswerExpanded(pending);
      await writeContext({ ...auth.context, pendingElicitation: nextPending });
      await broadcastPendingElicitationProgress(auth.context, nextPending);
      return createElicitationReply(actor, nextPending, auth.locale);
    }
    const answerKey = getElicitationAnswerKey(pending.currentQuestionIndex);
    if (question.multiSelect) {
      const currentValues = readElicitationAnswerValues(pending, pending.currentQuestionIndex);
      const nextValues = currentValues.includes(selectedValue)
        ? currentValues.filter((item) => item !== selectedValue)
        : [...currentValues, selectedValue];
      const nextPending = {
        ...pending,
        answers: { ...pending.answers, [answerKey]: nextValues },
      };
      await writeContext({ ...auth.context, pendingElicitation: nextPending });
      // Bugfix: 多选题在 Bot 里 toggle 后不会触发 ZCode Agent response，必须主动同步草稿给 UI。
      await broadcastPendingElicitationProgress(auth.context, nextPending);
      return createElicitationReply(actor, nextPending, auth.locale);
    }
    return advancePendingElicitation(auth, actor, pending, {
      ...pending.answers,
      [answerKey]: [selectedValue],
    });
  }

  async function handlePendingElicitationText(
    auth: {
      bot: BotConfig;
      context: BotContextState;
      locale: Locale | undefined;
    },
    actor: BotActor,
    text: string,
  ): Promise<BotOutboundMessage[] | null> {
    const pending = auth.context.pendingElicitation;
    if (!pending || pending.taskId !== auth.context.activeTaskId) {
      return null;
    }
    if (!isPendingElicitationOwnedByActor(pending, actor)) {
      return null;
    }
    const value = text.trim();
    if (!value) {
      return createElicitationReply(actor, pending, auth.locale);
    }
    if (value === elicitationSkipOptionId(getPendingElicitationSelectionToken(pending))) {
      return advancePendingElicitation(auth, actor, pending, pending.answers);
    }
    const answerKey = getElicitationAnswerKey(pending.currentQuestionIndex);
    const question = pending.questions[pending.currentQuestionIndex];
    if (!question) {
      return [createOutbound(actor, msg(auth.locale, "elicitationExpired"))];
    }
    const values = resolveElicitationTextValues(question, value);
    if (!values) return advancePendingElicitation(auth, actor, pending, pending.answers);
    return advancePendingElicitation(auth, actor, pending, {
      ...pending.answers,
      [answerKey]: values,
    });
  }

  async function handleStructuredElicitationResponse(
    message: BotInboundMessage,
    response: BotStructuredElicitationResponse,
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "message");
    if (!auth.ok) return auth.reply;
    const pending = auth.context.pendingElicitation;
    if (!pending || pending.requestId !== response.requestId) {
      return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
    }
    if (!isPendingElicitationOwnedByActor(pending, message.actor)) {
      return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
    }
    return submitPendingElicitation(
      auth,
      message.actor,
      pending,
      response.action,
      response.content,
    );
  }

  async function handleElicitationRequest(
    bot: BotConfig,
    user: BotConfig,
    actor: BotActor,
    context: BotContextState,
    event: Extract<ZCodeStreamEvent, { type: "elicitation_request" }>,
    mentionedUserIds?: string[],
  ): Promise<void> {
    const locale = await readMessageLocale();
    stopTyping(event.taskId);
    const pendingElicitation: BotPendingElicitation = {
      taskId: event.taskId,
      requestId: event.requestId,
      runId: event.traceId,
      // Bugfix：subagent 发起的 elicitation 必须保留 origin；否则 Bot 广播和后续响应
      // 无法还原请求归属，rebase 后只剩顶层 stream event 带 origin。
      ...(event.origin ? { origin: event.origin } : {}),
      actorKey: getActorContextKey(actor),
      currentQuestionIndex: 0,
      ...projectElicitationQuestions(event, locale),
      answers: {},
    };
    if (context.pendingElicitation) {
      clearPendingElicitationSelection(context.pendingElicitation);
    }
    context.pendingElicitation = pendingElicitation;
    await writeContext({ ...context, pendingElicitation }, false, context.activeTaskId);
    await broadcastPendingElicitationProgress(context, pendingElicitation);
    for (const reply of await createElicitationReply(actor, pendingElicitation, locale)) {
      // 原因：临时交互卡绕过普通出站分支，曾丢失群任务和授权版本；选择传输方式前统一附加。
      const scopedReply = context.group
        ? {
            ...reply,
            mentionedUserIds:
              pendingElicitation.renderContext?.kind === "plan_approval"
                ? adminAttention.mention(
                    actor,
                    bot.providerUserId,
                    `plan:${event.taskId}:${event.requestId}`,
                  )
                : mentionedUserIds,
            groupTaskId: context.activeTaskId!,
            groupCard: groupCardFor(actor, context),
          }
        : reply;
      if (shouldUseTransientInteractionCard(bot, user)) {
        await upsertTransientInteractionCard(bot, actor, event.taskId, scopedReply);
      } else {
        await sendOutbound(bot, scopedReply);
      }
    }
  }

  async function watchTaskStream(
    bot: BotConfig,
    actor: BotActor,
    context: BotContextState,
    user: BotConfig,
  ): Promise<void> {
    const key = taskStreamKey(context, actor);
    const previous = watchStarts.get(key) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => startTaskStream(bot, actor, context, user));
    watchStarts.set(key, pending);
    try {
      await pending;
    } finally {
      if (watchStarts.get(key) === pending) watchStarts.delete(key);
    }
  }

  async function startTaskStream(
    bot: BotConfig,
    actor: BotActor,
    context: BotContextState,
    user: BotConfig,
  ): Promise<void> {
    if (!context.activeTaskId) {
      return;
    }
    for (const [inputId, input] of Object.entries(context.group?.inputs ?? {})) {
      if (
        input.taskId !== context.activeTaskId ||
        !input.progress?.cardMessageId ||
        input.progress.cardStatus === input.progress.status
      )
        continue;
      await queueCards
        .update(
          queueCardKey(bot.id, context.group!, context.activeTaskId, inputId),
          input.progress.status,
        )
        .catch((error) => {
          botsLogger.warn(
            undefined,
            `restore queue card state failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
    const streamSubscriptionKey = taskStreamKey(context, actor);
    if (streamSubscriptions.has(streamSubscriptionKey)) return;
    const persistentPrivate = !context.group && privateSyncSupported(bot);
    const bindingId = context.privateBindingId;
    let imInteractionRun = !persistentPrivate;
    let privateDeliveryFailed = false;
    let privateCardDeliveryUnknown = false;
    const isPrivateAuthorized = async (): Promise<boolean> => {
      if (!persistentPrivate) {
        if (context.group) return true;
        const currentBot = findBot(await repo.readConfig(), bot.id);
        return Boolean(
          currentBot?.enabled &&
          currentBot.provider === bot.provider &&
          currentBot.providerUserId === bot.providerUserId &&
          currentBot.credentialRef === bot.credentialRef,
        );
      }
      const currentBot = findBot(await repo.readConfig(), bot.id);
      const latest = (await repo.readState()).bots[bot.id];
      const recipient =
        currentBot?.provider === "weixin" ? latest?.privateRecipientId : currentBot?.providerUserId;
      return Boolean(
        currentBot?.enabled &&
        currentBot.provider === bot.provider &&
        recipient === actor.providerUserId &&
        latest &&
        latest.privateBindingId === bindingId &&
        isWorkspaceAllowed(
          latest.workspaceId ?? getWorkspaceKey(latest.workspacePath, latest.workspaceIdentity),
          currentBot.allowedWorkspaces,
        ) &&
        latest?.activeTaskId === context.activeTaskId &&
        getWorkspaceKey(latest.workspacePath, latest.workspaceIdentity) ===
          getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
      );
    };
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    if (context.group) {
      // Bug 原因：旧会话尚未冷恢复时建立结果订阅会耗尽重试；先读取权威状态，
      // 再监听未来事件，避免新请求执行结束后无人消费结果。这里不提交历史输入。
      await zcodeTaskService.getBotGroupTaskBlockReason?.({
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      });
      // 启动恢复与首条输入可能并发，等待期间另一路已建立订阅时直接复用。
      if (streamSubscriptions.has(streamSubscriptionKey)) return;
    }
    let disposed = false;
    let resultRunId = "";
    let resultTurnIndex: number | undefined;
    let resultSourceCommandId: string | undefined;
    let resultInputOrigin: "desktop" | "mobile" = "desktop";
    let resultPart = 0;
    let resultMentionedUserIds: string[] | undefined;
    const closedRuns = new Set<string>();
    const closeRun = (runId: string) => {
      closedRuns.add(runId);
      if (closedRuns.size > 128) closedRuns.delete(closedRuns.values().next().value!);
    };
    const sendTaskOutbound = async (
      targetBot: BotConfig,
      message: BotOutboundMessage,
    ): Promise<void> => {
      if (disposed && (context.group || persistentPrivate)) return;
      if (!(await isPrivateAuthorized())) return;
      if (privateDeliveryFailed) return;
      if (
        persistentPrivate &&
        bot.provider === "weixin" &&
        !imInteractionRun &&
        !(await deps.credentialService.load(weixinContextKey(bot, actor.providerUserId)))
      ) {
        privateDeliveryFailed = true;
        const locale = await readMessageLocale();
        onDeliveryResult(
          bot,
          locale === "en-US"
            ? "Send a message to the bot in Weixin, then retry."
            : "请在微信给机器人发一条消息后重试。",
        );
        return;
      }
      try {
        await sendOutbound(
          targetBot,
          context.group
            ? {
                ...message,
                groupTaskId: context.activeTaskId!,
                threadId: actor.threadId ?? context.group.threadId,
                rootMessageId: actor.rootMessageId ?? context.group.rootMessageId,
                conversationThreadId: actor.conversationThreadId,
                groupSourceCommandId: resultSourceCommandId,
                groupCard: groupCardFor(actor, context),
                replyToMessageId: actor.providerMessageId,
                mentionedUserIds:
                  message.mentionedUserIds ??
                  (message.selection || resultPart === 0 ? resultMentionedUserIds : undefined),
                ...(!message.selection && resultRunId
                  ? {
                      deliveryId: createHash("sha256")
                        .update(
                          JSON.stringify([
                            bot.id,
                            context.group.chatId,
                            context.activeTaskId,
                            resultRunId,
                            resultPart++,
                          ]),
                        )
                        .digest("hex"),
                    }
                  : {}),
                // 来源保留在关联元数据中；拼进正文会产生多余的 Desktop／Mobile Web 标签。
                text: message.text,
              }
            : message,
        );
      } catch (error) {
        if (!persistentPrivate) throw error;
        privateDeliveryFailed = true;
      }
    };
    let assistantParts: ZCodeAssistantMessagePart[] = [];
    let assistantReplyBuffer = "";
    let sentAnyAssistantReply = false;
    const assistantPartToolIds = new Set<string>();
    const toolCalls = new Map<string, BotReplyToolCallState>();
    const sentToolCallReplyIds = new Set<string>();
    const getMode = () =>
      context.group
        ? "summary_changes"
        : normalizeBotReplyGranularity(bot.provider, user.replyMode);
    let streamingCardHandle: BotStreamingReplyCardHandle | null = null;
    let streamingCardSegmentIndex = 0;
    const streamingCardBlocks: StreamingCardTimelineBlock[] = [];
    let streamingCardStatus: "running" | "sealed" | "completed" | "error" = "running";
    let streamingCardLastUpdateAt = 0;
    let streamingCardConsecutiveFailures = 0;
    let streamingCardNextAttemptAt = 0;
    let streamingCardCircuitOpen = false;
    let streamingCardQueue: Promise<void> = Promise.resolve();
    const supportsStreamingCardReply = () => {
      const adapter = providers[bot.provider];
      return (
        getMode() === "streaming_card" &&
        isFeishuBotProvider(bot.provider) &&
        Boolean(adapter?.createStreamingReplyCard) &&
        Boolean(adapter?.updateStreamingReplyCard)
      );
    };
    const buildStreamingToolSummaryTitle = (locale: Locale | undefined): string =>
      msg(locale, "streamingToolSummaries");
    const appendStreamingCardMessageChunk = (content: string): void => {
      if (!content) {
        return;
      }
      const lastBlock = streamingCardBlocks.at(-1);
      if (lastBlock?.type === "message") {
        lastBlock.text += content;
        return;
      }
      streamingCardBlocks.push({ type: "message", text: content });
    };
    const appendStreamingCardMessages = (messages: readonly string[]): void => {
      for (const message of messages.map((item) => item.trim()).filter(Boolean)) {
        const lastBlock = streamingCardBlocks.at(-1);
        if (lastBlock?.type === "message" && lastBlock.text.trim()) {
          lastBlock.text = `${lastBlock.text.trim()}\n\n${message}`;
        } else {
          streamingCardBlocks.push({ type: "message", text: message });
        }
      }
    };
    const hasStreamingCardMessageText = (): boolean =>
      streamingCardBlocks.some((block) => block.type === "message" && block.text.trim().length > 0);
    const appendStreamingCardTool = (toolId: string): void => {
      const existingBlock = streamingCardBlocks.find(
        (block) => block.type === "tools" && block.toolIds.includes(toolId),
      );
      if (existingBlock) {
        return;
      }
      const lastBlock = streamingCardBlocks.at(-1);
      if (lastBlock?.type === "tools") {
        lastBlock.toolIds.push(toolId);
        return;
      }
      streamingCardBlocks.push({ type: "tools", toolIds: [toolId] });
    };
    const buildStreamingCardBlocks = (locale: Locale | undefined): BotStreamingReplyCardBlock[] => {
      const toolSummaryTitle = buildStreamingToolSummaryTitle(locale);
      const latestToolBlockIndex = streamingCardBlocks.reduce(
        (latestIndex, block, index) => (block.type === "tools" ? index : latestIndex),
        -1,
      );
      const blocks: BotStreamingReplyCardBlock[] = [];
      for (const [index, block] of streamingCardBlocks.entries()) {
        if (block.type === "message") {
          const text = block.text.trim();
          if (text) {
            blocks.push({ type: "message", text });
          }
          continue;
        }
        const summaries = block.toolIds
          .map((toolId) => toolCalls.get(toolId))
          .filter((toolCall): toolCall is BotReplyToolCallState => Boolean(toolCall))
          .map((toolCall) =>
            formatBotToolCallSummaryLine(toolCall, {
              workspacePath: context.workspacePath,
              locale,
            }),
          );
        if (summaries.length === 0) {
          continue;
        }
        blocks.push({
          type: "tools",
          title: toolSummaryTitle,
          summaries,
          expanded: streamingCardStatus === "running" && index === latestToolBlockIndex,
        });
      }
      if (blocks.length === 0) {
        blocks.push({
          type: "message",
          text: msg(locale, "streamingWorking"),
        });
      }
      return blocks;
    };
    const syncStreamingCardReply = async (trigger: string, force = false): Promise<void> => {
      if (!supportsStreamingCardReply() || (persistentPrivate && privateCardDeliveryUnknown)) {
        return;
      }
      const now = Date.now();
      // Bugfix：旧实现只在成功后更新时间基准，Feishu 失败时每个 stream event 都会真实发请求；
      // force 路径还会绕过普通节流。失败退避和熔断必须先于 force 判断，避免单次 400 被放大成风暴。
      if (streamingCardCircuitOpen || now < streamingCardNextAttemptAt) {
        return;
      }
      if (
        streamingCardHandle &&
        !force &&
        now - streamingCardLastUpdateAt < FEISHU_STREAMING_CARD_MIN_UPDATE_INTERVAL_MS
      ) {
        return;
      }
      const adapter = providers[bot.provider];
      const locale = await readMessageLocale();
      const state = {
        providerUserId: actor.providerUserId,
        locale,
        blocks: buildStreamingCardBlocks(locale),
        status: streamingCardStatus,
      };
      const states = adapter?.splitStreamingReplyCardStates?.(state) ?? [state];
      streamingCardQueue = streamingCardQueue
        .catch(() => undefined)
        .then(async () => {
          if (disposed || !(await isPrivateAuthorized())) return;
          let operation = streamingCardHandle ? "update" : "create";
          const requestController = new AbortController();
          streamingCardRequestControllers.add(requestController);
          const timeoutId = setTimeout(() => {
            requestController.abort(new Error("Feishu streaming card request timed out."));
          }, FEISHU_STREAMING_CARD_REQUEST_TIMEOUT_MS);
          try {
            for (
              let index = Math.min(streamingCardSegmentIndex, states.length - 1);
              index < states.length;
              index += 1
            ) {
              if (disposed || !(await isPrivateAuthorized())) return;
              const segmentState = states[index]!;
              operation = streamingCardHandle ? "update" : "create";
              const request = !streamingCardHandle
                ? adapter?.createStreamingReplyCard?.(bot, segmentState, requestController.signal)
                : adapter?.updateStreamingReplyCard?.(
                    bot,
                    streamingCardHandle,
                    segmentState,
                    requestController.signal,
                  );
              const result = await Promise.race([
                request,
                new Promise<never>((_, reject) => {
                  requestController.signal.addEventListener(
                    "abort",
                    () => reject(requestController.signal.reason),
                    { once: true },
                  );
                }),
              ]);
              if (!streamingCardHandle) {
                streamingCardHandle = result ?? null;
                if (!streamingCardHandle) {
                  // Bug 根因：飞书创建接口可能 code=0 却不返回 message_id。若把这种静默失败
                  // 当成成功推进 segmentIndex，未投递的中间段会被永久跳过；必须统一进入退避重试。
                  throw new Error("Feishu create streaming card returned no message_id.");
                }
              }
              if (index < states.length - 1) {
                // 修复原因：当前卡片达到飞书元素预算后必须保留为 sealed 历史段，
                // 后续 block 只写入新卡片，不能把已展示内容再次发送或继续更新旧 message_id。
                streamingCardSegmentIndex = index + 1;
                streamingCardHandle = null;
              }
            }
            if (persistentPrivate) privateDeliveryFailed = false;
            streamingCardLastUpdateAt = Date.now();
            streamingCardConsecutiveFailures = 0;
            streamingCardNextAttemptAt = 0;
          } catch (error) {
            // Bugfix: 第三方卡片只是 best-effort 展示，超时/失败不能阻塞 task_complete、
            // task_error 或 typing 清理等生命周期事件。
            if (persistentPrivate) {
              privateDeliveryFailed = true;
              privateCardDeliveryUnknown = !isRecord(error) || error.deliveryRejected !== true;
            }
            streamingCardConsecutiveFailures += 1;
            const errorMessage = error instanceof Error ? error.message : String(error);
            onDeliveryResult(bot, errorMessage);
            if (
              streamingCardConsecutiveFailures >= FEISHU_STREAMING_CARD_FAILURE_CIRCUIT_THRESHOLD
            ) {
              streamingCardCircuitOpen = true;
              botsLogger.warn(
                undefined,
                `Feishu streaming card circuit opened task=${context.activeTaskId} trigger=${trigger} operation=${operation} failures=${streamingCardConsecutiveFailures}: ${errorMessage}`,
              );
            } else {
              const retryDelayMs =
                FEISHU_STREAMING_CARD_FAILURE_BACKOFF_BASE_MS *
                2 ** (streamingCardConsecutiveFailures - 1);
              streamingCardNextAttemptAt = Date.now() + retryDelayMs;
              botsLogger.warn(
                undefined,
                `Feishu streaming card sync failed task=${context.activeTaskId} trigger=${trigger} operation=${operation} failures=${streamingCardConsecutiveFailures} retryDelayMs=${retryDelayMs}: ${errorMessage}`,
              );
            }
          } finally {
            clearTimeout(timeoutId);
            streamingCardRequestControllers.delete(requestController);
          }
        });
      await streamingCardQueue;
    };
    const sealStreamingCardReply = async (): Promise<void> => {
      if (!streamingCardHandle) {
        return;
      }
      // 修复原因：阻塞交互前的 Agent 输出与交互后的 continuation 属于两个可读段落。
      // 旧实现继续复用同一 message_id，导致问题/Plan 卡夹在中间但后续正文回写到旧卡。
      streamingCardStatus = "sealed";
      await syncStreamingCardReply("seal", true);
      streamingCardHandle = null;
      streamingCardSegmentIndex = 0;
      streamingCardBlocks.length = 0;
      streamingCardStatus = "running";
      streamingCardLastUpdateAt = 0;
    };
    const flushAssistantReplyBuffer = async (force = false) => {
      if (
        getMode() === "summary_changes" ||
        supportsStreamingCardReply() ||
        !assistantReplyBuffer
      ) {
        return;
      }
      const extracted = extractBotAssistantResponseMessages(assistantReplyBuffer, force);
      assistantReplyBuffer = extracted.rest;
      for (const text of extracted.messages) {
        sentAnyAssistantReply = true;
        await sendTaskOutbound(bot, createOutbound(actor, text));
      }
    };
    const handleStreamEventImpl = async (
      event: Exclude<ZCodeStreamEvent, { type: "task_stream_mirror_batch" }>,
      shouldBroadcast: boolean,
    ): Promise<void> => {
      if (persistentPrivate) {
        if (!(await isPrivateAuthorized())) return;
        if (event.type === "task_run_started") {
          privateDeliveryFailed = false;
          privateCardDeliveryUnknown = false;
          user = findBot(await repo.readConfig(), bot.id) ?? user;
          // 桌面/手机轮次只能同步输出，不能凭常驻订阅增加 IM 审批入口。
          imInteractionRun = privateImTraces.has(
            JSON.stringify([streamSubscriptionKey, event.inputId ?? event.traceId]),
          );
          assistantParts = [];
          assistantReplyBuffer = "";
          sentAnyAssistantReply = false;
          assistantPartToolIds.clear();
          toolCalls.clear();
          sentToolCallReplyIds.clear();
          streamingCardHandle = null;
          streamingCardBlocks.length = 0;
          streamingCardSegmentIndex = 0;
          streamingCardStatus = "running";
          streamingCardLastUpdateAt = 0;
          streamingCardConsecutiveFailures = 0;
          streamingCardNextAttemptAt = 0;
          streamingCardCircuitOpen = false;
        }
        if (
          !imInteractionRun &&
          (event.type === "permission_request" || event.type === "elicitation_request")
        )
          return;
      }
      if (context.group) {
        const latest = (await repo.readState()).bots[getBotStateKey(context)];
        const currentBot = findBot(await repo.readConfig(), bot.id);
        if (
          !latest?.group?.enabled ||
          latest.activeTaskId !== context.activeTaskId ||
          latest.group.ownerId !== currentBot?.providerUserId ||
          !currentBot.enabled
        )
          return;
        if (event.type === "turn_steer_status" && event.status !== "drained") {
          for (const id of event.pendingInputIds ?? []) {
            const input = latest.group.inputs?.[id];
            if (!input || input.taskId !== context.activeTaskId) continue;
            await updateGroupInputReaction(
              bot,
              context,
              input.source.messageId,
              event.reason === "session_resumed" ? "discarded" : "cancelled",
            );
            // 话题不再提供排队/Steer 交互；旧运行丢弃事件只更新原输入状态与表情。
            if (latest.group.threadId) continue;
            const locale = await readMessageLocale();
            const text =
              event.reason === "session_resumed"
                ? locale === "en-US"
                  ? "Queued input was discarded after runtime restart; it was not executed."
                  : "排队输入已在运行时重启后丢弃，未执行。"
                : locale === "en-US"
                  ? "Queued input was removed or rejected; it will not execute."
                  : "排队输入已删除或被拒绝，不会执行。";
            const inputActor: BotActor = {
              ...actor,
              providerUserId: input.source.senderId,
              providerMessageId: input.source.messageId,
              mentionedBot: input.source.mentionedBot,
              threadId: input.source.threadId ?? context.group.threadId,
              rootMessageId: input.source.rootMessageId ?? context.group.rootMessageId,
              conversationThreadId: context.group.threadId ?? null,
            };
            await sendOutbound(bot, {
              ...createOutbound(inputActor, text),
              groupTaskId: context.activeTaskId!,
              groupCard: groupCardFor(inputActor, context),
              replyToMessageId: input.source.messageId,
              deliveryId: createHash("sha256")
                .update(`${id}:${event.status}:${event.reason}`)
                .digest("hex"),
            });
          }
          return;
        }
        if (event.type === "task_run_started") resultInputOrigin = event.inputOrigin ?? "desktop";
        if (event.type === "task_run_started" || event.inputId) {
          const source = event.inputId ? latest.group.inputs?.[event.inputId]?.source : undefined;
          // 按本轮可信输入解析，不能把无来源的桌面结果或重试归给群 owner/最近发言者。
          const isTopicReply = !!(source?.threadId ?? latest.group.threadId);
          resultMentionedUserIds = source
            ? [
                ...new Set(
                  (source.messages ?? [source])
                    .filter((item) => !isTopicReply || item.mentionedBot === true)
                    .map((item) => item.senderId),
                ),
              ]
            : undefined;
          if (!resultMentionedUserIds?.length) resultMentionedUserIds = undefined;
          actor = {
            ...actor,
            providerUserId: source?.senderId ?? latest.group.ownerId,
            displayName:
              source?.senderName ?? (resultInputOrigin === "mobile" ? "Mobile Web" : "Desktop"),
            providerMessageId: source?.messageId,
            mentionedBot: source?.mentionedBot,
            threadId: source?.threadId ?? latest.group.threadId,
            rootMessageId: source?.rootMessageId ?? latest.group.rootMessageId,
            conversationThreadId:
              source?.threadId && source.threadId !== latest.group.threadId
                ? (latest.group.threadId ?? null)
                : undefined,
          };
          context.group = { ...latest.group, initiatorId: source?.senderId };
        }
        if (event.type === "task_run_started") {
          await updateGroupInputReaction(bot, context, actor.providerMessageId, "working");
          resultPart = 0;
          assistantParts = [];
          assistantReplyBuffer = "";
          sentAnyAssistantReply = false;
          assistantPartToolIds.clear();
          toolCalls.clear();
          sentToolCallReplyIds.clear();
          await writeContext(context, false, context.activeTaskId);
        }
      }
      if (shouldBroadcast) {
        await broadcastTaskStreamEvent(context, event);
      }
      // Bugfix: 第三方默认回复需要随 AssistantMessageResponse 流式发送；
      // 但 /status Progress 仍然要独立缓存，避免受发送颗粒度影响。
      updateLiveStatusProgress(streamSubscriptionKey, event);
      if (event.type === "agent_message_chunk") {
        assistantParts = appendAssistantMessagePart(assistantParts, {
          type: "content",
          content: event.content,
        });
        if (supportsStreamingCardReply()) {
          appendStreamingCardMessageChunk(event.content);
          await syncStreamingCardReply(event.type, false);
          return;
        }
        if (getMode() !== "summary_changes") {
          assistantReplyBuffer += event.content;
          // 第三方平台消息是离散气泡；formatter 负责把当前 buffer 按长度约束拆成可发送消息。
          await flushAssistantReplyBuffer(false);
        }
        return;
      }
      if (event.type === "agent_thought_chunk") {
        assistantParts = appendAssistantMessagePart(assistantParts, {
          type: "thought",
          content: event.content,
        });
      }
      if (event.type === "tool_call" || event.type === "tool_call_update") {
        if (supportsStreamingCardReply()) {
          appendStreamingCardTool(event.toolId);
        }
        if (!supportsStreamingCardReply()) {
          await flushAssistantReplyBuffer(true);
        }
        // Bugfix: summary_changes 完成消息需要参考 UI latestPart。
        // tool_call_update 可能在缺少 tool_call 首帧时先到，需像 UI 一样补一个 tool-call part 边界。
        if (!assistantPartToolIds.has(event.toolId)) {
          assistantPartToolIds.add(event.toolId);
          assistantParts = appendAssistantMessagePart(assistantParts, {
            type: "tool-call",
            toolId: event.toolId,
          });
        }
      }
      updateBotReplyToolCalls(toolCalls, event);
      if (event.type === "tool_call" && supportsStreamingCardReply()) {
        await syncStreamingCardReply(event.type, true);
      }
      if (event.type === "tool_call_update" && supportsStreamingCardReply()) {
        await syncStreamingCardReply(event.type, isBotToolCallReplyTerminal(event.status));
      }
      if (
        event.type === "tool_call_update" &&
        getMode() === "assistant_toolcalls_changes" &&
        isBotToolCallReplyTerminal(event.status) &&
        !sentToolCallReplyIds.has(event.toolId)
      ) {
        const toolCall = toolCalls.get(event.toolId);
        if (toolCall) {
          sentToolCallReplyIds.add(event.toolId);
          sentAnyAssistantReply = true;
          await sendTaskOutbound(
            bot,
            createOutbound(
              actor,
              formatBotToolCallReply(toolCall, {
                workspacePath: context.workspacePath,
                locale: await readMessageLocale(),
              }),
            ),
          );
        }
      }
      if (event.type === "permission_request") {
        const locale = await readMessageLocale();
        stopTyping(event.taskId);
        await sealStreamingCardReply();
        const { selection, pendingPermissionOptions } = createPermissionSelection(
          event,
          context.workspacePath,
          locale,
        );
        if (!(await approvals.record(context, pendingPermissionOptions))) return;
        context.pendingPermissionOptions = pendingPermissionOptions;
        await broadcastTaskListChange(context, event.taskId, "permission_request", {
          permissionRequest: event,
        });
        const [permissionReply] = await createSelectionReply(actor, selection, locale);
        if (permissionReply) {
          if (shouldUseTransientInteractionCard(bot, user)) {
            // 原因：Feishu 群配置归一化后也会走临时卡分支，不能因此跳过群卡授权字段。
            await upsertTransientInteractionCard(
              bot,
              actor,
              event.taskId,
              context.group
                ? {
                    ...permissionReply,
                    mentionedUserIds: adminAttention.mention(
                      actor,
                      bot.providerUserId,
                      `permission:${event.taskId}:${event.requestId}`,
                    ),
                    groupTaskId: context.activeTaskId!,
                    groupCard: groupCardFor(actor, context),
                  }
                : permissionReply,
            );
          } else {
            await sendTaskOutbound(
              bot,
              context.group
                ? administratorReply(
                    actor,
                    bot,
                    `permission:${event.taskId}:${event.requestId}`,
                    permissionReply,
                  )
                : permissionReply,
            );
          }
        }
        return;
      }
      if (event.type === "permission_response") {
        await clearPermission(context, actor, event.requestId);
        return;
      }
      if (event.type === "elicitation_request") {
        await sealStreamingCardReply();
        await handleElicitationRequest(bot, user, actor, context, event, resultMentionedUserIds);
        return;
      }
      if (event.type === "elicitation_response") {
        await clearPendingElicitationForRequest(context, event.requestId);
        await broadcastTaskListChange(context, event.taskId, "elicitation_resolved", {
          requestId: event.requestId,
        });
        return;
      }
      if (event.type === "task_complete" || event.type === "task_error") {
        if (context.group) {
          await updateGroupInputReaction(
            bot,
            context,
            actor.providerMessageId,
            event.type === "task_error"
              ? "failed"
              : /stop|cancel|interrupt|abort/iu.test(event.stopReason)
                ? "stopped"
                : "done",
          );
        }
        privateImTraces.delete(
          JSON.stringify([streamSubscriptionKey, event.inputId ?? event.traceId]),
        );
        runningTasks.delete(event.taskId);
        liveStatusProgressByStream.delete(streamSubscriptionKey);
        stopTyping(event.taskId);
        const pendingRequestId = context.pendingPermissionOptions?.[0]?.requestId;
        if (pendingRequestId) await clearPermission(context, actor, pendingRequestId);
        if (context.pendingElicitation?.taskId === event.taskId) {
          clearPendingElicitationSelection(context.pendingElicitation);
          await writeContext(
            { ...context, pendingElicitation: undefined },
            false,
            context.activeTaskId,
          );
        }
        const transientCard = transientInteractionCards.get(getActorContextKey(actor));
        if (transientCard?.taskId === event.taskId) {
          const pendingElicitation = context.pendingElicitation;
          await finalizeTransientInteractionCard(
            actor,
            pendingElicitation
              ? createCompletedElicitationOutbound(
                  actor,
                  pendingElicitation,
                  await readMessageLocale(),
                  "cancel",
                )
              : createOutbound(
                  actor,
                  event.type === "task_error"
                    ? formatBotTaskFailureMessage(await readMessageLocale(), event.error)
                    : msg(await readMessageLocale(), "received"),
                ),
          );
        }
        // Bugfix: ZCode Agent 终态事件可能先于 task index/meta 落盘广播到 Bots。
        // 如果这里立刻用旧 meta 更新 sidebar，随后列表再刷新到终态 meta，会出现状态/摘要跳一下。
        // 因此终态广播前短重试读取一次稳定 meta，尽量用同一帧完成 UI 增量更新。
        const completedTask = await readTerminalTaskMeta(context, event.taskId, event.type).catch(
          () => null,
        );
        await broadcastTaskListChange(
          context,
          event.taskId,
          event.type === "task_error" ? "error" : "completed",
          {
            ...(completedTask ? { task: completedTask } : {}),
            ...(event.type === "task_error" ? { error: event.error } : {}),
          },
        );
        if (!context.group && !persistentPrivate) {
          streamSubscriptions.get(streamSubscriptionKey)?.dispose();
          streamSubscriptions.delete(streamSubscriptionKey);
        }
        if (event.type === "task_error") {
          if (supportsStreamingCardReply()) {
            streamingCardStatus = "error";
            if (!hasStreamingCardMessageText()) {
              appendStreamingCardMessages([
                formatBotTaskFailureMessage(await readMessageLocale(), event.error),
              ]);
            }
            await syncStreamingCardReply(event.type, true);
            return;
          }
          await sendTaskOutbound(
            bot,
            createOutbound(
              actor,
              formatBotTaskFailureMessage(await readMessageLocale(), event.error),
            ),
          );
          return;
        }

        if (context.group && /stop|cancel|interrupt|abort/iu.test(event.stopReason)) {
          // 停止通知会触发群内其他机器人继续回复；主聊天与话题统一静默，前面的状态清理仍保留。
          return;
        }
        const mode = getMode();
        const locale = await readMessageLocale();
        // 读快照前可能已有下一轮启动甚至结束；“最后一次”并非本次可发送的文件。
        const latestTurnChangeSummary =
          resultTurnIndex === undefined
            ? null
            : readAssistantTurnChangeSummary(
                await zcodeTaskService
                  .getTaskSnapshot({
                    taskId: event.taskId,
                    workspacePath: context.workspacePath,
                    workspaceIdentity: context.workspaceIdentity,
                  })
                  .catch(() => null),
                resultTurnIndex,
              );
        if (supportsStreamingCardReply()) {
          const changeSummaryMessages = formatBotAssistantReplyBlocks(
            createAssistantReplyBlocks([], new Map(), mode, latestTurnChangeSummary),
            {
              workspacePath: context.workspacePath,
              locale,
            },
          );
          if (changeSummaryMessages.length > 0) {
            appendStreamingCardMessages(changeSummaryMessages);
          }
          streamingCardStatus = "completed";
          await syncStreamingCardReply(event.type, true);
          sentAnyAssistantReply = true;
          return;
        }
        let replyMessages: string[] = [];
        if (mode === "summary_changes") {
          const replyBlocks = createAssistantReplyBlocks(
            assistantParts,
            toolCalls,
            mode,
            latestTurnChangeSummary,
          );
          replyMessages = formatBotAssistantReplyBlocks(replyBlocks, {
            workspacePath: context.workspacePath,
            locale,
          });
        } else {
          await flushAssistantReplyBuffer(true);
          const changeSummaryBlocks = createAssistantReplyBlocks(
            [],
            new Map(),
            mode,
            latestTurnChangeSummary,
          );
          replyMessages = formatBotAssistantReplyBlocks(changeSummaryBlocks, {
            workspacePath: context.workspacePath,
            locale,
          });
        }
        if (replyMessages.length === 0 && !sentAnyAssistantReply) {
          const source = resultSourceCommandId
            ? context.group?.inputs?.[resultSourceCommandId]?.source
            : undefined;
          // 无 @ 续聊允许模型不参与，空输出不能再被“任务已完成”兜底变成抢答。
          if (
            context.group?.threadId &&
            source?.botIdentity &&
            source.mentionedBot === false &&
            !source.messages?.some((message) => message.mentionedBot === true)
          )
            return;
          await sendTaskOutbound(
            bot,
            createOutbound(actor, locale === "en-US" ? "Task completed." : "任务已完成。"),
          );
          return;
        }
        for (const text of replyMessages) {
          sentAnyAssistantReply = true;
          await sendTaskOutbound(bot, createOutbound(actor, text));
        }
      }
    };
    const handleStreamEvent = async (
      event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
      shouldBroadcast: boolean,
    ): Promise<void> => {
      if (disposed || event.taskId !== context.activeTaskId) return;
      if (event.type === "task_stream_mirror_batch") {
        // 批次可能跨输入，只能逐个判定，不能在过滤前广播整个批次。
        for (const op of event.ops) {
          if (op.kind === "stream_event") await handleStreamEvent(op.event, shouldBroadcast);
        }
        return;
      }
      // 常驻同步不代表授权发送自动化结果。先按实际开始的普通轮准入，再进入
      // 缓冲、进度、交互和失败重发的 try/finally；迟到包不能替换正常轮的状态。
      const runId = event.inputId ?? event.traceId;
      if (event.type === "task_run_started") {
        if (event.automationId) {
          closeRun(runId);
          return;
        }
        if (!runId || closedRuns.has(runId) || runId === resultRunId) return;
        resultRunId = runId;
        resultSourceCommandId = event.inputId;
        resultTurnIndex = event.turnIndex;
        liveStatusProgressByStream.delete(streamSubscriptionKey);
      } else if (event.type === "elicitation_response") {
        // 反向 RPC 的回答没有 turn，只能收口当前已展示的提问；带输入号时还要核对原轮。
        if (
          context.pendingElicitation?.requestId !== event.requestId ||
          (event.inputId && event.inputId !== resultRunId) ||
          closedRuns.has(runId)
        )
          return;
      } else if (
        !(event.type === "turn_steer_status" && event.status !== "drained" && context.group)
      ) {
        // 已撤销的排队输入不会有开始事件；由群分支按登记的原始命令更新卡片。
        if (!resultRunId || runId !== resultRunId || closedRuns.has(runId)) return;
        if (event.type === "task_complete" || event.type === "task_error") closeRun(runId);
      }
      try {
        await handleStreamEventImpl(event, shouldBroadcast);
      } finally {
        if (
          persistentPrivate &&
          privateDeliveryFailed &&
          (event.type === "task_complete" || event.type === "task_error") &&
          (await isPrivateAuthorized())
        ) {
          const locale = await readMessageLocale();
          const texts = formatBotAssistantReplyBlocks(
            createAssistantReplyBlocks(assistantParts, toolCalls, "assistant_changes", undefined),
            { workspacePath: context.workspacePath, locale },
          );
          const text =
            texts.join("\n\n") ||
            (event.type === "task_error" ? event.error : msg(locale, "received"));
          const id = randomUUID();
          privateDeliveryFailed = false;
          failedPrivateDeliveries.set(bot.id, {
            id,
            bindingId,
            taskId: context.activeTaskId!,
            message: createOutbound(actor, text),
            sending: false,
          });
          const runtime = runtimeByBotId.get(bot.id);
          setRuntimeStatus({
            botId: bot.id,
            provider: bot.provider,
            status: runtime?.status ?? "idle",
            deliveryRetryId: id,
          });
        }
      }
    };
    let streamEventQueue: Promise<void> = Promise.resolve();
    const enqueueStreamEvent = (
      event: ZCodeStreamEvent | TaskStreamMirrorableEvent,
    ): Promise<void> => {
      const shouldBroadcast = !forwardedTaskEvents.has(event);
      forwardedTaskEvents.add(event);
      const nextStreamEvent = streamEventQueue.then(() =>
        handleStreamEvent(event, shouldBroadcast),
      );
      // Bugfix: ZCode Agent 事件分发不保证等待 async listener。微信这类离散消息如果并发发送，
      // task_complete 的 Change summary 可能抢在前面正文 flush 之前到达客户端，所以这里按任务串行消费。
      streamEventQueue = nextStreamEvent.catch((error: unknown) => {
        botsLogger.warn(
          event.traceId,
          `bot task stream event failed task=${event.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return streamEventQueue;
    };
    const dynamicTaskEvent = (
      zcodeTaskService as Partial<Pick<IZCodeTaskService, "onDynamicTaskEvent">>
    ).onDynamicTaskEvent;
    // Bugfix: 远控/共享 host 场景会通过 workspace+task mirror 分发流事件。
    // 这里优先订阅 workspace 级事件，避免只监听本地 taskId relay 时漏掉 channel 回复。
    const streamDisposable = taskStreamHub.add(
      JSON.stringify([
        getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
        context.activeTaskId,
      ]),
      streamSubscriptionKey,
      (receive) =>
        dynamicTaskEvent
          ? dynamicTaskEvent({
              workspacePath: context.workspacePath,
              workspaceIdentity: context.workspaceIdentity,
              taskId: context.activeTaskId!,
              // Bugfix: Bot channel 使用 direct stream 语义。
              // 手机远控 replayable 的 mirror replay / snapshot gap recovery 会改变 bot 回复边界，
              // 这里使用 bot 专属 continuous 订阅，避免远控恢复逻辑影响飞书/微信等 channel。
              deliveryKind: "bot-channel-continuous",
            })(receive)
          : zcodeTaskService.onDynamicStreamEvent(context.activeTaskId!)(receive),
      enqueueStreamEvent,
    );
    streamSubscriptions.set(streamSubscriptionKey, {
      dispose() {
        disposed = true;
        liveStatusProgressByStream.delete(streamSubscriptionKey);
        streamDisposable.dispose();
      },
    });
    if (!context.group && !persistentPrivate) startTyping(bot, actor, context.activeTaskId);
  }

  async function createSelectionReply(
    actor: BotActor,
    selection: SelectionPrompt,
    locale?: Locale,
    extras: Pick<BotOutboundMessage, "elicitation"> = {},
  ): Promise<BotOutboundMessage[]> {
    const { display, structured, text } = prepareSelection(selection, actor.provider, locale);
    pendingSelectionsByContext.set(getActorContextKey(actor), display);
    return [createOutbound(actor, text, structured, { ...extras, locale })];
  }

  async function handleSelectionCancel(message: BotInboundMessage): Promise<BotOutboundMessage[]> {
    const locale = await readMessageLocale();
    const actorContextKey = getActorContextKey(message.actor);
    const pendingSelection = pendingSelectionsByContext.get(actorContextKey);
    if (message.actor.chatType === "group") {
      const auth = await withAuthorizedContext(message, "message");
      if (!auth.ok) return auth.reply;
      clearPendingSelection(message.actor);
      return createStatusReply(message.actor, auth.context, locale);
    }
    if (pendingSelection?.action === "elicitation.respond") {
      const auth = await withAuthorizedContext(message, "message");
      if (!auth.ok) return auth.reply;
      const pending = auth.context.pendingElicitation;
      if (!pending) {
        clearPendingSelection(message.actor);
        return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
      }
      clearPendingSelection(message.actor);
      return submitPendingElicitation(auth, message.actor, pending, "cancel");
    }
    if (!pendingSelection) {
      const auth = await withAuthorizedContext(message, "message");
      if (auth.ok && auth.context.pendingElicitation) {
        return submitPendingElicitation(
          auth,
          message.actor,
          auth.context.pendingElicitation,
          "cancel",
        );
      }
      return [createOutbound(message.actor, msg(locale, "unknownCommand", { command: "0" }))];
    }
    clearPendingSelection(message.actor);
    const auth = await withAuthorizedContext(message, "message");
    if (!auth.ok) return auth.reply;
    return createStatusReply(message.actor, auth.context, auth.locale);
  }

  function buildRemoteReconnectCommandKey(
    actor: BotActor,
    context: Pick<BotContextState, "workspacePath" | "workspaceIdentity">,
  ): string {
    return [
      actor.botId,
      actor.provider,
      actor.chatId ?? actor.providerUserId,
      getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
    ].join("::");
  }

  async function performRemoteReconnect(
    message: BotInboundMessage,
    auth: Extract<Awaited<ReturnType<typeof withAuthorizedContext>>, { ok: true }>,
  ): Promise<BotOutboundMessage[]> {
    let result: BotRemoteWorkspaceReconnectResult;
    try {
      result = await reconnectRemoteWorkspaceForBot(auth.context);
    } catch (error) {
      result = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!result.ok) {
      return [
        administratorReply(
          message.actor,
          auth.bot,
          "remote",
          createOutbound(
            message.actor,
            msg(auth.locale, "remoteReconnectFailed", {
              workspacePath: auth.context.workspacePath,
              message: result.message ?? "unknown",
            }),
          ),
        ),
      ];
    }
    adminAttention.clear(message.actor, auth.bot.providerUserId, "remote");
    if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
      const draftOptions = await buildInitializedDraftOptions(auth.context);
      await writeContext({ ...auth.context, draftOptions });
    }
    await reconcilePrivateSynchronization(auth.context.botId);
    // 成功重连后统一回完整状态，避免命令完成文案和 /status 内容分裂。
    return createStatusReply(message.actor, auth.context, auth.locale);
  }

  async function handleReconnect(
    message: BotInboundMessage,
    options: {
      onReconnectStart?: (
        auth: Extract<Awaited<ReturnType<typeof withAuthorizedContext>>, { ok: true }>,
      ) => Promise<void>;
    } = {},
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "workspace");
    if (!auth.ok) return auth.reply;
    if (!auth.context.workspaceIdentity) {
      return [createOutbound(message.actor, msg(auth.locale, "remoteReconnectLocal"))];
    }
    if (!deps.remoteWorkspaceService) {
      return [
        createOutbound(
          message.actor,
          msg(auth.locale, "remoteReconnectUnavailable", {
            workspacePath: auth.context.workspacePath,
          }),
        ),
      ];
    }

    const now = Date.now();
    if (!markInboundDelivery(message, recentRemoteReconnectDeliveryAtByKey, now)) return [];

    const reconnectKey = buildRemoteReconnectCommandKey(message.actor, auth.context);
    const pendingReconnect = pendingRemoteReconnectsByKey.get(reconnectKey);
    if (pendingReconnect) {
      await pendingReconnect.catch(() => []);
      return [];
    }
    const recentReconnectAt = recentRemoteReconnectAtByKey.get(reconnectKey);
    if (
      recentReconnectAt !== undefined &&
      now - recentReconnectAt < REMOTE_RECONNECT_DEDUPE_TTL_MS
    ) {
      return [];
    }
    if (await isRemoteWorkspaceConnected(auth.context)) {
      return createStatusReply(message.actor, auth.context, auth.locale);
    }

    // Bugfix: Feishu/Lark/Webhook 这类 provider 可能把同一条 /reconnect 在短时间内重复投递。
    // /reconnect 本身有副作用，必须按 bot+用户+workspace 做幂等，否则会同时出现“已连接”和“正在重连”等互相打架的状态。
    const reconnectPromise = (async () => {
      if (options.onReconnectStart) {
        try {
          await options.onReconnectStart(auth);
        } catch (error) {
          // Bugfix: “正在重连”只是即时状态提示，发送失败不能中断真正的远端重连。
          botsLogger.warn(
            undefined,
            `send reconnect starting failed provider=${message.actor.provider} bot=${message.botId} user=${message.actor.providerUserId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return performRemoteReconnect(message, auth);
    })();
    pendingRemoteReconnectsByKey.set(reconnectKey, reconnectPromise);
    try {
      const replies = await reconnectPromise;
      recentRemoteReconnectAtByKey.set(reconnectKey, Date.now());
      return replies;
    } finally {
      pendingRemoteReconnectsByKey.delete(reconnectKey);
    }
  }

  async function withAuthorizedContext(
    message: BotInboundMessage,
    requestedCommand: BotAuthorizedCommand,
  ): Promise<
    | {
        ok: true;
        config: BotsConfigFile;
        bot: BotConfig;
        user: BotConfig;
        context: BotContextState;
        locale: Locale | undefined;
      }
    | { ok: false; reply: BotOutboundMessage[] }
  > {
    const locale = await readMessageLocale();
    const config = await repo.readConfig();
    const bot = findAuthorizedBot(config, message.actor);
    if (!bot || bot.id !== message.botId) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(locale, "botDisabled"))],
      };
    }
    if (message.actor.chatType !== "private" && !isFeishuBotProvider(bot.provider)) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(locale, "privateChatOnly"))],
      };
    }
    const groupContext =
      message.actor.chatType === "group" ? await readContext(message.actor, bot) : null;
    if (message.actor.chatType === "group") {
      if (!groupContext?.group?.enabled || groupContext.group.ownerId !== bot.providerUserId) {
        return {
          ok: false,
          reply: [
            {
              ...administratorReply(
                message.actor,
                bot,
                "group-disabled",
                createOutbound(message.actor, msg(locale, "groupNotEnabled")),
              ),
              callbackToastOnly: true,
            },
          ],
        };
      }
      if (message.groupCard || message.groupCardAction) {
        const card = message.groupCard;
        if (
          !card ||
          card.chatId !== groupContext.group.chatId ||
          card.threadId !== message.actor.threadId ||
          getBotConversationKey({ botId: bot.id, chatType: "group", ...card }) !==
            getBotStateKey(groupContext) ||
          card.taskId !== groupContext.activeTaskId ||
          card.authorizationId !== groupContext.group.authorizationId
        ) {
          return {
            ok: false,
            reply: [
              {
                ...createOutbound(message.actor, msg(locale, "elicitationExpired")),
                callbackToastOnly: true,
              },
            ],
          };
        }
      }
      adminAttention.clear(message.actor, bot.providerUserId, "group-disabled");
      if (
        requestedCommand === "reply" ||
        (isGroupOwnerCommand(requestedCommand) &&
          message.actor.providerUserId !== bot.providerUserId)
      ) {
        return {
          ok: false,
          reply: [
            {
              ...(requestedCommand === "reply"
                ? createOutbound(message.actor, msg(locale, "groupOwnerOnly"))
                : administratorReply(
                    message.actor,
                    bot,
                    requestedCommand === "approve" && groupContext.pendingPermissionOptions?.[0]
                      ? `permission:${groupContext.activeTaskId}:${groupContext.pendingPermissionOptions[0].requestId}`
                      : "owner-command",
                    createOutbound(message.actor, msg(locale, "groupOwnerOnly")),
                  )),
              callbackToastOnly: true,
            },
          ],
        };
      }
    }
    if (
      groupContext &&
      message.actor.providerUserId === bot.providerUserId &&
      isGroupOwnerCommand(requestedCommand)
    ) {
      adminAttention.clear(message.actor, bot.providerUserId, "owner-command");
    }
    const user = groupContext
      ? {
          ...bot,
          currentOptions: groupContext.group!.currentOptions,
          replyMode: "summary_changes" as const,
        }
      : findBoundUser(bot, message.actor);
    if (!user) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(locale, "userNotBound"))],
      };
    }
    if (!isUserCommandAllowed(user, requestedCommand)) {
      return {
        ok: false,
        reply: [createOutbound(message.actor, msg(locale, "commandNotAllowed"))],
      };
    }
    if (groupContext?.group) {
      const parsed = parseBotCommand(message.commandText ?? message.text);
      const isAnswer =
        message.senderType !== "app" &&
        (Boolean(message.elicitationResponse) ||
          parsed.type === "elicitation.respond" ||
          parsed.type === "elicitation.submit");
      if (
        isAnswer &&
        !canAnswerGroupQuestion(
          message.actor.providerUserId,
          groupContext.group.ownerId,
          groupContext.group.initiatorId,
          groupContext.pendingElicitation?.renderContext?.kind === "plan_approval",
        )
      ) {
        return {
          ok: false,
          reply: [
            {
              ...(groupContext.pendingElicitation?.renderContext?.kind === "plan_approval"
                ? administratorReply(
                    message.actor,
                    bot,
                    `plan:${groupContext.activeTaskId}:${groupContext.pendingElicitation.requestId}`,
                    createOutbound(message.actor, msg(locale, "groupOwnerOnly")),
                  )
                : createOutbound(message.actor, msg(locale, "groupOwnerOnly"))),
              callbackToastOnly: true,
            },
          ],
        };
      }
    }
    const context = groupContext ?? (await readContext(message.actor, bot));
    if (!context) {
      return {
        ok: false,
        reply: [
          administratorReply(
            message.actor,
            bot,
            "workspace",
            createOutbound(message.actor, msg(locale, "noWorkspaceAllowed")),
          ),
        ],
      };
    }
    const synced = context.group
      ? { config, bot, user }
      : await normalizeBotWorkspaceConfig(config, bot, {
          id:
            context.workspaceId ??
            getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
          label: getWorkspaceLabel(context.workspacePath),
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
        });
    if (
      !isWorkspaceAllowed(
        context.workspaceId ?? getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
        synced.user.allowedWorkspaces,
      )
    ) {
      return {
        ok: false,
        reply: [
          administratorReply(
            message.actor,
            bot,
            "workspace",
            createOutbound(message.actor, msg(locale, "workspaceOutOfScope")),
          ),
        ],
      };
    }
    const remoteDisconnectedReply = await blockDisconnectedRemoteWorkspace({
      message,
      context,
      locale,
      requestedCommand,
    });
    if (remoteDisconnectedReply) {
      return { ok: false, reply: remoteDisconnectedReply };
    }
    if (isFeishuBotProvider(bot.provider) && !context.group) {
      // Bugfix: 飞书短命令 typing 现在由同步回复完成后显式删除。
      // 这里必须等 reaction 创建完成，否则 stopInboundTyping 可能先执行，最终留下无法清理的 Typing reaction。
      await sendTyping(bot, message.actor);
    } else if (!context.group) {
      void sendTyping(bot, message.actor);
    }
    return {
      ok: true,
      config: synced.config,
      bot: synced.bot,
      user: groupContext ? user : synced.user,
      context,
      locale,
    };
  }

  async function handleBind(
    message: BotInboundMessage,
    code: string,
  ): Promise<BotOutboundMessage[]> {
    const locale = await readMessageLocale();
    if (message.actor.chatType !== "private") {
      return [createOutbound(message.actor, msg(locale, "bindPrivateOnly"))];
    }
    const key = code.trim().toUpperCase();
    let result!: BotBindResult;
    await writeBotConfig((config) => {
      const next = bindCodes.resolve(config, message.actor, key);
      result = next;
      if (typeof next === "string") return config;
      return { ...config, bots: config.bots.map((item) => (item.id === next.id ? next : item)) };
    }, key);
    if (typeof result === "string") return [createOutbound(message.actor, msg(locale, result))];
    return [
      createOutbound(
        message.actor,
        [msg(locale, "bindSuccess"), buildHelpText(locale, result)].join("\n\n"),
      ),
    ];
  }

  function clearPermissionSelection(actor: BotActor, requestId: string) {
    const key = getActorContextKey(actor);
    if (pendingSelectionsByContext.get(key)?.id === `permission-${requestId}`)
      pendingSelectionsByContext.delete(key);
  }

  async function clearPermission(context: BotContextState, actor: BotActor, requestId: string) {
    if (!(await approvals.clear(context, requestId))) return;
    if (context.pendingPermissionOptions?.[0]?.requestId === requestId)
      context.pendingPermissionOptions = undefined;
    clearPermissionSelection(actor, requestId);
  }

  async function handlePermission(
    message: BotInboundMessage,
    command: BotPermissionCommand,
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "approve");
    if (!auth.ok) return auth.reply;
    const { context, locale } = auth;
    if (!context.activeTaskId) return [createOutbound(message.actor, msg(locale, "noActiveTask"))];
    const choice = resolvePermissionChoice(context.pendingPermissionOptions, command);
    if (typeof choice === "string")
      return [{ ...createOutbound(message.actor, msg(locale, choice)), callbackToastOnly: true }];
    const taskService = await resolveZCodeTaskServiceForContext(context);
    const result = await approvals.respond(message.actor, context, choice, taskService);
    botsLogger.info(
      undefined,
      `permission callback task=${context.activeTaskId} requestId=${choice.requestId} optionId=${choice.optionId} result=${result}`,
    );
    const reply = createOutbound(message.actor, msg(locale, result));
    // 迟到的回执只能提示操作者，不得更新另一张卡片或重启新任务的 typing。
    if (result === "permissionExpired") return [{ ...reply, callbackToastOnly: true }];
    clearPermissionSelection(message.actor, choice.requestId);
    if (result === "permissionHandled") return [{ ...reply, callbackToastOnly: true }];
    await broadcastTaskListChange(context, context.activeTaskId, "permission_resolved", {
      requestId: choice.requestId,
    });
    const currentMenu = context.pendingPermissionOptions?.[0];
    if (currentMenu && currentMenu.requestId !== choice.requestId)
      return [{ ...reply, callbackToastOnly: true }];
    startTyping(auth.bot, message.actor, context.activeTaskId);
    return [reply];
  }

  async function handleStatus(message: BotInboundMessage): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "status");
    if (!auth.ok) {
      return auth.reply;
    }
    // 群内 /status 与配置后的状态回复共用脱敏入口，避免单独分支泄露绝对路径。
    return createStatusReply(message.actor, auth.context, auth.locale);
  }

  async function createStatusReply(
    actor: BotActor,
    context: BotContextState,
    locale: Locale | undefined,
  ): Promise<BotOutboundMessage[]> {
    const text = await buildStatusText(context, locale);
    const display = context.group
      ? text.split(context.workspacePath).join(getWorkspaceLabel(context.workspacePath))
      : text;
    return [createOutbound(actor, display, undefined, { locale })];
  }

  async function buildStatusText(
    context: BotContextState,
    locale: Locale | undefined,
  ): Promise<string> {
    const workspace = (await listWorkspaceRefs()).find((item) => item.id === context.workspaceId);
    const workspaceLabel = workspace?.label ?? context.workspacePath;
    if (!(await isRemoteWorkspaceConnected(context))) {
      const model = formatBotModelSelectionValue(context.draftOptions?.modelSelection);
      return formatBotStatus(locale, workspaceLabel, await readStatusModelLabel(model, context), {
        disconnected: true,
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
      });
    }
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    const tasks = await zcodeTaskService.listTasks({
      workspacePath: context.workspacePath,
      workspaceIdentity: context.workspaceIdentity,
    });
    const activeTask = context.activeTaskId
      ? tasks.find((task) => task.taskId === context.activeTaskId)
      : null;
    const activeTaskSnapshot = context.activeTaskId
      ? await zcodeTaskService
          .getTaskSnapshot({
            taskId: context.activeTaskId,
            workspacePath: context.workspacePath,
            workspaceIdentity: context.workspaceIdentity,
          })
          .catch(() => null)
      : null;
    // 任务列表可能因筛选缺少正在查看的任务，此时以同一任务快照的元数据为准。
    const statusTask = activeTask ?? activeTaskSnapshot?.meta ?? null;
    // 历史快照可能来自定时任务，不能当作当前聊天的进度兜底。
    const latestProgress =
      context.activeTaskId && (!statusTask || taskStatus(statusTask) === "running")
        ? liveStatusProgressByStream.get(taskStreamKey(context))?.text
        : null;
    const workedDurationMs = statusTask
      ? readTaskWorkedDurationMs(activeTaskSnapshot, statusTask)
      : null;
    const activeTaskConfigOptions = context.activeTaskId
      ? await listActiveTaskConfigOptions(context, context.activeTaskId)
      : [];
    const isDraftStatus = context.mode === "draft" || !context.activeTaskId;
    const draftOptions = !statusTask && isDraftStatus ? await ensureDraftOptions(context) : null;
    // Bot Draft 属于 Select：未显式固定模型时只展示目标 Host 当前首选，不把默认值写回配置。
    const draftView = draftOptions
      ? await readModelSelectionView(context, draftOptions.modelSelection)
      : null;
    const taskModel =
      readConfigSelectCurrentValue(activeTaskConfigOptions, "model") ?? statusTask?.model;
    const statusModel =
      taskModel ??
      formatBotModelSelectionValue(
        draftOptions ? resolveDraftModelSelection(draftOptions, draftView) : undefined,
      );
    const model = await readStatusModelLabel(statusModel, context, draftView ?? undefined);
    return formatBotStatus(locale, workspaceLabel, model, {
      disconnected: false,
      task: statusTask,
      workedDurationMs,
      latestProgress,
    });
  }

  async function handleHelp(message: BotInboundMessage): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "help");
    if (!auth.ok) {
      return auth.reply;
    }
    return [
      createOutbound(
        message.actor,
        buildHelpText(
          auth.locale,
          auth.bot,
          auth.context.group
            ? message.actor.providerUserId === auth.context.group.ownerId
              ? "owner"
              : "member"
            : undefined,
        ),
      ),
    ];
  }

  function historyGeneration(context: BotContextState): string {
    const groupKey = JSON.stringify([context.botId, context.group?.chatId]);
    return `${botHistoryEpoch.get(context.botId) ?? 0}:${groupHistoryEpoch.get(groupKey) ?? 0}:${context.group?.backgroundHistory?.revision ?? ""}`;
  }

  async function prepareGroupTopicHistory(
    bot: BotConfig,
    message: BotInboundMessage,
    context: BotContextState,
  ) {
    const messageId = message.actor.providerMessageId!;
    if (!context.group) return {};
    let topicContext: import("@zcode/shared").BotTopicHistoryBatch | undefined;
    let historyError: unknown;

    const generation = historyGeneration(context);
    // 在异步读历史之前固定 revision，不能把等待期间的新背景误当成本轮已读。
    const backgroundRevision = context.group.backgroundHistory?.revision;
    let historyDisabled = false;
    const inputThreadId = message.actor.threadId ?? context.group.threadId;
    const inputRootMessageId = message.actor.rootMessageId ?? context.group.rootMessageId;
    if (inputThreadId) {
      const parent = (await repo.readState()).bots[
        getBotConversationKey({
          botId: bot.id,
          chatType: "group",
          chatId: context.group.chatId,
        })
      ];
      historyDisabled = parent?.group?.historyEnabled === false;
      if (!historyDisabled && topicHistoryReady.get(getBotStateKey(context)) !== generation) {
        const accepted = Object.values(context.group.inputs ?? {}).filter(
          (input) => input.admission === "accepted" && input.source.threadId === inputThreadId,
        );
        const checkpoint = context.group.backgroundHistory
          ? context.group.backgroundHistory.checkpoint
          : accepted.at(-1)?.source.messageId;
        try {
          const reader = providers[bot.provider]?.readTopicHistory;
          if (!reader || !inputRootMessageId) throw new Error("Topic history reader unavailable");
          topicContext = await reader(bot, {
            chatId: context.group.chatId,
            threadId: inputThreadId,
            rootMessageId: inputRootMessageId,
            messageId,
            checkpoint,
          });
          const ingested = new Set(
            accepted.flatMap(
              (input) =>
                input.source.messages?.map((original) => original.messageId) ?? [
                  input.source.messageId,
                ],
            ),
          );
          topicContext.messages = topicContext.messages.filter(
            (item) => !ingested.has(item.id) && item.id !== message.referencedMessage?.messageId,
          );
        } catch (error) {
          botsLogger.warn(
            undefined,
            `topic history preparation failed bot=${bot.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
          // 读取失败必须阻止提交，不能用缺口附件替代必需历史后启动任务。
          topicContext = undefined;
          historyError = error || new Error("Topic history unavailable");
        }
      }
    }
    return {
      topicContext,
      historyError,
      historyDisabled,
      generation,
      backgroundRevision,
    };
  }

  async function submitGroupMessage(
    bot: BotConfig,
    message: BotInboundMessage,
    context: BotContextState,
    prepared: PreparedBotMessageContent,
    locale: Locale | undefined,
    history: Awaited<ReturnType<typeof prepareGroupTopicHistory>>,
    topicBatch?: PreparedTopicMessage[],
    isCurrent = () => true,
  ): Promise<BotOutboundMessage[]> {
    if (!context.group || !context.activeTaskId || !isFeishuBotProvider(bot.provider))
      throw new Error("Group context is missing");
    const service = await resolveZCodeTaskServiceForContext(context);
    if (!service.submitBotGroupInput)
      throw new Error("Runtime does not support group input admission");
    const messageId = message.actor.providerMessageId;
    if (!messageId) throw new Error("Group message ID is required");
    const commandId = botGroupCommandId(bot.id, context.group.chatId, messageId);
    const { topicContext } = history;
    const inputThreadId = message.actor.threadId ?? context.group.threadId;
    const inputRootMessageId = message.actor.rootMessageId ?? context.group.rootMessageId;
    // 历史/附件准备期间控制通道可以停用群；不能用准备前的授权继续提交。
    const admissionContext = (await repo.readState()).bots[getBotStateKey(context)];
    const admissionBot = findBot(await repo.readConfig(), bot.id);
    if (
      !admissionContext?.group?.enabled ||
      !admissionBot?.enabled ||
      admissionContext.group.ownerId !== admissionBot.providerUserId ||
      admissionContext.group.authorizationId !== context.group.authorizationId ||
      admissionContext.activeTaskId !== context.activeTaskId
    )
      throw new Error("Group authorization changed before input admission");
    let attachmentOffset = 0;
    const admittedAttachments: ZCodePromptAttachment[] = [];
    // 多个回调可能在首次接收前已各自准备根引用；提交时再按权威记录去重。
    let rootIncluded = Object.values(admissionContext.group.inputs ?? {}).some(
      (input) => input.admission === "accepted",
    );
    const messages = topicBatch?.map(({ message: original, prepared: material }) => {
      const quote = original.referencedMessage;
      const isRoot = !!inputRootMessageId && quote?.messageId === inputRootMessageId;
      const includeQuote = quote && !(isRoot && rootIncluded);
      const attachmentIndexes: number[] = [];
      let hasRootAttachment = false;
      material.zcodeAttachments.forEach((attachment, index) => {
        const resourceMessageId =
          original.attachments?.[index]?.providerMetadata?.resourceMessageId;
        const rootAttachment = !!inputRootMessageId && resourceMessageId === inputRootMessageId;
        hasRootAttachment ||= rootAttachment;
        // 根引用可能在上一轮接收前就已下载；提交时同时去重资源，不能只隐藏引用正文。
        if (rootAttachment && rootIncluded) return;
        attachmentIndexes.push(admittedAttachments.length);
        admittedAttachments.push(attachment);
      });
      attachmentOffset += material.zcodeAttachments.length;
      if ((isRoot && includeQuote) || hasRootAttachment) rootIncluded = true;
      return {
        messageId: original.actor.providerMessageId!,
        senderId: original.actor.providerUserId,
        mentionedBot: original.mentionedBot === true,
        contentParts: original.contentParts,
        senderName: original.actor.displayName ?? original.actor.providerUserId,
        text: original.text,
        ...(includeQuote ? { conversationQuotes: [quote] } : {}),
        attachmentIndexes,
      };
    });
    // 历史文本附件在各条原始附件之后追加，保留它且不归给后续消息。
    if (topicBatch) admittedAttachments.push(...prepared.zcodeAttachments.slice(attachmentOffset));
    const source = {
      authorizationId: context.group.authorizationId,
      botIdentity: { name: bot.name, ...(message.botOpenId ? { openId: message.botOpenId } : {}) },
      provider: bot.provider,
      botId: bot.id,
      chatId: context.group.chatId,
      threadId: inputThreadId,
      rootMessageId: inputRootMessageId,
      appId: bot.feishuAppId,
      contentParts: message.contentParts,
      senderId: message.actor.providerUserId,
      mentionedBot: message.mentionedBot === true,
      senderName: message.actor.displayName ?? message.actor.providerUserId,
      messageId,
      ...(messages ? { messages } : {}),
      ...(topicContext ? { topicContext } : {}),
    };
    const isFirstTaskInput = !Object.values(context.group.inputs ?? {}).some(
      (input) => input.taskId === context.activeTaskId,
    );
    context.group = {
      ...context.group,
      inputs: {
        ...context.group.inputs,
        [commandId]: { taskId: context.activeTaskId, source, admission: "pending" },
      },
    };
    await writeContext(context);
    await watchTaskStream(bot, message.actor, context, { ...bot, replyMode: "summary_changes" });
    // 原文已经寄存为文本附件；不能再通过来源元信息把整份历史塞进 command frame。
    const { topicContext: archive, ...runtimeSource } = source;
    if (!isCurrent()) return [];
    const ack = await service.submitBotGroupInput({
      taskId: context.activeTaskId,
      commandId,
      content: prepared.content,
      ...(topicBatch
        ? {
            conversationQuotes: messages?.flatMap((entry) => entry.conversationQuotes ?? []) ?? [],
          }
        : message.referencedMessage
          ? { conversationQuotes: [message.referencedMessage] }
          : {}),
      attachments: topicBatch ? admittedAttachments : prepared.zcodeAttachments,
      source: {
        ...runtimeSource,
        ...(archive
          ? {
              topicHistory: {
                checkpoint: archive.checkpoint,
                hasGap: archive.hasGap,
                messageCount: archive.messages.length,
                resourceMessages: archive.messages
                  .filter((record) => record.attachments?.length)
                  .map((record) => ({ messageId: record.id, count: record.attachments!.length })),
              },
            }
          : {}),
      },
    });
    if (ack.status !== "accepted" && ack.status !== "duplicate") {
      context.group.inputs![commandId]!.admission = "rejected";
      await writeContext(context, false, context.activeTaskId);
      throw new Error(ack.message ?? ack.reasonCode ?? "Input rejected");
    }
    if (ack.result?.type !== "inputAccepted") throw new Error("Input admission outcome is unknown");
    adminAttention.clear(message.actor, bot.providerUserId);
    context.group.inputs![commandId]!.admission = "accepted";
    if (context.group.threadId) context.group.topicActive = true;
    await writeContext(context, false, context.activeTaskId);
    if (context.group.threadId && isCurrent() && history.generation) {
      topicHistoryReady.set(getBotStateKey(context), history.generation);
    }
    if (context.group.threadId && isCurrent()) {
      await serializeStateWrite(async () => {
        const state = await repo.readState();
        const current = state.bots[getBotStateKey(context)];
        if (current?.group && isCurrent()) {
          current.group.topicActive = true;
          // 只清除本轮已补读且没有被新背景替换的检查点；准备期间来的背景留给下一轮。
          if (
            history.topicContext &&
            history.backgroundRevision &&
            current.group.backgroundHistory?.revision === history.backgroundRevision
          ) {
            delete current.group.backgroundHistory;
            topicHistoryReady.set(getBotStateKey(current), historyGeneration(current));
          }
        }
        for (const candidate of Object.values(state.bots)) {
          if (candidate.botId === bot.id && candidate.group?.chatId === context.group!.chatId) {
            delete candidate.group.topicAliases?.[context.group!.threadId!];
          }
        }
        await repo.writeState(state);
      });
    }
    if (isFirstTaskInput && service.renameTask) {
      await service
        .renameTask({
          taskId: context.activeTaskId,
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
          title: `${bot.provider === "lark" ? "Lark" : "飞书"} · ${context.group.name}${context.group.threadId ? ` · ${context.group.topicTitle || context.group.threadId}` : ""}`,
        })
        .catch((error: unknown) => {
          // 输入已经被 CLI 接受，标题写入失败不能释放去重并重新执行输入。
          botsLogger.warn(
            undefined,
            `persist group task title failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
    await updateGroupInputReaction(
      bot,
      context,
      messageId,
      ack.result.delivery === "queue" ? "waiting" : "working",
    );
    const replies =
      ack.result.delivery === "queue" && !context.group?.threadId
        ? [
            createOutbound(
              message.actor,
              locale === "en-US" ? "Waiting to run" : "等待执行",
              {
                id: `queue-${commandId}`,
                title: locale === "en-US" ? "Queued" : "已排队",
                action: "queue.cancel",
                showCancel: false,
                options: [
                  {
                    id: `/queue-cancel ${commandId}`,
                    label: locale === "en-US" ? "Cancel" : "取消",
                  },
                ],
              },
              { locale, groupSourceCommandId: commandId, groupTaskId: context.activeTaskId },
            ),
          ]
        : [];
    return replies;
  }

  async function updateGroupInputReaction(
    bot: BotConfig,
    context: BotContextState,
    messageId: string | undefined,
    state: BotGroupInputStatus,
  ): Promise<void> {
    if (!messageId) return;
    try {
      const entry = Object.entries(context.group?.inputs ?? {}).find(
        ([, input]) => input.source.messageId === messageId,
      );
      const inputId = entry?.[0];
      if (inputId && context.group) {
        await queueCards
          .update(queueCardKey(bot.id, context.group, context.activeTaskId, inputId), state)
          .catch((error) => {
            botsLogger.warn(
              undefined,
              `queue card update failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
      // CLI 终态可能早于 admission ACK；表情必须采用保存后的单向状态。
      if (inputId) {
        const latest = (await repo.readState()).bots[getBotStateKey(context)];
        state = latest?.group?.inputs?.[inputId]?.progress?.status ?? state;
      }
      // 合批只合并执行，表情仍属于每条原消息，不能只更新最后一条。
      const messageIds = entry?.[1].source.messages?.map((message) => message.messageId) ?? [
        messageId,
      ];
      await Promise.all(
        messageIds.map((originalId) =>
          providers[bot.provider]?.updateInputReaction?.(
            bot,
            originalId,
            state === "stopped" || state === "discarded" ? "cancelled" : state,
          ),
        ),
      );
    } catch (error) {
      // 表情只是状态投影；平台失败不能把已接受输入变成失败或触发重跑。
      botsLogger.warn(
        undefined,
        `group input reaction update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function cancelGroupInput(
    message: BotInboundMessage,
    sourceCommandId: string,
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "message");
    if (!auth.ok) return auth.reply;
    const group = auth.context.group;
    const input = group?.inputs?.[sourceCommandId];
    // 旧话题排队卡可能仍留在飞书，不能让它操作新话题的停止续接输入。
    if (group?.threadId) {
      return [
        {
          ...createOutbound(
            message.actor,
            auth.locale === "en-US"
              ? "This topic queue card has expired. Use /stop to stop the topic."
              : "该话题排队卡已失效，请使用 /stop 停止话题。",
          ),
          callbackToastOnly: true,
        },
      ];
    }
    if (
      !group ||
      !input ||
      input.taskId !== auth.context.activeTaskId ||
      (message.actor.providerUserId !== group.ownerId &&
        input.source.senderId !== message.actor.providerUserId)
    ) {
      return [
        {
          ...(group && input && input.taskId === auth.context.activeTaskId
            ? administratorReply(
                message.actor,
                auth.bot,
                `queue-cancel:${sourceCommandId}`,
                createOutbound(message.actor, msg(auth.locale, "groupOwnerOnly")),
              )
            : createOutbound(message.actor, msg(auth.locale, "groupOwnerOnly"))),
          callbackToastOnly: true,
        },
      ];
    }
    const taskService = await resolveZCodeTaskServiceForContext(auth.context);
    if (!taskService.cancelBotGroupInput) throw new Error("Runtime cannot cancel queued input");
    const ack = await taskService.cancelBotGroupInput({
      taskId: input.taskId,
      commandId: `cancel-${sourceCommandId}-${message.actor.providerMessageId}`,
      sourceCommandId,
      actorId: message.actor.providerUserId,
      ownerId: group.ownerId,
      botId: auth.bot.id,
      chatId: group.chatId,
    });
    const accepted = ack.status === "accepted" || ack.status === "duplicate";
    if (accepted)
      await updateGroupInputReaction(auth.bot, auth.context, input.source.messageId, "cancelled");
    return [
      createOutbound(
        message.actor,
        accepted
          ? auth.locale === "en-US"
            ? "Queued input cancelled."
            : "已取消该排队输入。"
          : auth.locale === "en-US"
            ? "Input changed or started; cancellation was not applied."
            : "输入已变化或开始执行，未取消。",
      ),
    ];
  }

  function sendPromptInBackground(
    bot: BotConfig,
    actor: BotActor,
    context: BotContextState,
    taskId: string,
    traceId: string,
    content: string,
    attachments: ZCodePromptAttachment[],
    modelSelection?: ModelSelection,
  ): void {
    const imTraceKey = JSON.stringify([taskStreamKey(context, actor), traceId]);
    privateImTraces.add(imTraceKey);
    // 私聊常驻订阅不再随每轮建立；必须在本次输入派发前接管 Typing，
    // 否则回调收尾会将它当作短命令表情立即删除。终态/交互等待沿用原清理路径。
    if (!context.group) startTyping(bot, actor, taskId);
    // Bugfix: Telegram polling 是单循环顺序处理 update。如果这里 await session/prompt，
    // 权限按钮 callback 会一直排队到整轮任务结束，导致用户点 inline keyboard 没反应。
    // 因此 prompt 必须后台跑，polling loop 才能继续接收 /permission 回调。
    void resolveZCodeTaskServiceForContext(context)
      .then((zcodeTaskService) =>
        zcodeTaskService.sendPrompt({
          taskId,
          traceId,
          content,
          attachments: attachments.length > 0 ? attachments : undefined,
          modelSelection,
        }),
      )
      .catch(async (error) => {
        privateImTraces.delete(imTraceKey);
        const message = error instanceof Error ? error.message : String(error);
        const locale = await readMessageLocale();
        const userFacingMessage = formatUserFacingBotError(error, locale);
        runningTasks.delete(taskId);
        stopTyping(taskId);
        await broadcastTaskListChange(context, taskId, "error", {
          error: message,
        });
        await sendOutbound(
          bot,
          createOutbound(
            actor,
            isSessionExpiredError(error)
              ? userFacingMessage
              : msg(locale, "taskFailed", { message: userFacingMessage }),
          ),
        ).catch(() => undefined);
      });
  }

  async function stopTopicRun(
    context: BotContextState,
    executionId: string,
    sourceCommandId?: string,
  ): Promise<void> {
    const taskId = context.activeTaskId;
    if (!taskId) return;
    const key = JSON.stringify([
      getWorkspaceKey(context.workspacePath, context.workspaceIdentity),
      taskId,
      executionId,
    ]);
    const existing = topicStops.get(key);
    if (existing) return existing;
    const stopping = resolveZCodeTaskServiceForContext(context).then(async (service) => {
      if (!service.stopBotTopicExecution) throw new Error("Topic stop is unavailable");
      await service.stopBotTopicExecution({
        taskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
        executionId,
      });
      if (sourceCommandId)
        await serializeStateWrite(async () => {
          const state = await repo.readState();
          const latest = state.bots[getBotStateKey(context)];
          const input = latest?.group?.inputs?.[sourceCommandId];
          if (
            !input ||
            input.taskId !== taskId ||
            input.progress?.status === "done" ||
            input.progress?.status === "failed"
          )
            return;
          input.progress = {
            ...input.progress,
            status: "stopped",
            interruptionReason: "newMessage",
          };
          await repo.writeState(state);
        });
      if (sourceCommandId)
        await deps.broadcastService?.send({ channel: "bots:group-state", payload: {} });
    });
    topicStops.set(key, stopping);
    const release = () => {
      if (topicStops.get(key) === stopping) topicStops.delete(key);
    };
    void stopping.then(release, release);
    return stopping;
  }

  async function cancelGroupTopicInputs(actor: BotActor): Promise<void> {
    // 群级撤销必须覆盖所有话题，包括尚未创建任务、仍在准备历史的输入。
    const states = (await repo.readState()).bots;
    const keys = new Set([...Object.keys(states), ...topicContinuations.keys()]);
    await Promise.all(
      [...keys].flatMap((key) => {
        if (!key.startsWith("[")) return [];
        const [botId, chatId, threadId] = JSON.parse(key) as string[];
        return botId === actor.botId && chatId === actor.chatId && threadId
          ? [cancelTopicInputs({ ...actor, threadId, conversationThreadId: undefined })]
          : [];
      }),
    );
  }

  async function cancelTopicInputs(actor: BotActor): Promise<void> {
    const key = getBotConversationKey(actor);
    topicPreparation.clear(key);
    topicGenerations.set(key, (topicGenerations.get(key) ?? 0) + 1);
    topicHistoryReady.delete(key);
    topicContinuations.get(key)?.cancel();
    const cancelledIds = [...(topicReplies.get(key)?.keys() ?? [])];
    for (const resolve of topicReplies.get(key)?.values() ?? []) resolve([]);
    topicReplies.get(key)?.clear();
    const context = (await repo.readState()).bots[key];
    const bot = findBot(await repo.readConfig(), actor.botId);
    if (context && bot) {
      await Promise.all(
        cancelledIds.map((id) => updateGroupInputReaction(bot, context, id, "cancelled")),
      );
    }
    if (context?.activeTaskId) {
      const service = await resolveZCodeTaskServiceForContext(context);
      if (!service.invalidateBotTopicInputs)
        throw new Error("Topic preparation cancellation is unavailable");
      await service.invalidateBotTopicInputs({
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      });
    }
    await publishTopicPreparation();
  }

  async function admitAutoReplyTurn(message: BotInboundMessage): Promise<boolean> {
    if (
      message.actor.chatType !== "group" ||
      message.groupCardAction ||
      message.elicitationResponse
    )
      return true;
    const id = message.actor.providerMessageId;
    if (!id) return message.senderType !== "app";
    let admitted = false;
    // 新消息 ID 去重不足以阻断两台机器人互答。必须在停止/准备前原子占用次数，
    // 与去重一起持久化；准备失败仍占一次，避免重投、并发和重启绕过上限。
    await serializeStateWrite(async () => {
      const state = await repo.readState();
      const context = state.bots[getBotConversationKey(message.actor)];
      const group = context?.group;
      if (!group?.enabled) {
        admitted = message.senderType !== "app";
        return;
      }
      const bot = findBot(await repo.readConfig(), message.botId);
      if (!bot?.enabled || bot.providerUserId !== group.ownerId) return;
      if (
        !group.autoReplyGuard &&
        message.senderType !== "app" &&
        parseBotCommand(message.commandText ?? message.text).type !== "message"
      ) {
        admitted = true;
        return;
      }
      const guard = group.autoReplyGuard ?? { consecutive: 0, messageIds: [] };
      if (
        guard.messageIds.includes(id) ||
        Object.values(group.inputs ?? {}).some(
          (input) =>
            input.source.messageId === id ||
            input.source.messages?.some((original) => original.messageId === id),
        )
      ) {
        // 真人重试仍走原有准备/命令幂等流程，但不能重复恢复机器人额度。
        admitted = message.senderType !== "app";
        return;
      }
      if (
        message.senderType === "app" &&
        (guard.consecutive >= 5 ||
          (message.actor.threadId ? group.topicActive !== true : message.mentionedBot !== true))
      )
        return;
      group.autoReplyGuard = {
        consecutive: message.senderType === "app" ? guard.consecutive + 1 : 0,
        messageIds: [...guard.messageIds, id],
      };
      await repo.writeState(state);
      admitted = true;
    });
    return admitted;
  }

  async function receiveTopicMessage(message: BotInboundMessage): Promise<BotOutboundMessage[]> {
    const key = getBotConversationKey(message.actor);
    const id = message.actor.providerMessageId;
    if (!id) throw new Error("Topic message identity is missing");
    // 去重必须早于停止副作用；重投的已接收事件不能打断正在运行的新轮。
    const stored = (await repo.readState()).bots[key];
    if (
      Object.values(stored?.group?.inputs ?? {}).some(
        (input) =>
          input.source.messageId === id ||
          input.source.messages?.some((original) => original.messageId === id),
      )
    )
      return [];

    let replies = topicReplies.get(key);
    if (!replies) {
      replies = new Map();
      topicReplies.set(key, replies);
    }
    // 持久化接收去重在 handleMessage；这里只合并同时到达的同一事件。
    if (replies.has(id)) return [];
    const pendingReplies = replies;
    const result = new Promise<BotOutboundMessage[]>((resolve) => pendingReplies.set(id, resolve));
    let continuation = topicContinuations.get(key);
    if (!continuation) {
      const continuationGeneration = topicGenerations.get(key) ?? 0;
      const current = async () => (await repo.readState()).bots[key];
      let observedSourceCommandId: string | undefined;
      continuation = createTopicContinuation<PreparedTopicMessage>({
        readRunningRun: async () => {
          const context = await current();
          if (!context?.activeTaskId) return undefined;
          const service = await resolveZCodeTaskServiceForContext(context);
          if (!service.readBotTopicExecution)
            throw new Error("Topic runtime control is unavailable");
          const execution = await service.readBotTopicExecution({
            taskId: context.activeTaskId,
            workspacePath: context.workspacePath,
            workspaceIdentity: context.workspaceIdentity,
          });
          observedSourceCommandId = execution?.sourceCommandId;
          return execution?.executionId;
        },
        stopAndWait: async (executionId) => {
          const context = await current();
          if (!context?.activeTaskId) throw new Error("Topic task disappeared during stop");
          topicPreparation.setWaitingStop(key, true);
          await publishTopicPreparation();
          try {
            await stopTopicRun(context, executionId, observedSourceCommandId);
          } finally {
            if (continuationGeneration === (topicGenerations.get(key) ?? 0)) {
              topicPreparation.setWaitingStop(key, false);
              await publishTopicPreparation();
            }
          }
        },
        submit: async (batch) => {
          topicPreparation.update(
            key,
            batch.map((entry) => entry.message.actor.providerMessageId!),
            "preparing",
          );
          await publishTopicPreparation();
          const last = batch.at(-1)!;
          const combined = {
            ...last.message,
            text:
              batch.length === 1
                ? last.message.text
                : batch
                    .map(
                      ({ message: original }) =>
                        `${original.actor.displayName || original.actor.providerUserId}: ${original.text}`,
                    )
                    .join("\n\n"),
          };
          const isCurrent = () =>
            batch.every((entry) => entry.generation === (topicGenerations.get(key) ?? 0));
          const outgoing = await handleMessage(combined, batch, isCurrent);
          const context = await current();
          const accepted = Object.values(context?.group?.inputs ?? {}).some(
            (input) =>
              input.admission === "accepted" &&
              input.source.messageId === last.message.actor.providerMessageId,
          );
          if (isCurrent() && !accepted && context) {
            const bot = findBot(await repo.readConfig(), message.botId);
            if (bot)
              await Promise.all(
                batch.map((entry) =>
                  updateGroupInputReaction(
                    bot,
                    context,
                    entry.message.actor.providerMessageId,
                    "failed",
                  ),
                ),
              );
          }
          const ids = batch.map((entry) => entry.message.actor.providerMessageId!);
          if (isCurrent()) {
            if (accepted) topicPreparation.remove(key, ids);
            else
              topicPreparation.update(
                key,
                ids,
                "failed",
                outgoing.map((reply) => reply.text).join("\n"),
              );
            await publishTopicPreparation();
          }
          for (const entry of batch) {
            const messageId = entry.message.actor.providerMessageId!;
            pendingReplies.get(messageId)?.(entry === last ? outgoing : []);
            pendingReplies.delete(messageId);
          }
        },
        failed: async (ids, error) => {
          // 取消后的旧下载/停止异常不得修改新一代消息的状态或表情。
          if (continuationGeneration !== (topicGenerations.get(key) ?? 0)) return;
          topicPreparation.update(
            key,
            ids,
            "failed",
            error instanceof Error ? error.message : String(error),
          );
          await publishTopicPreparation();
          const context = await current();
          const bot = findBot(await repo.readConfig(), message.botId);
          if (context && bot)
            await Promise.all(
              ids.map((id) => updateGroupInputReaction(bot, context, id, "failed")),
            );
          for (const messageId of ids) {
            pendingReplies.get(messageId)?.(
              error instanceof BotReplyError
                ? error.replies
                : [
                    administratorErrorReply(
                      message.actor,
                      bot,
                      error,
                      createOutbound(
                        message.actor,
                        error instanceof Error ? error.message : String(error),
                      ),
                    ),
                  ],
            );
            pendingReplies.delete(messageId);
          }
        },
      });
      topicContinuations.set(key, continuation);
    }
    const generation = topicGenerations.get(key) ?? 0;
    const received = continuation.receive(id, async () => {
      const auth = await withAuthorizedContext(message, "message");
      if (!auth.ok) throw new BotReplyError(auth.reply);
      if (generation !== (topicGenerations.get(key) ?? 0)) throw new Error("Topic input cancelled");
      topicPreparation.add(key, message);
      await publishTopicPreparation();
      await updateGroupInputReaction(auth.bot, auth.context, id, "waiting");
      return {
        message,
        generation,
        prepared: await prepareBotMessageContent(
          auth.bot,
          message,
          auth.locale,
          providers[auth.bot.provider],
        ),
      };
    });
    if (!received) {
      pendingReplies.get(id)?.([]);
      pendingReplies.delete(id);
    }
    const active = continuation;
    void active.settled().finally(() => {
      if (pendingReplies.size === 0 && topicContinuations.get(key) === active) {
        topicContinuations.delete(key);
        topicReplies.delete(key);
      }
    });
    return result;
  }

  async function handleMessage(
    message: BotInboundMessage,
    topicBatch?: PreparedTopicMessage[],
    isCurrent = () => true,
  ): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "message");
    if (!auth.ok) {
      return auth.reply;
    }
    const priorInput =
      auth.context.group && message.actor.providerMessageId
        ? Object.values(auth.context.group.inputs ?? {}).find(
            (input) =>
              input.source.messageId === message.actor.providerMessageId ||
              input.source.messages?.some(
                (item) => item.messageId === message.actor.providerMessageId,
              ),
          )
        : undefined;
    if (priorInput && priorInput.taskId !== auth.context.activeTaskId) {
      return [
        createOutbound(
          message.actor,
          auth.locale === "en-US"
            ? "This message belongs to an earlier task and will not be executed again."
            : "这条消息已关联到此前任务，不会在新任务中重复执行。",
        ),
      ];
    }
    // CLI 重启后幂等窗口可能已变化；持久化接收记录不能只依赖内存事件去重。
    if (priorInput) {
      if (priorInput.admission === "accepted") return [];
      return [
        createOutbound(
          message.actor,
          auth.locale === "en-US"
            ? "This message already has an admission record. Check the task before submitting another request."
            : "这条消息已有接收记录，请先在任务中核对执行状态，不会自动重复提交。",
        ),
      ];
    }
    const history = auth.context.group
      ? await prepareGroupTopicHistory(auth.bot, message, auth.context)
      : {};
    if (history.topicContext && topicBatch) {
      const ids = new Set(topicBatch.map((entry) => entry.message.actor.providerMessageId));
      history.topicContext.messages = history.topicContext.messages.filter(
        (entry) => !ids.has(entry.id),
      );
    }
    if (history.historyDisabled || history.historyError) {
      const en = auth.locale === "en-US";
      const permissionDenied = history.historyError instanceof TopicHistoryPermissionError;
      const platformUrl =
        auth.bot.provider === "lark"
          ? "https://open.larksuite.com/app"
          : "https://open.feishu.cn/app";
      const text = history.historyDisabled
        ? en
          ? "Topic history is disabled. Ask the bound user to enable /history on before using topics."
          : "话题历史已关闭，暂时无法处理话题消息。请绑定用户发送 /history on 后重新 @。"
        : permissionDenied
          ? en
            ? `Topic history permission is missing. No task was submitted. Ask the app administrator to open ${platformUrl}, select this bot app, enable the required application-identity message permissions (including im:message.group_msg), and publish the change. Then mention the bot again.`
            : `机器人缺少话题历史读取权限，未提交任务。请应用管理员打开 ${platformUrl}，选择当前机器人应用，在权限管理中开通应用身份的消息读取权限（包括 im:message.group_msg，获取群组中所有消息），并发布生效后重新 @。无需安装或授权 lark-cli。`
          : en
            ? "Topic history could not be read. No task was submitted. Please retry by mentioning the bot again later."
            : "暂时无法读取话题历史，未提交任务。请稍后重新 @ 重试。";
      return [
        history.historyDisabled
          ? administratorReply(
              message.actor,
              auth.bot,
              "history",
              createOutbound(message.actor, text),
            )
          : createOutbound(message.actor, text),
      ];
    }
    adminAttention.clear(message.actor, auth.bot.providerUserId, "history");
    // commandText 属于单条消息；尾部纯 @ 不能抹掉停止期间批次里其他成员的有效需求。
    const hasRequest = (topicBatch?.map((entry) => entry.message) ?? [message]).some((original) =>
      Boolean(
        (original.commandText ?? original.text).trim() ||
        original.attachments?.length ||
        original.referencedMessage,
      ),
    );
    if (auth.context.group && !hasRequest) {
      const hasBackground = (history.topicContext?.messages.length ?? 0) > 0;
      if (!message.referencedMessage && !hasBackground) {
        return [
          createOutbound(
            message.actor,
            auth.locale === "en-US"
              ? "Please add a request, or reply to the message you want me to handle and mention me."
              : "请补充需求，或回复要处理的消息并 @我。",
          ),
        ];
      }
      // 仅 @ 的输入已有引用或历史附件；补写指令会把系统文案伪装成用户正文。
      // 保留原文中的 @，由标准引用／附件承载材料，不重新解析材料里的命令。
    }
    if (message.referencedMessage) {
      // 原先拼接消息 ID 会诱使模型再次查飞书；标准引用只携带真实原文，并复用 UI 展示。
      const quote = message.referencedMessage.text;
      if (quote.length > CONVERSATION_SELECTION_MAX_TEXT_LENGTH) {
        return [
          createOutbound(
            message.actor,
            auth.locale === "en-US"
              ? "The quoted text is too long. Please quote a shorter passage or attach it as a file."
              : "引用文字过长，请缩小引用范围或作为文件提交。",
          ),
        ];
      }
    }
    let deletedTaskId: string | undefined;
    if (auth.context.mode === "task" && auth.context.activeTaskId) {
      const taskService = await resolveZCodeTaskServiceForContext(auth.context);
      const deletedTaskIds = await taskService.listDeletedTaskIds({
        workspacePath: auth.context.workspacePath,
        workspaceIdentity: auth.context.workspaceIdentity,
      });
      if (deletedTaskIds.includes(auth.context.activeTaskId)) {
        // 桌面软删除只留下 tombstone，CLI 仍可恢复旧 session。
        // Bot 不能只凭 activeTaskId 续跑隐藏任务；先清旧交互，再复用当前草稿有效选择和 V4 首发。
        // 仅以删除记录为准，不能把列表过滤、归档或查询失败当成删除。
        deletedTaskId = auth.context.activeTaskId;
        auth.context = await writeDraftContext(auth.context);
      }
    }
    const elicitationReply = auth.context.group
      ? null
      : await handlePendingElicitationText(auth, message.actor, message.text);
    if (elicitationReply) {
      return elicitationReply;
    }
    if (
      !auth.context.group &&
      auth.context.mode === "task" &&
      auth.context.activeTaskId &&
      (await getContextTaskBlockReason(auth.context))
    ) {
      return [createOutbound(message.actor, msg(auth.locale, "taskRunning"))];
    }
    let preparedMessage: PreparedBotMessageContent;
    try {
      preparedMessage = topicBatch
        ? {
            content: message.text,
            zcodeAttachments: topicBatch.flatMap((entry) => entry.prepared.zcodeAttachments),
          }
        : await prepareBotMessageContent(
            auth.bot,
            message,
            auth.locale,
            providers[auth.bot.provider],
          );
      const historyMaterial = history.topicContext;
      if (auth.context.group && historyMaterial) {
        const attachment = createTopicHistoryAttachment(
          historyMaterial,
          botGroupCommandId(
            auth.bot.id,
            auth.context.group.chatId,
            message.actor.providerMessageId!,
          ),
          auth.context.group.topicTitle || auth.context.group.name,
        );
        if (attachment) preparedMessage.zcodeAttachments.push(attachment);
      }
    } catch (error) {
      return [
        createOutbound(
          message.actor,
          msg(auth.locale, "attachmentRejected", {
            message: formatAttachmentRejectedReason(error, auth.locale),
          }),
        ),
      ];
    }
    if (!isCurrent()) return [];
    if (auth.context.mode === "draft" || !auth.context.activeTaskId) {
      const draftOptions =
        auth.context.draftOptions ?? (await buildInitializedDraftOptions(auth.context));
      // 原因：直接提交旧账号身份会绕过统一解析。只在首次创建前解析原意图；
      // 后续创建、配置和首发固定这份结果；绑定后以 Session 原选择解析下一次新输入。
      const selectionView = await readModelSelectionView(auth.context, draftOptions.modelSelection);
      const submissionModelSelection = draftOptions.modelSelection
        ? selectionView?.effectiveSelection
        : selectionView?.preferredSelection;
      if (
        !submissionModelSelection ||
        (draftOptions.modelSelection && selectionView?.selectionIssue)
      ) {
        throw new BotAdminRequiredError("model", "Bot 无法从目标 Host 解析 Submission 模型");
      }
      const submissionDraftOptions: BotDraftOptions = {
        ...draftOptions,
        modelSelection: {
          providerId: submissionModelSelection.providerId,
          modelId: submissionModelSelection.modelId,
          ...(submissionModelSelection.options
            ? { options: { ...submissionModelSelection.options } }
            : {}),
        },
      };
      const zcodeTaskService = await resolveZCodeTaskServiceForContext(auth.context);
      const task = await zcodeTaskService.createTask({
        workspacePath: auth.context.workspacePath,
        workspaceIdentity: auth.context.workspaceIdentity,
        provider: draftOptions.provider,
        modelSelection: submissionDraftOptions.modelSelection,
        // 修复原因：Bot 旧 createTask 走 legacy session/create，却紧接着用 v4 sendText，
        // 内存标志与 v4 draft 持久化边界不一致，session_input 会触发 FK。改为先创建
        // v4 draft，再沿既有能力校验应用配置，最后通过 v4 sendText 首发。
        v4Create: true,
        ...(auth.context.group ? { permissionScope: "session" as const } : {}),
      });
      const taskTitle = auth.context.group
        ? [
            auth.bot.provider === "lark" ? "Lark" : "飞书",
            auth.context.group.name,
            ...(auth.context.group.threadId
              ? [auth.context.group.topicTitle || auth.context.group.threadId]
              : []),
          ].join(" · ")
        : deriveTaskTitle(preparedMessage.content, preparedMessage.zcodeAttachments);
      const broadcastTask = taskTitle ? { ...task, title: taskTitle } : task;
      const traceId = generateTraceId(task.taskId);
      try {
        await applyDraftConfigOptions(
          { ...auth.context, draftOptions: submissionDraftOptions },
          task.taskId,
          traceId,
        );
      } catch (error) {
        // Bugfix: 初始配置失败时旧流程已把 context 切到 task，留下无法继续的空任务。
        // 在持久化 Bot task 状态前完成配置，并删除临时 task，让用户修正配置后可以直接重试。
        await zcodeTaskService
          .deleteTask({
            taskId: task.taskId,
            workspacePath: auth.context.workspacePath,
            workspaceIdentity: auth.context.workspaceIdentity,
          })
          .catch(() => undefined);
        throw error;
      }
      const context = {
        ...auth.context,
        mode: "task" as const,
        activeTaskId: task.taskId,
        draftOptions: undefined,
      };
      await writeContext(context);
      // Bugfix: Bot 首发不经过 UI 本地 deriveTaskTitle/optimistic cache。
      // 如果 created 广播继续携带 createTask 的空标题，侧栏会一直显示 New task，直到整表刷新。
      await broadcastTaskListChange(context, task.taskId, "created", {
        task: broadcastTask,
      });
      if (deletedTaskId) {
        botsLogger.info(
          undefined,
          `replaced deleted Bot task bot=${auth.bot.id} oldTask=${deletedTaskId} newTask=${task.taskId} workspace=${getWorkspaceKey(context.workspacePath, context.workspaceIdentity)}`,
        );
        // 切换已经持久化；通知失败不能让 callback 释放去重记录并重跑原消息。
        await sendOutbound(
          auth.bot,
          createOutbound(message.actor, msg(auth.locale, "deletedTaskReplaced")),
        ).catch((error: unknown) => {
          botsLogger.warn(
            undefined,
            `deleted task replacement notice failed bot=${auth.bot.id} task=${task.taskId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
      if (context.group)
        return submitGroupMessage(
          auth.bot,
          message,
          context,
          preparedMessage,
          auth.locale,
          history,
          topicBatch,
          isCurrent,
        );
      runningTasks.add(task.taskId);
      await watchTaskStream(auth.bot, message.actor, context, auth.user);
      await broadcastTaskListChange(context, task.taskId, "prompt_sent", {
        task: broadcastTask,
        prompt: {
          content: preparedMessage.content,
          attachments:
            preparedMessage.zcodeAttachments.length > 0
              ? preparedMessage.zcodeAttachments
              : undefined,
          messageId: `bot-${traceId}`,
          sentAt: Date.now(),
        },
      });
      sendPromptInBackground(
        auth.bot,
        message.actor,
        context,
        task.taskId,
        traceId,
        preparedMessage.content,
        preparedMessage.zcodeAttachments,
        submissionDraftOptions.modelSelection,
      );
      return [];
    }
    if (auth.context.group)
      return submitGroupMessage(
        auth.bot,
        message,
        auth.context,
        preparedMessage,
        auth.locale,
        history,
        topicBatch,
        isCurrent,
      );
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(auth.context);
    await zcodeTaskService.resumeTask({
      taskId: auth.context.activeTaskId,
      workspacePath: auth.context.workspacePath,
      workspaceIdentity: auth.context.workspaceIdentity,
    });
    // Bot 只是同一 Session 的输入端。菜单可能过滤无效值，不能拿它反推原选择，
    // 更不能重新套用 Bot 创建默认值。解析只确定本次输入，不在此改写 Session。
    const originalSelection = await zcodeTaskService.getTaskModelSelection({
      taskId: auth.context.activeTaskId,
    });
    const selectionView = originalSelection
      ? await readModelSelectionView(auth.context, originalSelection)
      : null;
    const effectiveSelection = selectionView?.effectiveSelection;
    if (!effectiveSelection || selectionView?.selectionIssue) {
      throw new Error(msg(auth.locale, "sessionModelUnavailable"));
    }
    await broadcastTaskListChange(auth.context, auth.context.activeTaskId, "resumed");
    runningTasks.add(auth.context.activeTaskId);
    await watchTaskStream(auth.bot, message.actor, auth.context, auth.user);
    const traceId = generateTraceId(auth.context.activeTaskId);
    await broadcastTaskListChange(auth.context, auth.context.activeTaskId, "prompt_sent", {
      prompt: {
        content: preparedMessage.content,
        attachments:
          preparedMessage.zcodeAttachments.length > 0
            ? preparedMessage.zcodeAttachments
            : undefined,
        messageId: `bot-${traceId}`,
        sentAt: Date.now(),
      },
    });
    sendPromptInBackground(
      auth.bot,
      message.actor,
      auth.context,
      auth.context.activeTaskId,
      traceId,
      preparedMessage.content,
      preparedMessage.zcodeAttachments,
      effectiveSelection,
    );
    return [];
  }

  async function handleTaskList(message: BotInboundMessage): Promise<BotOutboundMessage[]> {
    const auth = await withAuthorizedContext(message, "task");
    if (!auth.ok) {
      return auth.reply;
    }
    if (message.actor.threadId) return createStatusReply(message.actor, auth.context, auth.locale);
    const blockReason = await getContextTaskBlockReason(auth.context);
    if (blockReason) {
      // Bugfix: 运行中展示 /task 列表会让用户继续点选其它 task，
      // 即使后续切换被拒绝，也会留下误导性的 pending selection。
      return [createOutbound(message.actor, msg(auth.locale, blockReason))];
    }
    const taskEntries = (await listContextTaskSelectionEntries(auth.context, auth.user)).slice(
      0,
      10,
    );
    const key = getActorContextKey(message.actor);
    if (!taskEntries.length) {
      pendingTaskSelectionsByContext.delete(key);
      return [createOutbound(message.actor, msg(auth.locale, "noHistoryTasks"))];
    }
    const activeTask = auth.context.activeTaskId
      ? taskEntries.find(({ task }) => task.taskId === auth.context.activeTaskId)?.task
      : null;
    const selection: SelectionPrompt = {
      id: `task-${Date.now()}`,
      title: msg(auth.locale, "taskSelectTitle", {
        task: activeTask ? `${activeTask.title} (${activeTask.taskId})` : "draft",
      }),
      currentId: auth.context.activeTaskId ?? undefined,
      action: "task.set",
      options: taskEntries.map((entry) => ({
        id: entry.task.taskId,
        label: entry.task.title,
        description: taskStatus(entry.task),
      })),
    };
    // 切换时必须使用展示时的 workspaceIdentity，不能退回仅按路径查找。
    pendingTaskSelectionsByContext.set(
      key,
      new Map(taskEntries.map((entry) => [entry.task.taskId, entry])),
    );
    return createSelectionReply(message.actor, selection, auth.locale);
  }

  async function resolveTaskSelectionEntry(
    message: BotInboundMessage,
    context: BotContextState,
    user: BotConfig,
    value: string,
  ): Promise<BotTaskSelectionEntry | null> {
    const pendingEntry = resolvePendingEntry(
      message.actor,
      "task.set",
      value,
      pendingTaskSelectionsByContext,
    );
    if (context.group && pendingEntry && !context.group.taskIds.includes(pendingEntry.task.taskId))
      return null;
    if (pendingEntry) {
      return pendingEntry;
    }
    const entries = await listContextTaskSelectionEntries(context, user);
    const selected = resolveOptionByValue(
      entries.map((entry) => ({
        id: entry.task.taskId,
        label: entry.task.title,
        entry,
      })),
      value,
    );
    if (selected) {
      return selected.entry;
    }
    // 群历史必须封闭，不能用任意 taskId 绕过候选列表读取其他会话。
    if (context.group) return null;
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    const snapshot = await zcodeTaskService
      .getTaskSnapshot({
        taskId: value.trim(),
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      })
      .catch(() => null);
    return snapshot
      ? {
          task: snapshot.meta,
          workspacePath: context.workspacePath,
          workspaceIdentity: context.workspaceIdentity,
        }
      : null;
  }

  async function getContextTaskBlockReason(
    context: BotContextState,
  ): Promise<
    "taskRunning" | "groupTaskQueued" | "groupTaskInteraction" | "groupTaskDisconnected" | null
  > {
    if (!context.activeTaskId) {
      return null;
    }
    if (context.group) {
      if (context.workspaceIdentity && !(await isRemoteWorkspaceConnected(context)))
        return "groupTaskDisconnected";
      const taskService = await resolveZCodeTaskServiceForContext(context);
      if (!taskService.getBotGroupTaskBlockReason)
        throw new Error("Runtime cannot verify group queue state");
      const reason = await taskService.getBotGroupTaskBlockReason({
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      });
      botsLogger.debug(
        undefined,
        `group task switch check task=${context.activeTaskId} reason=${reason ?? "idle"}`,
      );
      if (reason)
        return reason === "queued"
          ? "groupTaskQueued"
          : reason === "interaction"
            ? "groupTaskInteraction"
            : "taskRunning";
      // 停止或在 Desktop 处理审批后，Bot 卡片缓存可能仍残留；不能让缓存否决 CLI 空闲状态。
      if (context.pendingElicitation || context.pendingPermissionOptions?.length) {
        if (context.pendingElicitation)
          clearPendingElicitationSelection(context.pendingElicitation);
        context.pendingElicitation = undefined;
        const requestId = context.pendingPermissionOptions?.[0]?.requestId;
        if (requestId) await approvals.clear(context, requestId);
        context.pendingPermissionOptions = undefined;
        await writeContext(context, false, context.activeTaskId);
        botsLogger.info(
          undefined,
          `cleared stale group interaction cache task=${context.activeTaskId}`,
        );
      }
      return null;
    }
    if (!runningTasks.has(context.activeTaskId)) {
      return null;
    }
    if (context.workspaceIdentity && !(await isRemoteWorkspaceConnected(context))) {
      // Bugfix: /workspace 这类本地命令只是在切换上下文，不能为了确认旧任务状态而创建远端 runtime。
      // 断连时把内存 running 状态视为不可确认，交给显式 /reconnect 后再恢复查询。
      return null;
    }
    const zcodeTaskService = await resolveZCodeTaskServiceForContext(context);
    const activeTaskSnapshot = await zcodeTaskService
      .getTaskSnapshot({
        taskId: context.activeTaskId,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
      })
      .catch(() => null);
    if (
      activeTaskSnapshot?.meta.status === "completed" ||
      activeTaskSnapshot?.meta.status === "error"
    ) {
      // Bugfix: Bots 进程内 runningTasks 可能因重启/流式终态事件丢失而和持久化状态不一致。
      // ZCode Agent 历史任务的 status 为空也可能只是旧数据，不代表 UI 仍在运行；只有本进程确实发起
      // 且尚未观察到终态的 task 才阻止 /task、/new 等上下文切换。
      runningTasks.delete(context.activeTaskId);
      stopTyping(context.activeTaskId);
      return null;
    }
    return "taskRunning";
  }

  service = {
    async syncAppRuntimePreferences(preferences) {
      await deps.remoteWorkspaceService?.syncAppRuntimePreferences?.(preferences);
    },
    async getStatus() {
      const config = await repo.readConfig();
      const state = await repo.readState();
      return {
        botsCount: config.bots.length,
        enabledBotsCount: config.bots.filter((bot) => bot.enabled).length,
        contextsCount: Object.keys(state.bots).length,
        botRuntime: config.bots.map((bot) => {
          const runtime = runtimeByBotId.get(bot.id);
          return (
            runtime ?? {
              botId: bot.id,
              provider: bot.provider,
              status: bot.enabled ? "idle" : "disabled",
              message: bot.enabled ? "Bot is configured." : "Bot is disabled.",
              offset: state.bots[bot.id]?.telegramOffset,
            }
          );
        }),
      };
    },
    getConfig: () => repo.readConfig(),
    listWorkspaceRefs,
    getUserConfigOptions: listUserConfigOptions,
    beginFeishuRegistration(params) {
      return beginFeishuAppRegistration(params?.domain);
    },
    pollFeishuRegistration(params) {
      return pollFeishuAppRegistration(params);
    },
    beginWeixinRegistration() {
      return beginWeixinQrRegistration();
    },
    pollWeixinRegistration(params) {
      return pollWeixinQrRegistration(params);
    },
    async saveConfig(config) {
      const savedConfig = await writeBotConfig(() => normalizeConfigBots(config));
      clearCandidateCaches();
      telegramRuntime.scheduleRefresh(savedConfig);
      weixinRuntime.scheduleRefresh(savedConfig);
      feishuRuntime.scheduleRefresh(savedConfig);
      return savedConfig;
    },
    async listBots() {
      return (await repo.readConfig()).bots;
    },
    async saveBot(params: BotSaveBotParams) {
      let bot: BotConfig = {
        ...params.bot,
        id: params.bot.id.trim(),
        name: params.bot.name.trim(),
        allowedWorkspaces: normalizeAllowedWorkspaces(params.bot.allowedWorkspaces),
        allowedCommands: normalizeBotCommandPolicy(params.bot.allowedCommands),
        currentOptions: normalizeBotCurrentOptions(params.bot.currentOptions),
        replyMode: normalizeBotReplyGranularity(params.bot.provider, params.bot.replyMode),
      };
      if (params.credentialValue?.trim()) {
        const key = buildBotCredentialKey(bot.id);
        await deps.credentialService.save(key, params.credentialValue.trim());
        bot = { ...bot, credentialRef: key };
      }
      if (params.webhookSecretValue?.trim()) {
        const key = buildBotWebhookSecretKey(bot.id);
        await deps.credentialService.save(key, params.webhookSecretValue.trim());
        bot = { ...bot, webhookSecretRef: key };
      }
      if (params.credentialValue?.trim() || !bot.name.trim()) {
        const adapter = providers[bot.provider];
        const resolveRetryDelaysMs = isFeishuBotProvider(bot.provider) ? [0, 800, 1_800] : [0];
        let resolvedName: string | null | undefined = null;
        let lastResolveNameError: unknown;
        for (const retryDelayMs of resolveRetryDelaysMs) {
          if (retryDelayMs > 0) {
            // Bugfix: 飞书 / Lark 扫码创建应用后，应用信息接口可能短暂不可读；重试后再回填 Bot 名称。
            await delay(retryDelayMs);
          }
          try {
            resolvedName = await adapter?.resolveName?.(bot);
            if (resolvedName?.trim()) {
              break;
            }
          } catch (error) {
            lastResolveNameError = error;
          }
        }
        if (resolvedName?.trim()) {
          bot = { ...bot, name: resolvedName.trim() };
        } else if (lastResolveNameError) {
          botsLogger.warn(
            undefined,
            `resolve bot name failed bot=${bot.id}: ${lastResolveNameError instanceof Error ? lastResolveNameError.message : String(lastResolveNameError)}`,
          );
        }
      }
      bot = normalizeBotConfig(bot);
      const savedConfig = await writeBotConfig((config) => {
        validateBotConfig(config, bot);
        const bots = config.bots.filter((item) => item.id !== bot.id);
        bots.push(bot);
        return { ...config, bots };
      });
      clearCandidateCaches();
      telegramRuntime.scheduleRefresh(savedConfig);
      weixinRuntime.scheduleRefresh(savedConfig);
      feishuRuntime.scheduleRefresh(savedConfig);
      return bot;
    },
    async removeBotSecret(botId: string) {
      const config = await repo.readConfig();
      const bot = findBot(config, botId);
      if (!bot) {
        throw new Error(`Bot not found: ${botId}`);
      }
      if (bot.provider === "telegram") {
        void telegramRuntime.syncCommands({ ...bot, enabled: false });
      }
      if (isFeishuBotProvider(bot.provider)) {
        feishuRuntime.stopWebSocket(bot.id);
      }
      if (bot.provider === "weixin") {
        weixinRuntime.stopPolling(bot.id);
      }
      // Bugfix: 只移除密钥时如果保留旧绑定身份，UI 会显示“已连通”，但运行时已经没有 token 可用。
      // 这里同步清理绑定状态，让 Bot token 行回到可重新添加的状态。
      const nextBot = normalizeBotConfig({
        ...bot,
        credentialRef: undefined,
        webhookSecretRef: undefined,
        providerUserId: undefined,
        displayName: undefined,
        feishuAppId: isFeishuBotProvider(bot.provider) ? undefined : bot.feishuAppId,
      });
      const savedConfig = await writeBotConfig((current) => ({
        ...current,
        bots: current.bots.map((item) => (item.id === bot.id ? nextBot : item)),
      }));
      await serializeStateWrite(async () => {
        const state = await repo.readState();
        delete state.bots[bot.id];
        await repo.writeState(state);
      });
      clearCandidateCaches();
      telegramRuntime.scheduleRefresh(savedConfig);
      weixinRuntime.scheduleRefresh(savedConfig);
      feishuRuntime.scheduleRefresh(savedConfig);
      if (bot.credentialRef) {
        await deps.credentialService.delete(bot.credentialRef);
      }
      if (bot.webhookSecretRef) {
        await deps.credentialService.delete(bot.webhookSecretRef);
      }
      return nextBot;
    },
    async deleteBot(botId: string) {
      const config = await repo.readConfig();
      const bot = findBot(config, botId);
      if (bot?.provider === "telegram") {
        void telegramRuntime.syncCommands({ ...bot, enabled: false });
      }
      if (bot && isFeishuBotProvider(bot.provider)) {
        feishuRuntime.stopWebSocket(bot.id);
      }
      if (bot?.provider === "weixin") {
        weixinRuntime.stopPolling(bot.id);
      }
      await writeBotConfig((current) => ({
        ...current,
        bots: current.bots.filter((item) => item.id !== botId),
      }));
      clearCandidateCaches();
      telegramRuntime.scheduleRefresh();
      weixinRuntime.scheduleRefresh();
      await serializeStateWrite(async () => {
        const state = await repo.readState();
        delete state.bots[botId];
        await repo.writeState(state);
      });
      if (bot?.credentialRef) {
        await deps.credentialService.delete(bot.credentialRef);
      }
      if (bot?.webhookSecretRef) {
        await deps.credentialService.delete(bot.webhookSecretRef);
      }
    },
    async testBot(botId: string): Promise<BotTestResult> {
      const config = await repo.readConfig();
      const bot = findBot(config, botId);
      if (!bot) {
        return { ok: false, message: "Bot not found." };
      }
      const adapter = providers[bot.provider];
      if (!adapter) {
        return {
          ok: false,
          message: `${bot.provider} is reserved for a future version.`,
          provider: bot.provider,
        };
      }
      return { ...(await adapter.test(bot)), provider: bot.provider };
    },
    createBindCode(params) {
      return serializeStateWrite(async () => bindCodes.issue(await repo.readConfig(), params));
    },
    async getGroupMemberNames(params: { botId: string; chatId: string }) {
      const key = getBotConversationKey({ ...params, chatType: "group" });
      const authorize = async () => {
        const bot = findBot(await repo.readConfig(), params.botId);
        const group = (await repo.readState()).bots[key]?.group;
        if (
          !bot?.enabled ||
          !bot.providerUserId ||
          !group?.enabled ||
          group.ownerId !== bot.providerUserId
        )
          throw new Error("Group member names are unavailable for this group");
        return { bot, group };
      };
      const before = await authorize();
      const names =
        (await providers[before.bot.provider]?.getGroupMemberNames?.(before.bot, params.chatId)) ??
        {};
      const after = await authorize();
      // 查询期间停用、重新授权或切换凭据后，旧请求不得将姓名带回新会话。
      if (
        before.group.authorizationId !== after.group.authorizationId ||
        before.bot.providerUserId !== after.bot.providerUserId ||
        before.bot.credentialRef !== after.bot.credentialRef ||
        before.bot.feishuAppId !== after.bot.feishuAppId ||
        before.bot.provider !== after.bot.provider
      )
        throw new Error("Group authorization changed while resolving names");
      return names;
    },
    async validateTopicResource(params) {
      await authorizeTopicResource(params, {
        readState: () => repo.readState(),
        readConfig: () => repo.readConfig(),
      });
    },
    async readTopicResource(params) {
      botsLogger.debug(
        `topic resource read task=${params.taskId} message=${params.messageId} trace=${params.trace?.traceId ?? "none"}`,
      );
      const result = await readAuthorizedTopicResource(params, {
        readState: () => repo.readState(),
        readConfig: () => repo.readConfig(),
        readMessage: async (bot, target, signal) => {
          const reader = providers[bot.provider]?.readTopicResourceMessage;
          if (!reader) throw new Error("Topic resource provider unavailable");
          return reader(bot, target, signal);
        },
        download: async (bot, attachment, target, signal) => {
          const result = await providers[bot.provider]?.downloadAttachment?.(
            bot,
            attachment,
            {
              botId: bot.id,
              provider: bot.provider,
              chatType: "group",
              chatId: target.chatId,
              threadId: target.threadId,
              providerUserId: bot.providerUserId!,
              providerMessageId: target.messageId,
            },
            signal,
          );
          if (!result) throw new Error("Topic resource download unavailable");
          return result;
        },
      });
      if (result.attachment.kind !== "file" && result.attachment.kind !== "image")
        throw new Error("Topic resource format unsupported");
      return {
        kind: result.attachment.kind,
        filename: result.attachment.filename,
        mimeType: result.attachment.mimeType || "application/octet-stream",
        sizeBytes: result.data.byteLength,
        dataBase64: encodeAttachmentData(result.data),
      };
    },
    async getTopicDetails(params) {
      const state = await repo.readState();
      const context =
        state.bots[
          getBotConversationKey({
            botId: params.botId,
            chatId: params.chatId,
            chatType: "group",
            threadId: params.threadId,
          })
        ];
      const workspace = context?.group?.taskWorkspaces?.[params.taskId] ?? context;
      if (
        !context?.group?.taskIds.includes(params.taskId) ||
        !workspace ||
        (workspace.workspaceIdentity?.trim() || workspace.workspacePath) !==
          (params.workspaceIdentity?.trim() || params.workspacePath)
      )
        throw new Error("Topic task scope mismatch");
      const bot = findBot(await repo.readConfig(), params.botId);
      if (!bot || context.group.ownerId !== bot.providerUserId)
        throw new Error("Topic owner scope mismatch");
      const batches = Object.values(context.group.inputs ?? {})
        .filter((input) => input.taskId === params.taskId && input.admission === "accepted")
        .flatMap((input) => (input.source.topicContext ? [input.source.topicContext] : []));
      const parent =
        state.bots[
          getBotConversationKey({ botId: params.botId, chatId: params.chatId, chatType: "group" })
        ];
      const service = await resolveZCodeTaskServiceForContext({ ...context, ...workspace });
      const summaries =
        (await service.readBotTopicSummaries?.({
          taskId: params.taskId,
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
        })) ?? [];
      return {
        messageCount: new Set(batches.flatMap((batch) => batch.messages.map((record) => record.id)))
          .size,
        hasGap: batches.some((batch) => batch.hasGap),
        historyEnabled: parent?.group?.historyEnabled !== false,
        summaries,
      };
    },
    async retryTopicPreparation(params) {
      const key = getBotConversationKey({ ...params, chatType: "group" });
      const context = (await repo.readState()).bots[key];
      const bot = findBot(await repo.readConfig(), params.botId);
      if (!bot?.enabled || !context?.group?.enabled || context.group.ownerId !== bot.providerUserId)
        throw new Error("Topic preparation target is no longer authorized");
      if (context.activeTaskId !== params.taskId) throw new Error("Topic preparation task changed");
      if (
        getWorkspaceKey(context.workspacePath, context.workspaceIdentity) !==
        getWorkspaceKey(params.workspacePath, params.workspaceIdentity)
      )
        throw new Error("Topic preparation workspace changed");
      await topicContinuations.get(key)?.settled();
      // 已提交命令只能查询原接收结果；材料重试不能绕过去重，留下永久准备状态。
      const latest = (await repo.readState()).bots[key];
      if (
        Object.values(latest?.group?.inputs ?? {}).some(
          (input) =>
            input.source.messageId === params.messageId ||
            input.source.messages?.some((original) => original.messageId === params.messageId),
        )
      )
        throw new Error("Topic input was already submitted; preparation cannot be retried");
      const message = topicPreparation.retry(key, params.messageId);
      if (!message) throw new Error("Topic preparation is no longer retryable");
      topicPreparation.update(key, [params.messageId], "preparing");
      await publishTopicPreparation();
      const replies = await service.handleInboundMessage(message);
      for (const reply of replies) await sendOutbound(bot, reply);
    },
    replyToChannel: delivery.replyToChannel,
    reconcileGroupResult: delivery.reconcileGroupResult,
    resendGroupResult: delivery.resendGroupResult,
    async getBotStates() {
      return Object.entries((await repo.readState()).bots).map(([key, context]) => {
        if (!context.group) return context;
        return {
          ...context,
          group: {
            ...delivery.projectDeliveries(key, context.group),
            preparation: topicPreparation.snapshot(key),
          },
        };
      });
    },
    async setGroupEnabled(params: { botId: string; chatId: string; enabled: boolean }) {
      const bot = findBot(await repo.readConfig(), params.botId);
      if (!bot?.providerUserId) throw new Error("Bot owner unavailable");
      await handleGroupActivation(
        {
          botId: bot.id,
          actor: {
            provider: bot.provider,
            botId: bot.id,
            chatType: "group",
            chatId: params.chatId,
            providerUserId: bot.providerUserId,
          },
          text: params.enabled ? "/enable" : "/disable",
        },
        params.enabled,
      );
    },
    async retryPrivateDelivery({ botId, deliveryId }) {
      const failed = failedPrivateDeliveries.get(botId);
      const bot = findBot(await repo.readConfig(), botId);
      const context = (await repo.readState()).bots[botId];
      const recipient =
        bot?.provider === "weixin" ? context?.privateRecipientId : bot?.providerUserId;
      if (
        !failed ||
        failed.id !== deliveryId ||
        failed.sending ||
        !bot?.enabled ||
        context?.privateBindingId !== failed.bindingId ||
        context?.activeTaskId !== failed.taskId ||
        recipient !== failed.message.providerUserId
      )
        throw new Error("Private delivery is no longer available");
      failed.sending = true;
      try {
        await sendOutbound(bot, failed.message);
        if (failedPrivateDeliveries.get(botId) === failed) {
          failedPrivateDeliveries.delete(botId);
          const runtime = runtimeByBotId.get(botId);
          if (runtime)
            setRuntimeStatus({ ...runtime, deliveryRetryId: undefined, deliveryError: undefined });
        }
      } finally {
        failed.sending = false;
      }
    },
    async resetBotState(contextKey: string) {
      await serializeStateWrite(async () => {
        const state = await repo.readState();
        delete state.bots[contextKey];
        await repo.writeState(state);
      });
      await reconcilePrivateSynchronization(contextKey);
    },
    async handleInboundMessage(message: BotInboundMessage) {
      if (shutdownPromise) return [];
      // 会话串行键取 actor.botId。两处身份不一致会绕过同一机器人的入站顺序和权限边界。
      if (message.actor.botId !== message.botId)
        return [createOutbound(message.actor, msg(await readMessageLocale(), "botDisabled"))];
      if (message.senderType === "app") {
        // 机器人只能使用真人已启用的群/话题；原生 @ 可触发普通群输入，不能获取控制权限。
        if (
          message.actor.chatType !== "group" ||
          message.groupCardAction ||
          message.elicitationResponse
        )
          return [];
        const topic = (await repo.readState()).bots[
          getBotConversationKey({ ...message.actor, conversationThreadId: undefined })
        ];
        if (!topic?.group?.enabled) return [];
        if (message.actor.threadId) {
          if (topic.group.topicActive !== true) return [];
        } else if (message.mentionedBot !== true || topic.group.chatMode === "topic") {
          return [];
        }
      }
      message = {
        ...message,
        actor: { ...message.actor, mentionedBot: message.mentionedBot === true },
      };
      if (
        message.actor.chatType === "group" &&
        message.mentionedBot === false &&
        !message.groupCardAction
      ) {
        const topic = (await repo.readState()).bots[
          getBotConversationKey({ ...message.actor, conversationThreadId: undefined })
        ];
        if (
          !message.actor.threadId ||
          topic?.group?.topicActive === false ||
          (!topic?.group?.topicActive &&
            message.topicRootIsCurrentBot !== true &&
            !topicContinuations.has(getBotConversationKey(message.actor)))
        )
          return [];
      }

      if (message.actor.chatType === "group" && message.actor.threadId) {
        const actor: BotActor = { ...message.actor, conversationThreadId: undefined };
        const state = await repo.readState();
        if (!state.bots[getBotConversationKey(actor)]) {
          // alias 仅用于一次性安全迁移检查，不能再把话题路由到默认任务。
          for (const candidate of Object.values(state.bots)) {
            const group = candidate.group;
            if (!group || candidate.botId !== actor.botId || group.chatId !== actor.chatId)
              continue;
            const alias = group.topicAliases?.[actor.threadId!];
            if (!alias) continue;
            // 默认会话可能已切换工作区；迁移检查必须使用旧任务自己的完整工作区身份。
            const workspace = group.taskWorkspaces?.[alias.taskId] ?? candidate;
            const service = await resolveZCodeTaskServiceForContext({ ...candidate, ...workspace });
            if (
              !service.getBotGroupTaskBlockReason ||
              (await service.getBotGroupTaskBlockReason({
                taskId: alias.taskId,
                workspacePath: workspace.workspacePath,
                workspaceIdentity: workspace.workspaceIdentity,
              }))
            ) {
              return [createOutbound(actor, "原话题任务仍在执行，请结束后重新接入话题。")];
            }
          }
        }
        message = { ...message, actor };
      }
      if (message.actor.chatType === "group" && !message.groupCardAction) {
        const parent = (await repo.readState()).bots[
          getBotConversationKey({
            ...message.actor,
            threadId: undefined,
            conversationThreadId: undefined,
          })
        ];
        // 专用话题群根事件可能缺失 thread_id，必须通过原生消息解析，不能进入默认任务。
        if (
          parent?.group?.enabled &&
          parent.group.chatMode === "topic" &&
          !message.actor.threadId
        ) {
          const bot = findBot(await repo.readConfig(), message.botId);
          const resolve = bot && providers[bot.provider]?.resolveTopic;
          if (!bot || !resolve) throw new Error("Topic routing is unavailable");
          message = {
            ...message,
            actor: { ...message.actor, ...(await resolve(bot, message.actor)) },
          };
        }
      }
      if (
        message.actor.chatType === "group" &&
        !message.groupCardAction &&
        !message.elicitationResponse &&
        message.mentionedBot === false &&
        message.contentParts?.some((part) => part.type === "channelMention")
      ) {
        // 已接入话题曾把发给别人的任务也当成新指令；只记录补读边界，不触发停止或 CLI admission。
        if (message.actor.threadId)
          await serializeStateWrite(async () => {
            const state = await repo.readState();
            const current = state.bots[getBotConversationKey(message.actor)];
            if (!current?.group?.enabled || current.group.topicActive !== true) return;
            const accepted = Object.values(current.group.inputs ?? {}).filter(
              (input) => input.admission === "accepted",
            );
            current.group.backgroundHistory = {
              revision: randomUUID(),
              checkpoint: current.group.backgroundHistory
                ? current.group.backgroundHistory.checkpoint
                : accepted.at(-1)?.source.messageId,
            };
            await repo.writeState(state);
          });
        return [];
      }
      // 机器人生成的 slash/审批文字只能作为输入材料，不能进入控制分支。
      const parsedCommand: BotCommand =
        message.senderType === "app"
          ? { type: "message", text: message.text }
          : parseBotCommand(message.commandText ?? message.text);
      const commandType = parsedCommand.type;
      const isGroupControl =
        message.actor.chatType === "group" &&
        (Boolean(message.elicitationResponse) ||
          [
            "queue.cancel",
            "stop",
            "topic.leave",
            "permission.respond",
            "approve",
            "deny",
            "elicitation.respond",
            "elicitation.submit",
          ].includes(commandType));
      const processInbound = async () => {
        if (parsedCommand.type !== "bind") await capturePrivateContextToken(message);
        if (message.elicitationResponse) {
          return handleStructuredElicitationResponse(message, message.elicitationResponse);
        }
        // 机器人正文即使是数字也不能命中真人菜单。
        const command =
          message.senderType === "app"
            ? parsedCommand
            : parsedCommand.type === "message"
              ? (resolvePendingSelectionCommand(message.actor, parsedCommand.text) ?? parsedCommand)
              : parsedCommand.type === "selection.cancel" &&
                  message.actor.provider !== "weixin" &&
                  (message.commandText ?? message.text).trim() === "0"
                ? (clearPendingSelection(message.actor),
                  { type: "message", text: message.text } as const)
                : parsedCommand;
        const weixinActivationReply = await handleWeixinFirstActivation(message, command);
        if (weixinActivationReply) {
          await capturePrivateContextToken(message);
          return weixinActivationReply;
        }
        switch (command.type) {
          case "queue.cancel":
            return cancelGroupInput(message, command.commandId);
          case "group.enable":
            return handleGroupActivation(message, true);
          case "group.disable":
            return handleGroupActivation(message, false);
          case "group.history":
            return handleGroupHistory(message, command.enabled);
          case "selection.cancel":
            return handleSelectionCancel(message);
          case "bind":
            return handleBind(message, command.code);
          case "help":
            return handleHelp(message);
          case "status":
            return handleStatus(message);
          case "reconnect":
            return handleReconnect(message);
          case "new": {
            const auth = await withAuthorizedContext(message, "new");
            if (!auth.ok) return auth.reply;
            if (message.actor.threadId)
              return [
                createOutbound(
                  message.actor,
                  auth.locale === "en-US"
                    ? "Open another topic to start a new task."
                    : "请另开一个话题开始新任务。",
                ),
              ];
            const blockReason = await getContextTaskBlockReason(auth.context);
            if (blockReason) {
              return [createOutbound(message.actor, msg(auth.locale, blockReason))];
            }
            const context = await writeDraftContext(
              auth.context,
              await buildActiveTaskDraftOptions(auth.context),
            );
            return createStatusReply(message.actor, context, auth.locale);
          }
          case "workspace.list": {
            const auth = await withAuthorizedContext(message, "workspace");
            if (!auth.ok) return auth.reply;
            const blockReason = await getContextTaskBlockReason(auth.context);
            if (blockReason) {
              // Bugfix: task 运行中不展示 workspace 选择，避免用户误以为可以切换上下文。
              return [createOutbound(message.actor, msg(auth.locale, blockReason))];
            }
            const synced = await normalizeBotWorkspaceConfig(
              auth.config,
              auth.bot,
              createCurrentWorkspaceRef(auth.context),
            );
            const visibleWorkspaces = filterAllowedWorkspaces(
              synced.workspaces,
              synced.user.allowedWorkspaces,
            );
            const options = visibleWorkspaces.map((workspace) => ({
              id: workspace.id,
              // Bugfix: Telegram/飞书等按钮通道只展示 label，不展示 description。
              // 远端标识必须合进 label，避免 /workspace 列表看不出哪些项目来自远端。
              label: formatWorkspaceOptionLabel(workspace, auth.locale),
            }));
            if (options.length === 0) {
              pendingWorkspaceSelectionsByContext.delete(getActorContextKey(message.actor));
              return [createOutbound(message.actor, msg(auth.locale, "workspaceMissing"))];
            }
            // Bugfix: 远端 workspace 选项必须在展示时保留 workspaceIdentity。
            // Telegram/飞书按钮会把点击变成 /workspace 序号，切换阶段若重新从 settings 解析，
            // current remote context 可能不在候选列表里，最终表现成 /workspace 不支持远端。
            pendingWorkspaceSelectionsByContext.set(
              getActorContextKey(message.actor),
              new Map(visibleWorkspaces.map((workspace) => [workspace.id, workspace])),
            );
            return createSelectionReply(
              message.actor,
              {
                id: `workspace-${Date.now()}`,
                title: msg(auth.locale, "workspaceSelectTitle", {
                  workspace:
                    visibleWorkspaces.find((workspace) => workspace.id === auth.context.workspaceId)
                      ?.label ?? auth.context.workspacePath,
                }),
                currentId: auth.context.workspaceId,
                action: "workspace.set",
                options,
              },
              auth.locale,
            );
          }
          case "workspace.set": {
            const auth = await withAuthorizedContext(message, "workspace");
            if (!auth.ok) return auth.reply;
            const blockReason = await getContextTaskBlockReason(auth.context);
            if (blockReason) {
              return [createOutbound(message.actor, msg(auth.locale, blockReason))];
            }
            const synced = await normalizeBotWorkspaceConfig(
              auth.config,
              auth.bot,
              createCurrentWorkspaceRef(auth.context),
            );
            const workspace =
              resolvePendingEntry(
                message.actor,
                "workspace.set",
                command.value,
                pendingWorkspaceSelectionsByContext,
              ) ??
              resolveWorkspaceByValue(
                synced.workspaces,
                command.value,
                synced.user.allowedWorkspaces,
              );
            if (!workspace)
              return [createOutbound(message.actor, msg(auth.locale, "workspaceMissing"))];
            const context = {
              ...auth.context,
              workspacePath: workspace.workspacePath,
              workspaceIdentity: workspace.workspaceIdentity,
              workspaceId: workspace.id,
            };
            const draftContext = await writeDraftContext(
              context,
              await buildInitializedDraftOptions(context),
            );
            pendingWorkspaceSelectionsByContext.delete(getActorContextKey(message.actor));
            return createStatusReply(message.actor, draftContext, auth.locale);
          }
          case "model.list":
          case "model.provider.set":
          case "model.set": {
            const auth = await withAuthorizedContext(message, "model");
            if (!auth.ok) return auth.reply;
            const target = await readOptionTarget(message, auth);
            if (!target.ok) return target.reply;
            const workspace = target.kind === "task" ? target.task : auth.context;
            const provider =
              target.kind === "task"
                ? normalizeAgentProviderToZCodeAgent(target.task.provider)
                : target.draft.provider;

            if (command.type === "model.set") {
              const pending = resolvePendingSelectionOption(
                message.actor,
                command.type,
                command.value,
              );
              const selection = resolveModelChoice(
                await readModelSelectionView(workspace),
                pending?.id,
                command.value,
                target.kind === "task" ? provider : undefined,
              );
              if (!selection) {
                return [createOutbound(message.actor, msg(auth.locale, "modelMissing"))];
              }
              if (target.kind === "draft") {
                const context = await writeDraftOptions(auth.context, {
                  ...target.draft,
                  modelSelection: selection,
                });
                return createStatusReply(message.actor, context, auth.locale);
              }
              const traceId = generateTraceId(target.taskId);
              const zcodeTaskService = await resolveZCodeTaskServiceForContext(target.task);
              const configOptions = await zcodeTaskService.setModel({
                taskId: target.taskId,
                traceId,
                modelSelection: selection,
              });
              await broadcastTaskConfigSync({
                context: auth.context,
                taskId: target.taskId,
                task: await readContextActiveTaskMeta(auth.context),
                provider,
                configOptions,
              });
              return createStatusReply(message.actor, auth.context, auth.locale);
            }

            // 有显式意图时先解析它；解析失败仍允许从目标 Host 的公开候选中重新选择。
            const intent = target.kind === "draft" ? target.draft.modelSelection : undefined;
            const selectedView = intent ? await readModelSelectionView(workspace, intent) : null;
            const view = selectedView ?? (await readModelSelectionView(workspace));
            const currentValue =
              target.kind === "task"
                ? (readConfigSelectCurrentValue(target.configOptions, "model") ?? target.task.model)
                : formatBotModelSelectionValue(
                    resolveDraftModelSelection(target.draft, intent ? selectedView : view),
                  );
            if (command.type === "model.list") {
              const selection = createModelProviderSelection(
                view,
                currentValue,
                provider,
                auth.locale,
              );
              return selection
                ? createSelectionReply(message.actor, selection, auth.locale)
                : [createOutbound(message.actor, msg(auth.locale, "modelProviderMissing"))];
            }
            const pending = resolvePendingSelectionOption(
              message.actor,
              command.type,
              command.value,
            );
            const options = resolveModelProviderChoice(view, pending, command.value);
            if (!options?.length) {
              return [
                createOutbound(
                  message.actor,
                  msg(auth.locale, options ? "modelMissing" : "modelProviderMissing"),
                ),
              ];
            }
            return createSelectionReply(
              message.actor,
              createModelSelection(options, currentValue, auth.locale),
              auth.locale,
            );
          }
          case "mode.list":
          case "mode.set":
          case "thoughtLevel.list":
          case "thoughtLevel.set": {
            const commandName =
              command.type === "mode.list" || command.type === "mode.set" ? "mode" : "thoughtLevel";
            const auth = await withAuthorizedContext(message, commandName);
            if (!auth.ok) return auth.reply;
            if (commandName === "mode" && !auth.context.group) {
              return [createOutbound(message.actor, msg(auth.locale, "modeLocked"))];
            }
            const target = await readOptionTarget(message, auth);
            if (!target.ok) return target.reply;
            const missing = commandName === "mode" ? "modeMissing" : "thoughtLevelMissing";
            const listing = command.type === "mode.list" || command.type === "thoughtLevel.list";
            let choices: ConfigChoices | undefined;
            let draftSelection: ModelSelection | undefined;
            if (target.kind === "draft") {
              // 草稿只从当前模型提供思考档位，模式不从工作区或旧任务推导。
              if (commandName === "thoughtLevel") {
                const view = await readModelSelectionView(
                  auth.context,
                  target.draft.modelSelection,
                );
                draftSelection = resolveDraftModelSelection(target.draft, view);
                choices = draftReasoningChoices(draftSelection, view);
              }
            } else {
              const provider = listing
                ? normalizeAgentProviderToZCodeAgent(target.task.provider)
                : target.task.provider;
              const source =
                commandName === "mode" && target.task.provider
                  ? await listUserConfigOptions({
                      workspacePath: target.task.workspacePath,
                      workspaceIdentity: target.task.workspaceIdentity,
                      provider: provider ?? target.task.provider,
                    })
                  : target.configOptions;
              const currentId =
                readConfigSelectCurrentValue(target.configOptions, commandName) ??
                (commandName === "mode" ? target.task.mode : undefined);
              choices = taskConfigChoices(commandName, source, currentId, provider, auth.locale);
            }
            if (listing) {
              return choices?.options.length
                ? createSelectionReply(
                    message.actor,
                    createConfigSelection(commandName, choices, auth.locale),
                    auth.locale,
                  )
                : [createOutbound(message.actor, msg(auth.locale, missing))];
            }
            const pending = resolvePendingSelectionOption(
              message.actor,
              command.type,
              command.value,
            );
            const value = resolveConfigChoice(
              choices,
              pending,
              command.value,
              target.kind === "draft",
            );
            if (target.kind === "draft") {
              if (value === undefined || !draftSelection) {
                return [createOutbound(message.actor, msg(auth.locale, missing))];
              }
              const context = await writeDraftOptions(auth.context, {
                ...target.draft,
                modelSelection: {
                  ...draftSelection,
                  options: { ...draftSelection.options, reasoningLevel: value },
                },
              });
              return createStatusReply(message.actor, context, auth.locale);
            }
            if (value === undefined || !choices) {
              return [createOutbound(message.actor, msg(auth.locale, missing))];
            }
            const traceId = generateTraceId(target.taskId);
            const zcodeTaskService = await resolveZCodeTaskServiceForContext(auth.context);
            const configOptions = await zcodeTaskService.setConfigOption({
              taskId: target.taskId,
              traceId,
              configId: choices.id,
              value,
            });
            await broadcastTaskConfigSync({
              context: auth.context,
              taskId: target.taskId,
              task: await readContextActiveTaskMeta(auth.context),
              provider: target.task.provider,
              configOptions,
            });
            return createStatusReply(message.actor, auth.context, auth.locale);
          }
          case "task.list":
            return handleTaskList(message);
          case "task.set": {
            const auth = await withAuthorizedContext(message, "task");
            if (!auth.ok) return auth.reply;
            if (message.actor.threadId)
              return createStatusReply(message.actor, auth.context, auth.locale);
            const taskEntry = await resolveTaskSelectionEntry(
              message,
              auth.context,
              auth.user,
              command.value,
            );
            if (!taskEntry) return [createOutbound(message.actor, msg(auth.locale, "taskMissing"))];
            const { task } = taskEntry;
            const blockReason =
              auth.context.activeTaskId !== task.taskId
                ? await getContextTaskBlockReason(auth.context)
                : null;
            if (blockReason) {
              // Bugfix: 运行中的旧 task 已经建立了第三方 stream 订阅。
              // 如果此时允许 /task 改写 activeTaskId，后续输入会落到新 task，
              // 但旧 task 输出仍会继续回到同一 bot 会话，用户会误以为消息串线。
              return [createOutbound(message.actor, msg(auth.locale, blockReason))];
            }
            const nextContext = {
              ...auth.context,
              workspacePath: taskEntry.workspacePath,
              workspaceIdentity: taskEntry.workspaceIdentity,
              workspaceId: getWorkspaceKey(taskEntry.workspacePath, taskEntry.workspaceIdentity),
              mode: "task",
              activeTaskId: task.taskId,
            } satisfies BotContextState;
            await writeContext(nextContext);
            if (auth.context.activeTaskId !== nextContext.activeTaskId)
              stopGroupSynchronization(auth.context);
            await restoreGroupSynchronization(nextContext);
            pendingTaskSelectionsByContext.delete(getActorContextKey(message.actor));
            return createStatusReply(message.actor, nextContext, auth.locale);
          }
          case "reply.list":
          case "reply.set": {
            const auth = await withAuthorizedContext(message, "reply");
            if (!auth.ok) return auth.reply;
            if (command.type === "reply.list") {
              return createSelectionReply(
                message.actor,
                createReplySelection(auth.bot, auth.locale),
                auth.locale,
              );
            }
            const replyMode = resolveReplyGranularityByValue(command.value, auth.bot.provider);
            if (!replyMode)
              return [createOutbound(message.actor, msg(auth.locale, "replyMissing"))];
            await service.saveBot({ bot: { ...auth.bot, replyMode } });
            return createStatusReply(message.actor, auth.context, auth.locale);
          }
          case "topic.leave": {
            const auth = await withAuthorizedContext(message, "workspace");
            if (!auth.ok) return auth.reply;
            if (!auth.context.group?.threadId)
              return [
                createOutbound(
                  message.actor,
                  auth.locale === "en-US"
                    ? "Use /leave inside a topic."
                    : "请在话题中使用 /leave。",
                ),
              ];
            await cancelTopicInputs(message.actor);
            await serializeStateWrite(async () => {
              const state = await repo.readState();
              const current = state.bots[getBotStateKey(auth.context)];
              if (current?.group) current.group.topicActive = false;
              await repo.writeState(state);
            });
            if (auth.context.activeTaskId) {
              const service = await resolveZCodeTaskServiceForContext(auth.context);
              const target = {
                taskId: auth.context.activeTaskId,
                workspacePath: auth.context.workspacePath,
                workspaceIdentity: auth.context.workspaceIdentity,
              };
              if (!service.readBotTopicExecution || !service.stopBotTopicExecution)
                throw new Error("Topic runtime control is unavailable");
              const executionId = await service.readBotTopicExecution(target);
              if (executionId) await stopTopicRun(auth.context, executionId.executionId);
            }
            return [
              createOutbound(
                message.actor,
                auth.locale === "en-US"
                  ? "Left this topic. Mention me to resume the same task."
                  : "已退出话题。再次 @我可继续原任务。",
              ),
            ];
          }
          case "stop": {
            const auth = await withAuthorizedContext(message, "stop");
            if (!auth.ok) return auth.reply;
            if (auth.context.group?.threadId) await cancelTopicInputs(message.actor);
            if (!auth.context.activeTaskId) {
              return [createOutbound(message.actor, msg(auth.locale, "noActiveTask"))];
            }
            try {
              const zcodeTaskService = await resolveZCodeTaskServiceForContext(auth.context);
              if (auth.context.group?.threadId) {
                if (!zcodeTaskService.readBotTopicExecution)
                  throw new Error("Topic runtime control is unavailable");
                const executionId = await zcodeTaskService.readBotTopicExecution({
                  taskId: auth.context.activeTaskId,
                  workspacePath: auth.context.workspacePath,
                  workspaceIdentity: auth.context.workspaceIdentity,
                });
                if (executionId) await stopTopicRun(auth.context, executionId.executionId);
              } else await zcodeTaskService.stopGeneration({ taskId: auth.context.activeTaskId });
            } catch (error) {
              const messageText = error instanceof Error ? error.message : String(error);
              return [
                createOutbound(
                  message.actor,
                  msg(auth.locale, "taskFailed", { message: messageText }),
                ),
              ];
            }
            runningTasks.delete(auth.context.activeTaskId);
            stopTyping(auth.context.activeTaskId);
            await broadcastTaskListChange(auth.context, auth.context.activeTaskId, "updated");
            // 群聊成功停止只更新状态，避免状态卡再次触发机器人互答。
            return auth.context.group
              ? []
              : createStatusReply(message.actor, auth.context, auth.locale);
          }
          case "permission.respond":
          case "approve":
          case "deny":
            return handlePermission(message, command);
          case "elicitation.respond": {
            const auth = await withAuthorizedContext(message, "message");
            if (!auth.ok) return auth.reply;
            return handlePendingElicitationValue(auth, message.actor, command.value);
          }
          case "elicitation.submit": {
            const auth = await withAuthorizedContext(message, "message");
            if (!auth.ok) return auth.reply;
            const pending = auth.context.pendingElicitation;
            if (!pending) {
              return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
            }
            if (message.actor.provider !== "weixin") {
              // Bugfix: 非微信通道的“完成”应从带 token 的按钮进入 elicitation.respond。
              // 直接 /elicitation submit 没有轮次标识，可能误提交上一轮 AskUserQuestion。
              return [createOutbound(message.actor, msg(auth.locale, "elicitationExpired"))];
            }
            return submitPendingElicitation(
              auth,
              message.actor,
              pending,
              "accept",
              buildBotElicitationContent(pending),
            );
          }
          case "unknown":
            return [
              createOutbound(
                message.actor,
                msg(await readMessageLocale(), "unknownCommand", {
                  command: command.name,
                }),
              ),
            ];
          case "message":
            return handleMessage(message);
        }
      };
      if (!(await admitAutoReplyTurn(message))) return [];
      const replies =
        message.actor.chatType === "group" && message.actor.threadId && commandType === "message"
          ? await receiveTopicMessage(message)
          : await enqueueInboundProcessing(message.actor, processInbound, isGroupControl);
      if (message.actor.chatType !== "group") return replies;
      const current = (await repo.readState()).bots[getBotConversationKey(message.actor)];
      return replies.map((reply) =>
        reply.selection && current?.group?.authorizationId
          ? {
              ...reply,
              threadId: message.actor.threadId ?? current.group.threadId,
              rootMessageId: message.actor.rootMessageId ?? current.group.rootMessageId,
              groupCard: groupCardFor(message.actor, current),
            }
          : reply,
      );
    },
    async handleProviderCallback(provider: BotProvider, payload: unknown) {
      return (await processProviderCallback(provider, payload)).replies;
    },
    async handleProviderCallbackResponse(provider: BotProvider, payload: unknown) {
      return processProviderCallback(provider, payload);
    },
    disposeAll() {
      void service.disposeAllAndWait().catch((error: unknown) => {
        botsLogger.warn(
          undefined,
          `dispose Bot runtimes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
    disposeAllAndWait() {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      memoryDiagnostics.dispose();
      // 材料下载可能晚于 Host 关闭返回；先同步失效，再回收上传侧的取消代次。
      topicPreparation.clear();
      const pendingTopicKeys = [...topicContinuations.keys()];
      for (const key of pendingTopicKeys) {
        topicGenerations.set(key, (topicGenerations.get(key) ?? 0) + 1);
        topicContinuations.get(key)?.cancel();
        for (const resolve of topicReplies.get(key)?.values() ?? []) resolve([]);
        topicReplies.get(key)?.clear();
      }
      const cancelUploads = (async () => {
        const states = (await repo.readState()).bots;
        await Promise.all(
          pendingTopicKeys.map(async (key) => {
            const context = states[key];
            if (!context?.activeTaskId) return;
            const taskService = await resolveZCodeTaskServiceForContext(context);
            await taskService.invalidateBotTopicInputs?.({
              taskId: context.activeTaskId,
              workspacePath: context.workspacePath,
              workspaceIdentity: context.workspaceIdentity,
            });
          }),
        );
      })();
      for (const controller of streamingCardRequestControllers) {
        controller.abort(new Error("Bot service disposed."));
      }
      streamingCardRequestControllers.clear();
      for (const subscription of streamSubscriptions.values()) {
        subscription.dispose();
      }
      streamSubscriptions.clear();
      taskStreamHub.dispose();
      if (privateRecoveryTimer) clearInterval(privateRecoveryTimer);
      privateImTraces.clear();
      privateWatches.clear();
      failedPrivateDeliveries.clear();
      transientInteractionCards.clear();
      adminAttention.clear();
      for (const intervalId of typingIntervals.values()) {
        clearInterval(intervalId);
      }
      typingIntervals.clear();
      for (const [taskId] of typingTargets) {
        stopTyping(taskId);
      }
      runningTasks.clear();
      liveStatusProgressByStream.clear();
      pendingRemoteReconnectsByKey.clear();
      recentRemoteReconnectAtByKey.clear();
      recentRemoteReconnectDeliveryAtByKey.clear();
      recentInboundDeliveryAtByKey.clear();
      inboundProcessingQueuesByContext.clear();
      // Bugfix：host 的异步资源回收会优先调用 disposeAllAndWait。保留统一 Promise，确保并发关闭
      // 只执行一次，并在返回前等三类 Provider runtime 的请求、WebSocket 和跨进程锁全部收口。
      // 修复 ENOTEMPTY 竞态（task-23 / release 门禁）：disposeAll 是 sync 且派发 detached 的
      // disposeAllAndWait，调用方不 await 时 readState 的惰性 v3 写入会在 teardown 后落盘。
      // shutdownPromise 收口前必须排空串行写链（stateWriteTail），保证返回时仓库已无在途写。
      shutdownPromise = Promise.allSettled([
        cancelUploads,
        stateWriteTail,
        telegramRuntime.dispose(),
        weixinRuntime.dispose(),
        feishuRuntime.dispose(),
      ]).then(() => undefined);
      return shutdownPromise;
    },
  };
  if (runStartupBackgroundTasks) {
    // 远端连接没有 Bot 专属事件源；只检查已存在的连接，不建立额外连接或重放历史。
    privateRecoveryTimer = setInterval(() => {
      if (shutdownPromise || privateRecoveryPending) return;
      privateRecoveryPending = true;
      void repo
        .readState()
        .then(async (state) => {
          for (const context of Object.values(state.bots))
            if (!context.group) await reconcilePrivateSynchronization(context.botId);
        })
        .catch(() => botsLogger.warn(undefined, "Private Bot recovery state unavailable"))
        .finally(() => {
          privateRecoveryPending = false;
        });
    }, 10_000);
    privateRecoveryTimer.unref();
    void telegramRuntime.refresh();
    void weixinRuntime.refresh();
    void feishuRuntime.refresh();
    void ensureBotStorageMigrated()
      .then(async () => {
        for (const context of Object.values((await repo.readState()).bots)) {
          await restoreGroupSynchronization(context);
          if (!context.group) await reconcilePrivateSynchronization(context.botId);
        }
      })
      .catch((error: unknown) => {
        // 首次读取失败必须可见，不能产生未处理 rejection；交互入口仍直接收到该错误。
        botsLogger.error(
          undefined,
          `Bot storage initialization failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }
  return service;
}
