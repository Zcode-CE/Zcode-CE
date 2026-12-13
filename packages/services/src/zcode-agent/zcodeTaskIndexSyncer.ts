// Modified by ZCode: 同步器按工作区管理运行时代际，摘要和配置订阅各自接入，共享索引和广播。
import {
  getZCodeUserVisibleMessages,
  isZCodeGoalContinuationReminderText,
  isZCodeModelOnlySyntheticUserMessage,
  resolveWorkspaceKey,
  type ZCodeTaskMeta,
  type ZCodeMessagePart,
  type ZCodeSessionStateSnapshot,
  type ZCodeWorkspaceEvent,
  type ZCodeWorkspaceTaskListChanged,
} from "@zcode/shared";
import {
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  workspaceConfigTopic,
  workspaceConfigTopicFrameSchema,
  TopicWireFrameAssembler,
  type SessionsIndexTopicFrame,
  type WorkspaceConfigTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { Emitter, type Event } from "@zcode/rpc";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { ZCodeWorkspaceEventSubscriptionParams } from "#src/session/zcodeTaskListTypes.js";
import type {
  IZCodeAgentService,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { buildMetaFromSnapshot, createTaskIndexSessions } from "./zcodeTaskIndexSessions.js";
import {
  createTaskIndexTopic,
  type TaskIndexSubscription,
  type TaskIndexTopic,
} from "./zcodeTaskIndexTopic.js";

const logger = createServiceLogger("zcode-task-index-syncer");

type WorkspaceEventInput = string | ZCodeWorkspaceEventSubscriptionParams;

interface WorkspaceBroadcastTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string;
}

export interface ZCodeTaskIndexTerminalEvent {
  target: ZCodeAgentSessionTarget;
  /** v4 phase 终态映射：completedSuccess/completedInterrupted → turn.completed；error → turn.failed。 */
  kind: "turn.completed" | "turn.failed";
}

export interface ZCodeTaskIndexReadyEvent {
  target: ZCodeAgentSessionTarget;
  /** v4 phase 终态映射：agent 收口后可接受下一条输入的 ready 边界。 */
  reason: "prompt_completed" | "prompt_failed";
}

export interface ZCodeTaskIndexSyncer {
  /**
   * 幂等地为指定 workspace 建立 v4 后台摄入订阅（sessions-index + workspace-config），
   * 把 CLI 权威投影的会话终态/标题/配置目录落到 task index sqlite 与 workspace 广播。
   * 同一 workspace 多次调用只会建立一次。
   */
  ensureWorkspaceSubscription(target: ZCodeAgentWorkspaceTarget): void;
  /** 桌面创建、恢复或切换模型时，用返回的快照更新索引并通知列表。 */
  syncSnapshotAndBroadcast(
    snapshot: ZCodeSessionStateSnapshot,
    options: {
      modelOverride?: string;
      thoughtLevelOverride?: string;
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: ZCodeWorkspaceTaskListChanged["unreadSignal"];
      /**
       * 设计修正：必填。切模型（task_model_changed）/快照收敛（task_status_changed）
       * 这类变更不得落到 task_meta_changed——后者会被 UI 当成归属相关变更
       * 触发全局 membership 重拉和列表整刷。
       */
      broadcastReason: ZCodeWorkspaceTaskListChanged["reason"];
    },
  ): Promise<ZCodeTaskMeta>;
  /**
   * 只更新 task index 中的模型记录，不广播历史 snapshot。
   * 发送前 resume 会关闭 snapshot 广播，避免旧终态覆盖本地 streaming UI，
   * 但仍需要把 sqlite 的 model 从已删除历史模型更新到本次实际使用的可用模型。
   */
  syncTaskModel(target: ZCodeAgentSessionTarget, model: string): Promise<ZCodeTaskMeta | null>;
  /**
   * 主动触发一次 workspace_task_list_changed 广播。
   * 给 adapter 用：archive / rename / pin / delete 等 task 元数据变更后仍要广播。
   * 设计修正：reason 必填。曾经的缺省值（task_meta_changed）让所有不表态的发射点
   * 静默落入 UI 最重的刷新语义（全局 membership 重拉），是"输入框操作/任务收口
   * 引发左侧列表整刷"的根因；发射点必须显式声明变更类别。
   */
  emitWorkspaceTaskListChanged(
    target: WorkspaceBroadcastTarget,
    meta: ZCodeTaskMeta | undefined,
    reason: ZCodeWorkspaceTaskListChanged["reason"],
    options?: Pick<ZCodeWorkspaceTaskListChanged, "unreadSignal">,
  ): void;
  /**
   * 获取共享的 workspace emitter，给 adapter 用来 fire 非 task_list_changed 类事件
   * （如 workspace_config_options_update）。这样 adapter 和 syncer 共用同一 emitter，
   * 订阅者只需要订阅一次即可收到全部事件。
   */
  getWorkspaceEmitter(workspace: WorkspaceEventInput): Emitter<ZCodeWorkspaceEvent>;
  /** 订阅 workspace 维度事件流。adapter.onDynamicWorkspaceEvent 直接转发到这里。 */
  onDynamicWorkspaceEvent(workspace: WorkspaceEventInput): Event<ZCodeWorkspaceEvent>;
  /**
   * 订阅 v4 sessions-index 观察到的会话 phase 终态迁移。
   * 这不是 UI stream，只给 host runtime command queue 等 services 内部状态收口使用。
   */
  onSessionTerminalEvent: Event<ZCodeTaskIndexTerminalEvent>;
  /**
   * 订阅会话收口后的 prompt ready 状态（phase 进入 completedSuccess/completedInterrupted/error）。
   * 手机 host command queue 只能以这个事件作为继续发送下一条的边界。
   */
  onSessionReadyEvent: Event<ZCodeTaskIndexReadyEvent>;
  /** 释放所有 v4 订阅和 workspace emitter；不关闭注入的 taskIndexRepo。 */
  disposeAll(): void;
}

interface CreateZCodeTaskIndexSyncerOptions {
  agentService: IZCodeAgentService;
  taskIndexRepo: TaskIndexRepo;
}

interface WorkspaceIngestState {
  target: ZCodeAgentWorkspaceTarget;
  generation?: number;
  topics?: TaskIndexTopic[];
  project(
    frame: SessionsIndexTopicFrame,
    subscription: TaskIndexSubscription,
    firstInRuntime: boolean,
  ): void;
}

export function createZCodeTaskIndexSyncer(
  options: CreateZCodeTaskIndexSyncerOptions,
): ZCodeTaskIndexSyncer {
  const { agentService, taskIndexRepo } = options;
  // sessions-index 提供状态、标题和活动时间；workspace-config 提供配置。终态时再读完整正文。
  const workspaceIngests = new Map<string, WorkspaceIngestState>();
  const workspaceEmitters = new Map<string, Emitter<ZCodeWorkspaceEvent>>();
  const terminalEventEmitter = new Emitter<ZCodeTaskIndexTerminalEvent>();
  const readyEventEmitter = new Emitter<ZCodeTaskIndexReadyEvent>();
  let disposed = false;

  function getWorkspaceEmitter(workspace: WorkspaceEventInput): Emitter<ZCodeWorkspaceEvent> {
    const key = typeof workspace === "string" ? workspace : resolveWorkspaceKey(workspace);
    let emitter = workspaceEmitters.get(key);
    if (!emitter) {
      emitter = new Emitter<ZCodeWorkspaceEvent>();
      workspaceEmitters.set(key, emitter);
    }
    return emitter;
  }

  function emitWorkspaceTaskListChanged(
    target: WorkspaceBroadcastTarget,
    taskMeta: ZCodeTaskMeta | undefined,
    reason: ZCodeWorkspaceTaskListChanged["reason"],
    options?: Pick<ZCodeWorkspaceTaskListChanged, "unreadSignal">,
  ): void {
    // 排查日志（左侧列表随输入框操作刷新）：确认哪些操作在发 task list 广播、reason 是什么。
    logger.debug(
      undefined,
      `[list-refresh-trace] emitWorkspaceTaskListChanged reason=${reason} taskId=${target.taskId ?? "-"} workspace=${target.workspacePath} hasMeta=${Boolean(taskMeta)}`,
    );
    getWorkspaceEmitter(target).fire({
      type: "workspace_task_list_changed",
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      taskId: target.taskId,
      reason,
      ...(taskMeta ? { taskMeta } : {}),
      ...(options?.unreadSignal ? { unreadSignal: options.unreadSignal } : {}),
    });
  }

  function emitTerminalAndReady(target: ZCodeAgentSessionTarget, failed: boolean): void {
    // 顺序保持旧协议语义：先 turn 终态（收口当前 input），再 prompt ready（放行下一条）。
    terminalEventEmitter.fire({
      target,
      kind: failed ? "turn.failed" : "turn.completed",
    });
    readyEventEmitter.fire({
      target,
      reason: failed ? "prompt_failed" : "prompt_completed",
    });
  }

  function applyConfig(target: ZCodeAgentWorkspaceTarget, frame: WorkspaceConfigTopicFrame) {
    const config =
      frame.payload.kind === "snapshot"
        ? frame.payload.snapshot.config
        : frame.payload.deltas.at(-1)?.config;
    // 空种子也推进水位，但不能清掉工具栏已有的模型目录。
    if (!config?.configOptions.length) return;
    getWorkspaceEmitter(target).fire({
      type: "workspace_config_options_update",
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      configOptions: config.configOptions,
    });
  }

  function createWorkspace(key: string, input: ZCodeAgentWorkspaceTarget): WorkspaceIngestState {
    const { workspacePath, workspaceIdentity, remoteSessionId } = input;
    const target = {
      workspacePath,
      workspaceIdentity,
      ...(remoteSessionId ? { remoteSessionId } : {}),
    };
    const state = {
      target,
      project: createTaskIndexSessions({
        target,
        agentService,
        taskIndexRepo,
        onTerminal: emitTerminalAndReady,
        onChanged: emitWorkspaceTaskListChanged,
        syncSnapshot: syncSnapshotAndBroadcast,
      }),
    };
    workspaceIngests.set(key, state);
    return state;
  }

  function expire(state: WorkspaceIngestState) {
    // 进程退出时 CLI 订阅已随之销毁；只撤销本地所有权，保留摘要用于下一代差分。
    if (!state.topics) return;
    for (const topic of state.topics) topic.stop("expired");
    state.topics = undefined;
  }

  function attach(key: string, state: WorkspaceIngestState) {
    expire(state);
    if (disposed) return;
    const { target } = state;
    // 同代补帧可继续做差分，进程换代后的首次快照只有持久化摘要，不代表会话已激活。
    let firstIndexFrame = true;
    const topics = [
      createTaskIndexTopic({
        target,
        topic: sessionsIndexTopic(key),
        assembler: new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema),
        frames: agentService.onDynamicSessionsIndexFrame(target),
        subscribe: (params) => agentService.subscribeSessionsIndexV4(params),
        resync: (params) => agentService.resyncSessionsIndexV4(params),
        unsubscribe: (params) => agentService.unsubscribeSessionsIndexV4(params),
        apply(frame, subscription) {
          const first = firstIndexFrame;
          firstIndexFrame = false;
          state.project(frame, subscription, first);
        },
      }),
      createTaskIndexTopic({
        target,
        topic: workspaceConfigTopic(key),
        assembler: new TopicWireFrameAssembler(workspaceConfigTopicFrameSchema),
        frames: agentService.onDynamicWorkspaceConfigFrame(target),
        subscribe: (params) => agentService.subscribeWorkspaceConfigV4(params),
        resync: (params) => agentService.resyncWorkspaceConfigV4(params),
        unsubscribe: (params) => agentService.unsubscribeWorkspaceConfigV4(params),
        apply: (frame) => applyConfig(target, frame),
      }),
    ];
    state.topics = topics;
    for (const topic of topics) topic.start();
  }

  const runtimeLifecycle = agentService.onAgentRuntimeLifecycle?.((event) => {
    const {
      workspaceKey: key,
      runtimeIdentity: { generation },
    } = event;
    const existing = workspaceIngests.get(key);
    if (event.state === "unavailable") {
      if (existing?.generation === generation) expire(existing);
      return;
    }
    // generation 按工作区单调递增。失效时也保留水位，迟到的 available 不能复活旧代。
    if (existing?.generation !== undefined && generation <= existing.generation) return;
    if (disposed && !existing) return;
    const state = existing ?? createWorkspace(key, event);
    state.generation = generation;
    attach(key, state);
  });

  // 旧 host 没有生命周期事件，沿用首次显式 ensure 和进程重启通知。
  const runtimeRestarted = agentService.onAgentRuntimeLifecycle
    ? undefined
    : agentService.onAgentRuntimeRestarted?.(({ workspaceKey }) => {
        const state = workspaceIngests.get(workspaceKey);
        if (state) attach(workspaceKey, state);
      });

  function ensureWorkspaceSubscription(target: ZCodeAgentWorkspaceTarget) {
    if (disposed || !target.workspacePath) return;
    const key = resolveWorkspaceKey(target);
    if (workspaceIngests.has(key)) return;
    const state = createWorkspace(key, target);
    if (!agentService.onAgentRuntimeLifecycle) attach(key, state);
  }

  async function syncSnapshotAndBroadcast(
    snapshot: ZCodeSessionStateSnapshot,
    options: {
      modelOverride?: string;
      thoughtLevelOverride?: string;
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: ZCodeWorkspaceTaskListChanged["unreadSignal"];
      broadcastReason: ZCodeWorkspaceTaskListChanged["reason"];
    },
    isCurrent?: () => boolean,
  ): Promise<ZCodeTaskMeta> {
    const meta = buildMetaFromSnapshot(snapshot, options);
    // 旧 child 标签页的显式 resume 仍会同步快照；只读详情不能重新写成主任务。
    if (snapshot.session.sessionKind === "subagent_child") return meta;
    // 同时把 snapshot.messages 里可见的聊天正文索引下去，
    // 让 TaskSearchDialog 正文搜索能命中；旧 sqlite 行下次到这里时自然回填。
    const searchableText = buildSearchableTextFromSnapshot(snapshot);
    // desktop-continuous 首发若先提交 task row、再补 grouped sort_order，
    // sessions-index 会在两次写之间把缺序 task 暴露给 Renderer，产生先到底部再回顶部的跳动。
    const { meta: persisted, initializedGroupedOrder } = options.moveGroupedTaskToTop
      ? await taskIndexRepo.syncTaskMetaAtGroupedTop({ meta, searchableText })
      : {
          meta: await taskIndexRepo.syncTaskMeta({ meta, searchableText }),
          initializedGroupedOrder: false,
        };
    if (isCurrent && !isCurrent()) return persisted;
    // createSession 刚回来时 snapshot 既没有 title 也没有 user message，
    // 默认 title 会落成 "New session" 占位符。这种"还没有任何用户内容"的快照不应该广播给 UI，
    // 否则侧边栏会先闪一下 "New session"，等 sendPrompt 完成后才换成真正的 prompt 文本。
    // sqlite 行仍然要写，让后续标题更新走 applyAgentPatch 时能找到对应行；那次
    // 标题触发的广播才是用户首次在列表里看到这个会话的时刻，标题直接就是 prompt 文本，不会闪。
    if (!hasUserVisibleContent(snapshot)) {
      if (initializedGroupedOrder) {
        // 预热 session 从 draft 提升时，grouped 顺序会先于首标题落库。
        // 即使暂时没有可广播的 task meta，也必须通知 renderer 重拉 structure；
        // 否则 sessions-index 已显示 task、structure 仍缺序，当前进程会把它补到末尾。
        emitWorkspaceTaskListChanged(persisted, undefined, "task_created");
      }
      return persisted;
    }
    emitWorkspaceTaskListChanged(
      persisted,
      persisted,
      // sessions-index 可见帧可能早于首次 grouped sort_order 落库。
      // 首次初始化必须用 task_created 通知运行中的 grouped structure 缓存失效；
      // 重复 snapshot 没有新增顺序，仍保留调用方原本的 status/title 语义。
      initializedGroupedOrder ? "task_created" : options.broadcastReason,
      options.unreadSignal ? { unreadSignal: options.unreadSignal } : undefined,
    );
    return persisted;
  }

  async function syncTaskModel(
    target: ZCodeAgentSessionTarget,
    model: string,
  ): Promise<ZCodeTaskMeta | null> {
    const normalizedModel = model.trim();
    if (!normalizedModel) {
      return null;
    }
    try {
      return await taskIndexRepo.updateTaskState({
        workspacePath: target.workspacePath,
        workspaceIdentity: target.workspaceIdentity,
        taskId: target.sessionId,
        patch: { model: normalizedModel },
      });
    } catch (error) {
      logger.warn(undefined, `同步 task 模型到 task index 失败 taskId=${target.sessionId}`, error);
      return null;
    }
  }

  return {
    ensureWorkspaceSubscription,
    syncSnapshotAndBroadcast,

    syncTaskModel,

    emitWorkspaceTaskListChanged,

    getWorkspaceEmitter,

    onDynamicWorkspaceEvent(workspace: WorkspaceEventInput) {
      // 任务列表挂载会为所有 restored workspace 调用本入口。监听事件不代表
      // 用户使用该 workspace，禁止在这里激活 sessions-index 或启动 Agent。
      return getWorkspaceEmitter(workspace).event;
    },

    onSessionTerminalEvent: terminalEventEmitter.event,

    onSessionReadyEvent: readyEventEmitter.event,

    disposeAll(): void {
      if (disposed) return;
      disposed = true;
      const pending: Promise<unknown>[] = [];
      for (const [key, state] of workspaceIngests) {
        const start = pending.length;
        for (const topic of state.topics ?? []) {
          const request = topic.stop("closed");
          if (request) pending.push(request);
        }
        if (start === pending.length) workspaceIngests.delete(key);
      }
      // 关闭时迟到的同代 ACK 仍需清理。只在等待 ACK 期间保留失效监听，避免跨代反退订。
      function releaseLifecycle() {
        runtimeLifecycle?.dispose();
        runtimeRestarted?.dispose();
        workspaceIngests.clear();
      }
      if (pending.length) void Promise.allSettled(pending).then(releaseLifecycle);
      else releaseLifecycle();
      for (const emitter of workspaceEmitters.values()) emitter.dispose();
      workspaceEmitters.clear();
      terminalEventEmitter.dispose();
      readyEventEmitter.dispose();
    },
  };
}

