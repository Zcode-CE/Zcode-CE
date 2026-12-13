/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离快照和实时流的时间线投影，沿用旧 task 协议。 */
import { coalesceConsecutiveZCodeAssistants } from "@zcode/shared";
import type {
  InputId,
  TraceId,
  ZCodeContextCompactionTimelineMeta,
  ZCodeMessagePart,
  ZCodePersistedMessage,
  ZCodeSessionStateSnapshot,
  ZCodeStreamEvent,
  ZCodeTimelineMeta,
  ZCodeTimelineStatus,
  ZCodeTimelineTrigger,
} from "@zcode/shared";
import { asRecord, numberValue, stringValue } from "./zcodeTaskProjectionValues.js";

// 这里处理的是刚由可见消息合并出的新数组。消息 part 只投影 fork / compact，
// verifier 来自 runtime，须在合并后按 anchor（含已合并的子消息）定位。
export function projectSnapshotTimeline(
  mapped: ZCodePersistedMessage[],
  snapshot: ZCodeSessionStateSnapshot,
): ZCodePersistedMessage[] {
  const messages = coalesceConsecutiveZCodeAssistants(mapped);
  const parentSessionId = snapshot.session.parentSessionId;
  if (
    parentSessionId &&
    !messages.some((message) => message.syntheticTimeline?.type === "session_fork")
  ) {
    messages.push({
      id: `zcode-timeline-fork-${parentSessionId}-`,
      role: "user",
      content: "",
      timestamp: snapshot.session.createdAt,
      // 旧的纯对话 fork 没有落库 synthetic notice，只能从 session.parentSessionId
      // 恢复一个不可跳转的分割线，避免历史 fork 会话完全看不到来源边界。
      syntheticTimeline: {
        version: 1,
        kind: "synthetic",
        type: "session_fork",
        display: "separator",
        parentSessionId,
        targetMessageId: "",
      },
    });
  }
  const timeline = snapshot.runtime.goalVerificationTimeline;
  if (!timeline?.length) return messages;
  const dividers = timeline.map<ZCodePersistedMessage>((item) => ({
    id:
      typeof item.goalIteration === "number"
        ? `zcode-goal-verification-${item.targetId}-${item.goalIteration}`
        : `zcode-goal-verification-${item.verificationId}`,
    role: "assistant",
    content: "",
    timestamp: item.startedAt ?? item.updatedAt,
    syntheticTimeline: item,
  }));
  dividers.sort(byTimestamp);
  // 旧快照先补分隔线，再按显示顺序稳定排序。时间严格递增时两次插入相同；
  // 同时刻的锚点可能相互引用，必须保留第一遍确定的先后关系。
  const strictlyOrdered = dividers.every((divider, index) => {
    const previous = dividers[index - 1];
    return !previous || byTimestamp(divider, previous) > 0;
  });
  if (strictlyOrdered) return insertGoalDividers(messages, dividers);
  const restored = insertGoalDividers([...messages], dividers);
  const displayOrder = restored.filter(
    (message) => message.syntheticTimeline?.type === "goal_verification",
  );
  return insertGoalDividers(messages, displayOrder.sort(byTimestamp));
}

function byTimestamp(left: ZCodePersistedMessage, right: ZCodePersistedMessage): number {
  return left.timestamp - right.timestamp;
}

function insertGoalDividers(
  messages: ZCodePersistedMessage[],
  dividers: readonly ZCodePersistedMessage[],
): ZCodePersistedMessage[] {
  for (const divider of dividers) {
    const item = divider.syntheticTimeline;
    const anchorId = item?.type === "goal_verification" && item.anchorAssistantMessageId;
    const anchorIndex = anchorId
      ? messages.findIndex(
          (message) => message.id === anchorId || message.mergedMessageIds?.includes(anchorId),
        )
      : -1;
    const index =
      anchorIndex >= 0
        ? goalVerificationAnchorInsertIndex(messages, anchorIndex)
        : timestampInsertIndex(messages, divider.timestamp);
    messages.splice(index, 0, divider);
  }
  return messages;
}

function goalVerificationAnchorInsertIndex(
  messages: readonly ZCodePersistedMessage[],
  anchorIndex: number,
): number {
  let index = anchorIndex + 1;
  while (
    index < messages.length &&
    messages[index]?.syntheticTimeline?.type === "goal_verification"
  ) {
    index += 1;
  }
  return index;
}

function timestampInsertIndex(
  messages: readonly ZCodePersistedMessage[],
  timestamp: number,
): number {
  const index = messages.findIndex((message) => message.timestamp > timestamp);
  return index >= 0 ? index : messages.length;
}

export function forkTimelineFromMetadata(metadata: unknown): ZCodeTimelineMeta | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const ctx = asRecord(asRecord(metadata).forkContext);
  if (ctx.kind !== "session_fork") return undefined;
  const parentSessionId = stringValue(ctx.parentSessionId);
  const targetMessageId = stringValue(ctx.targetMessageId);
  const targetCheckpointId = stringValue(ctx.targetCheckpointId);
  if (!parentSessionId || !targetMessageId) return undefined;
  return {
    version: 1,
    kind: "synthetic",
    type: "session_fork",
    display: "separator",
    parentSessionId,
    targetMessageId,
    ...(targetCheckpointId ? { targetCheckpointId } : {}),
    ...(typeof ctx.restoredFileCount === "number"
      ? { restoredFileCount: ctx.restoredFileCount }
      : {}),
  };
}

