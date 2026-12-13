// Modified by ZCode: 保留任务摘要的跨代基线，将冷补行、校准和回源的异步写入绑定到接纳该帧的订阅。
import {
  deriveZCodeTaskStatusFromSessionSnapshot,
  generateTraceId,
  resolveWorkspaceKey,
  resolveZCodeVisibleSessionTitle,
  ZCODE_AGENT_PROVIDER,
  type ZCodeSessionStateSnapshot,
  type ZCodeTaskMeta,
  type ZCodeWorkspaceTaskListChanged,
} from "@zcode/shared";
import {
  isSessionTerminalTransition,
  resolveSessionTaskStatus,
  type SessionSummary,
  type SessionsIndexTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import { reconcileTaskIndexDrift } from "./reconcileTaskIndexDrift.js";
import { repairSubagentTaskIndex } from "./repairSubagentTaskIndex.js";
import type {
  IZCodeAgentService,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { formatTaskMetaModelSelectionFromSnapshot } from "./zcodeConfigOptions.js";
import type { TaskIndexSubscription } from "./zcodeTaskIndexTopic.js";

const logger = createServiceLogger("zcode-task-index-syncer");
const INITIAL_BASELINE_SEED_BATCH_SIZE = 64;
type UnreadSignal = ZCodeWorkspaceTaskListChanged["unreadSignal"];
type SummaryChange = "terminal" | "visible" | "title" | "cold-title";

interface SessionProjectionOptions {
  target: ZCodeAgentWorkspaceTarget;
  agentService: IZCodeAgentService;
  taskIndexRepo: TaskIndexRepo;
  onTerminal(target: ZCodeAgentSessionTarget, failed: boolean): void;
  onChanged(
    target: ZCodeAgentWorkspaceTarget & { taskId?: string },
    meta: ZCodeTaskMeta | undefined,
    reason: ZCodeWorkspaceTaskListChanged["reason"],
    options?: { unreadSignal?: UnreadSignal },
  ): void;
  syncSnapshot(
    snapshot: ZCodeSessionStateSnapshot,
    options: {
      broadcastReason: "task_status_changed";
      moveGroupedTaskToTop?: boolean;
      unreadSignal?: UnreadSignal;
    },
    isCurrent: () => boolean,
  ): Promise<ZCodeTaskMeta>;
}

/** 完整快照可补模型、目标和错误详情；不能让冷摘要填充这些字段。 */
export function buildMetaFromSnapshot(
  snapshot: ZCodeSessionStateSnapshot,
  options: { modelOverride?: string; thoughtLevelOverride?: string },
): ZCodeTaskMeta {
  const { session, projection } = snapshot;
  const { lastError, target } = projection;
  const meta: ZCodeTaskMeta = {
    taskId: session.sessionId,
    traceId: session.traceId ?? generateTraceId(session.sessionId),
    title: resolveZCodeVisibleSessionTitle({
      title: session.title,
      messages: snapshot.messages,
      target,
    }),
    workspacePath: session.workspace.workspacePath,
    workspaceIdentity: session.workspace.workspaceIdentity,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    mode: session.mode,
    // 显式切换或恢复时以入口值为准；历史消息模型优先于可能来自草稿的 settings.current。
    model: options.modelOverride?.trim() || formatTaskMetaModelSelectionFromSnapshot(snapshot),
    thoughtLevel: options.thoughtLevelOverride?.trim() || snapshot.settings.thoughtLevel.current,
    provider: ZCODE_AGENT_PROVIDER,
    status: deriveZCodeTaskStatusFromSessionSnapshot(snapshot),
    lastError: lastError
      ? {
          code: lastError.code ?? lastError.type,
          ...(lastError.detail ? { detail: lastError.detail } : {}),
          ...(lastError.attribution ? { attribution: lastError.attribution } : {}),
          message: lastError.message,
        }
      : undefined,
  };
  // 目标缺席表示未提供，不覆盖旧索引；显式 null 才清空。
  if (Object.hasOwn(projection, "target")) {
    meta.target = target
      ? {
          sessionID: target.sessionId,
          targetID: target.targetId,
          objective: target.objective,
          summaryTitle: target.summaryTitle,
          status: target.status,
          tokenBudget: target.tokenBudget,
          tokensUsed: target.tokensUsed,
          timeUsedSeconds: target.timeUsedSeconds,
          time: { created: target.createdAt, updated: target.updatedAt },
        }
      : target;
  }
  return meta;
}

function buildBaselineMetaFromSummary(
  target: ZCodeAgentWorkspaceTarget,
  summary: SessionSummary,
): ZCodeTaskMeta {
  const status = resolveSessionTaskStatus(summary);
  return {
    taskId: summary.sessionId,
    traceId: generateTraceId(summary.sessionId),
    title: summary.title,
    ...(summary.titleSource === "custom" ? { titleOverridden: true } : {}),
    workspacePath: target.workspacePath,
    workspaceIdentity: target.workspaceIdentity,
    createdAt: summary.createdAt,
    updatedAt: summary.lastActivityAt,
    mode: "build",
    provider: ZCODE_AGENT_PROVIDER,
    ...(summary.parentSessionId ? { forkedFromTaskId: summary.parentSessionId } : {}),
    ...(status ? { status } : {}),
  };
}

/** 工作区保留摘要用于换代后的差分，但不持有订阅和可续传水位。 */
export function createTaskIndexSessions(options: SessionProjectionOptions) {
  const { target, agentService, taskIndexRepo, onChanged } = options;
  let summaries: Map<string, SessionSummary> | undefined;
  let unfinishedSeed: TaskIndexSubscription | undefined;

  async function seedMissingRows(
    initial: Map<string, SessionSummary>,
    subscription: TaskIndexSubscription,
  ) {
    // 首帧只补缺失行，不覆盖产品壳状态，不回放历史终态。固定批次，避免挤占事件循环。
    const candidates: SessionSummary[] = [];
    for (const summary of initial.values()) {
      if (summary.phase !== "draft") candidates.push(summary);
    }
    let failedCount = 0;
    let firstError: unknown;
    const batch: Promise<void>[] = [];
    for (let offset = 0; offset < candidates.length; ) {
      if (!subscription.isCurrent()) return;
      batch.length = 0;
      while (offset < candidates.length && batch.length < INITIAL_BASELINE_SEED_BATCH_SIZE) {
        const meta = buildBaselineMetaFromSummary(target, candidates[offset++]!);
        batch.push(taskIndexRepo.seedTaskMetaIfMissing(meta, subscription.isCurrent));
      }
      unfinishedSeed = offset < candidates.length ? subscription : undefined;
      const results = await Promise.allSettled(batch);
      for (const result of results) {
        if (result.status === "rejected") {
          failedCount++;
          firstError ??= result.reason;
        }
      }
    }
    if (failedCount) {
      logger.warn(
        undefined,
        `首次 sessions-index 基线补齐 task index 失败 workspace=${resolveWorkspaceKey(target)} failed=${failedCount} total=${candidates.length}`,
        firstError,
      );
    }
  }

  function seed(initial: Map<string, SessionSummary>, subscription: TaskIndexSubscription) {
    const { seq, isCurrent } = subscription;
    const visibleSessionIds = new Set(initial.keys());
    const baseline = { target, visibleSessionIds, agentService, taskIndexRepo };
    void reconcileTaskIndexDrift({
      ...baseline,
      // 同一订阅也可能先收到新帧。只有原始基线和水位仍有效时才能校准并广播。
      isCurrent: () => isCurrent() && subscription.seq === seq && summaries === initial,
      onChanged: (taskId, meta, reason) => onChanged({ ...target, taskId }, meta, reason),
    }).catch((error) => {
      logger.warn(
        undefined,
        `task index 漂移对账失败 workspace=${resolveWorkspaceKey(target)}`,
        error,
      );
    });
    void repairSubagentTaskIndex({
      ...baseline,
      isCurrent,
      onRemoved: () => onChanged(target, undefined, "task_meta_changed"),
    }).catch((error) => {
      logger.warn(
        undefined,
        `子代理历史列表索引修复失败 workspace=${resolveWorkspaceKey(target)}`,
        error,
      );
    });
  }

  async function readSnapshot(
    session: ZCodeAgentSessionTarget,
    isCurrent: () => boolean,
    moveGroupedTaskToTop: boolean,
    unreadSignal?: UnreadSignal,
  ) {
    // 被动同步禁止 resumeSession：下一轮可能已被接纳，不能再引入一个生命周期写入者。
    const snapshot = await agentService.readSession({ ...session, runtimePolicy: "existing-only" });
    // readSession 可以晚于下一代的标题或终态；不能把旧正文回写到当前索引。
    if (!isCurrent()) return;
    await options.syncSnapshot(
      snapshot,
      { broadcastReason: "task_status_changed", moveGroupedTaskToTop, unreadSignal },
      isCurrent,
    );
  }

  async function update(next: SessionSummary, change: SummaryChange, isCurrent: () => boolean) {
    const taskId = next.sessionId;
    const session = { ...target, sessionId: taskId };
    if (change === "visible") {
      // v4 草稿提升或首次可见并不经过桌面 createSession，首行与 grouped 顶层顺序一起写入。
      await readSnapshot(session, isCurrent, true);
      return;
    }
    const task = { ...target, taskId };
    if (change === "terminal") {
      const failed = next.phase === "error";
      options.onTerminal(session, failed);
      if (!isCurrent()) return;
      const unreadSignal =
        failed || next.goalStatus === undefined || next.goalStatus === "verified"
          ? "background_terminal"
          : undefined;
      const updatedAt = Date.now();
      const meta = await taskIndexRepo.applyAgentPatch({
        ...task,
        // 错误详情要等完整快照；失败保留旧值，完成才清除。
        patch: failed
          ? { status: "error", updatedAt }
          : { status: "completed", lastError: undefined, updatedAt },
      });
      if (!isCurrent()) return;
      if (meta) onChanged(task, meta, "task_status_changed", { unreadSignal });
      // 有行时补丁已通知未读；缺行才交给正文回源广播，避免重复提醒。
      if (isCurrent())
        await readSnapshot(session, isCurrent, false, meta ? undefined : unreadSignal);
      return;
    }
    const title = next.title.trim();
    if (title) {
      const meta = await taskIndexRepo.applyAgentPatch({
        ...task,
        patch: { title, updatedAt: Date.now() },
      });
      if (!isCurrent()) return;
      if (meta) onChanged(task, meta, "task_title_changed");
      else if (change === "title") await readSnapshot(session, isCurrent, true);
    }
  }

  function project(
    previous: SessionSummary | undefined,
    next: SessionSummary,
    isCurrent: () => boolean,
    firstInRuntime: boolean,
  ) {
    if (next.phase === "draft") return;
    let change: SummaryChange;
    if (firstInRuntime) {
      // 新进程可能只认识落盘历史。不能以跨代 phase 差分触发完成通知或读取未激活的会话。
      if (!previous || previous.phase === "draft" || previous.title === next.title) return;
      change = "cold-title";
    } else if (isSessionTerminalTransition(previous?.phase, next.phase)) change = "terminal";
    else if (!previous || previous.phase === "draft") change = "visible";
    else if (previous.title !== next.title) change = "title";
    else return;
    void update(next, change, isCurrent).catch((error) => {
      logger.warn(undefined, `同步 v4 会话摘要失败 taskId=${next.sessionId}`, error);
    });
  }

  return (
    frame: SessionsIndexTopicFrame,
    subscription: TaskIndexSubscription,
    firstInRuntime: boolean,
  ) => {
    const { isCurrent } = subscription;
    if (frame.payload.kind === "snapshot") {
      const previous = summaries;
      const next = new Map<string, SessionSummary>();
      for (const summary of frame.payload.snapshot.sessions) next.set(summary.sessionId, summary);
      summaries = next;
      // 上一代的实时写入也可能在任务刚导入时被中断。补行不覆盖已有记录或重放事件。
      if (firstInRuntime || (unfinishedSeed && !unfinishedSeed.isCurrent())) {
        unfinishedSeed = undefined;
        void seedMissingRows(next, subscription);
      }
      if (!previous) return seed(next, subscription);
      for (const summary of next.values()) {
        if (!isCurrent()) return;
        project(previous.get(summary.sessionId), summary, isCurrent, firstInRuntime);
      }
    } else {
      // 摄入层只在完整快照后交付增量。removed 只改基线，删除落库由任务操作负责。
      for (const delta of frame.payload.deltas) {
        if (!isCurrent()) return;
        if (delta.op === "session.upserted") {
          const previous = summaries!.get(delta.session.sessionId);
          summaries!.set(delta.session.sessionId, delta.session);
          project(previous, delta.session, isCurrent, false);
        } else {
          summaries!.delete(delta.sessionId);
        }
      }
    }
  };
}