// createSession 刚返回时 snapshot 既没有真实 title 也没有 user message，
// 把这种"空白会话"广播出去会让侧边栏先闪一个 "New session" 占位符。
// 这里判断"是否已有用户可见内容"，没有就只写 sqlite 不广播，等真实 title 到了再广播。
function hasUserVisibleContent(snapshot: ZCodeSessionStateSnapshot): boolean {
  const title = snapshot.session.title?.trim() ?? "";
  if (title && !isZCodeGoalContinuationReminderText(title)) {
    return true;
  }
  if (snapshot.projection.target?.objective.trim()) {
    return true;
  }
  return snapshot.messages.some((message) => {
    if (message.info.role !== "user") return false;
    if (isZCodeModelOnlySyntheticUserMessage(message)) return false;
    return message.parts.some((part) => part.type === "text" && part.text.trim().length > 0);
  });
}

const TASK_SEARCH_TEXT_MAX_CHARS = 200_000;

// 全局会话搜索只索引默认可见的聊天正文，不包含思考过程、tool 调用和 compaction 折叠区。
// assistant 的 parts 可能既有历史正文又有 latest 正文，这里只取最后一段 text part，
// 与 UI 默认折叠后展示的范围一致。
function buildSearchableTextFromSnapshot(snapshot: ZCodeSessionStateSnapshot): string {
  const parts: string[] = [];
  let total = 0;
  // /goal 自动续跑会把内部 system-reminder 作为 runtime user turn 持久化；
  // 这条内容是 model-only 输入，不是用户可见 query，不能写进侧边栏搜索正文。
  for (const message of getZCodeUserVisibleMessages(snapshot.messages, {
    target: snapshot.projection.target,
  })) {
    const textParts = message.parts.filter(
      (part): part is Extract<ZCodeMessagePart, { type: "text" }> => part.type === "text",
    );
    if (textParts.length === 0) {
      continue;
    }
    const chosen = message.info.role === "assistant" ? textParts.slice(-1) : textParts;
    for (const part of chosen) {
      const content = part.text.trim();
      if (!content) {
        continue;
      }
      parts.push(content);
      total += content.length;
      if (total >= TASK_SEARCH_TEXT_MAX_CHARS) {
        break;
      }
    }
    if (total >= TASK_SEARCH_TEXT_MAX_CHARS) {
      break;
    }
  }
  // 关键业务逻辑：上限截断，避免长任务把 tasks-index.sqlite 放大到影响启动和列表查询。
  return parts.join("\n").slice(0, TASK_SEARCH_TEXT_MAX_CHARS);
}