export function synthesizeCompactionTimeline(
  part: Extract<ZCodeMessagePart, { type: "compaction" }>,
): ZCodeContextCompactionTimelineMeta | undefined {
  const metadata = asRecord(part.metadata);
  const status = timelineStatusValue(metadata.timelineStatus);
  // compact summary 的 metadata 属于模型上下文，不是 UI 时间线。
  if (!status && !part.summaryMessageId) return undefined;
  return compactionTimeline(
    metadata,
    stringValue(metadata.operationId) ?? part.partId,
    status ?? "completed",
    undefined,
    part,
  );
}

function compactionTimeline(
  metadata: Record<string, unknown>,
  operationId: string,
  status: ZCodeTimelineStatus,
  inputId?: InputId,
  part?: Extract<ZCodeMessagePart, { type: "compaction" }>,
): ZCodeContextCompactionTimelineMeta {
  const trigger = timelineTriggerValue(metadata.trigger) ?? (part?.auto ? "auto" : "manual");
  const replace = typeof metadata.replace === "boolean" ? metadata.replace : undefined;
  const reason = part?.reason ?? stringValue(metadata.reason);
  const boundaryId = stringValue(metadata.boundaryId) ?? part?.summaryMessageId;
  const summaryMessageId = part?.summaryMessageId ?? stringValue(metadata.summaryMessageId);
  const preCompactTokenCount = numberValue(metadata.preCompactTokenCount);
  const postCompactTokenCount = numberValue(metadata.postCompactTokenCount);
  const truePostCompactTokenCount = numberValue(metadata.truePostCompactTokenCount);
  const attempt = numberValue(metadata.attempt);
  const maxAttempts = numberValue(metadata.maxAttempts);
  const startedAt = numberValue(metadata.startedAt);
  const endedAt = numberValue(metadata.endedAt);
  return {
    version: 1,
    kind: "synthetic",
    type: "context_compaction",
    operationId,
    status,
    trigger,
    display: "separator",
    ...(inputId ? { inputId } : {}),
    ...(replace !== undefined ? { replace } : {}),
    ...(reason ? { reason } : {}),
    ...(boundaryId ? { boundaryId } : {}),
    ...(summaryMessageId ? { summaryMessageId } : {}),
    ...(preCompactTokenCount !== undefined ? { preCompactTokenCount } : {}),
    ...(postCompactTokenCount !== undefined ? { postCompactTokenCount } : {}),
    ...(truePostCompactTokenCount !== undefined ? { truePostCompactTokenCount } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

export function projectTaskTimelineEvent(
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  payload: Record<string, unknown>,
): Extract<ZCodeStreamEvent, { type: "agent_message_chunk" }> | null {
  const operationId = stringValue(payload.operationId);
  const status = timelineStatusValue(payload.status ?? payload.timelineStatus);
  if (operationId && status) {
    const messageId = stringValue(payload.messageId);
    return {
      type: "agent_message_chunk",
      taskId,
      traceId,
      ...(inputId ? { inputId } : {}),
      ...(messageId ? { messageId } : {}),
      // 只透出生命周期，不将 compact 的内部 summary/prompt 投影成正文。
      content: "",
      zcodeTimeline: compactionTimeline(payload, operationId, status, inputId),
    };
  }
  if (!payload.part) return null;
  const part = asRecord(payload.part);
  if (part.type !== "text") return null;
  const timeline = forkTimelineFromMetadata(part.metadata);
  if (!timeline) {
    return null;
  }
  const messageId = stringValue(part.messageId) ?? stringValue(payload.messageId);
  return {
    type: "agent_message_chunk",
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    ...(messageId ? { messageId } : {}),
    content: stringValue(part.text) ?? "",
    // fork notice 是 part.upserted 里的结构化 synthetic text，不是模型正文 delta。
    // 这里提前投成 timeline divider，避免 UI 按普通消息渲染后丢掉横线。
    zcodeTimeline: timeline,
  };
}

export function compactFailureToTimelineEvent(
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  reason: string,
  endedAt: number,
): Extract<ZCodeStreamEvent, { type: "agent_message_chunk" }> {
  return {
    type: "agent_message_chunk",
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    content: "",
    zcodeTimeline: {
      version: 1,
      kind: "synthetic",
      type: "context_compaction",
      operationId: `compact-failed-${inputId ?? traceId}`,
      status: /abort|cancel|interrupt|stop/i.test(reason) ? "interrupted" : "failed",
      trigger: "manual",
      display: "separator",
      ...(inputId ? { inputId } : {}),
      reason,
      endedAt,
    },
  };
}

function timelineStatusValue(value: unknown): ZCodeTimelineStatus | undefined {
  return value === "started" ||
    value === "retrying" ||
    value === "skipped" ||
    value === "completed" ||
    value === "failed" ||
    value === "interrupted"
    ? value
    : undefined;
}

function timelineTriggerValue(value: unknown): ZCodeTimelineTrigger | undefined {
  return value === "manual" ||
    value === "auto" ||
    value === "reactive" ||
    value === "partial" ||
    value === "session_memory"
    ? value
    : undefined;
}
