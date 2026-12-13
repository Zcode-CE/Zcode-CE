/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离快照消息和工具投影，沿用旧 task 协议。 */
import {
  attachZCodeBackgroundTaskNotificationToRaw,
  collectZCodeBackgroundTaskNotificationsByToolUseId,
  getZCodeGoalActiveIterationCount,
  getZCodeGoalIterationByAssistantMessageId,
  getZCodeUserVisibleMessages,
  textFromZCodeMessageParts,
  zcodeBackgroundTaskNotificationToolUpdateStatus,
  type ZCodeBackgroundTaskNotificationInfo,
  type ZCodeMessagePart,
  type ZCodeMessageWithParts,
  type ZCodePersistedMessage,
  type ZCodePersistedMessagePart,
  type ZCodePersistedToolCall,
  type ZCodePromptAttachment,
  type ZCodeSessionStateSnapshot,
  type ZCodeTimelineMeta,
} from "@zcode/shared";
import { formatModelPickerValue } from "./zcodeConfigOptions.js";
import { asRecord, numberValue, stringValue } from "./zcodeTaskProjectionValues.js";
import {
  forkTimelineFromMetadata,
  projectSnapshotTimeline,
  synthesizeCompactionTimeline,
} from "./zcodeTaskTimelineProjection.js";

export interface LiveToolProjection {
  parentToolUseId: string | null;
  tool: ZCodePersistedToolCall;
  toolId: string;
}

export function projectTaskMessages(
  snapshot: ZCodeSessionStateSnapshot,
  liveTools: ReadonlyMap<string, LiveToolProjection> | undefined,
): { messages: ZCodePersistedMessage[]; mergedToolCount: number } {
  const { target } = snapshot.projection;
  const iterations = target ? goalIterations(snapshot, target) : undefined;
  const notifications = collectZCodeBackgroundTaskNotificationsByToolUseId(snapshot.messages);
  const visible = getZCodeUserVisibleMessages(snapshot.messages, { target });
  const messages = projectSnapshotTimeline(
    visible.map((message) =>
      mapMessage(
        message,
        message.info.role === "assistant" ? iterations?.get(message.info.messageId) : undefined,
        notifications,
      ),
    ),
    snapshot,
  );
  const mergedToolCount =
    liveTools?.size && messages.length ? mergeLiveTools(messages, liveTools) : 0;
  return { messages, mergedToolCount };
}

function goalIterations(
  snapshot: ZCodeSessionStateSnapshot,
  target: NonNullable<ZCodeSessionStateSnapshot["projection"]["target"]>,
) {
  const timeline = snapshot.runtime.goalVerificationTimeline;
  const maxGoalIteration = getZCodeGoalActiveIterationCount({
    targetStatus: target.status ?? null,
    timeline: target.targetId
      ? timeline?.filter((item) => item.targetId === target.targetId)
      : timeline,
  });
  return getZCodeGoalIterationByAssistantMessageId(snapshot.messages, {
    ...(maxGoalIteration > 0 ? { maxGoalIteration } : {}),
    target,
  });
}

function mapMessage(
  { info, parts }: ZCodeMessageWithParts,
  goalIteration: number | undefined,
  notifications: ReadonlyMap<string, ZCodeBackgroundTaskNotificationInfo>,
): ZCodePersistedMessage {
  let tools: ZCodePersistedToolCall[] | undefined;
  let orderedParts: ZCodePersistedMessagePart[] | undefined;
  let attachments: ZCodePromptAttachment[] | undefined;
  let syntheticTimeline: ZCodeTimelineMeta | undefined;
  let thought = "";
  for (const part of parts) {
    if (part.type === "text") {
      syntheticTimeline ??= forkTimelineFromMetadata(part.metadata);
      if (info.role === "assistant")
        (orderedParts ??= []).push({ type: "content", content: part.text });
    } else if (part.type === "compaction") {
      syntheticTimeline ??= synthesizeCompactionTimeline(part);
    } else if (info.role === "user" && part.type === "file") {
      (attachments ??= []).push(mapPromptAttachmentFromFilePart(part));
    } else if (info.role === "assistant" && part.type === "reasoning") {
      thought += part.text ?? "";
      (orderedParts ??= []).push({ type: "thought", content: part.text });
    } else if (info.role === "assistant" && part.type === "tool") {
      const toolIndex = (tools ??= []).push(mapToolPart(part, notifications)) - 1;
      (orderedParts ??= []).push({ type: "tool-call", toolIndex });
    }
  }
  return {
    id: info.messageId,
    role: info.role,
    content: textFromZCodeMessageParts(parts),
    timestamp: info.time.created,
    // 未绑定恢复仍需呈现完整历史，不能为缺失的消息来源补默认模型。
    model: info.model ? formatModelPickerValue(info.model) : undefined,
    ...(syntheticTimeline ? { syntheticTimeline } : {}),
    ...(attachments ? { attachments } : {}),
    ...(info.role === "assistant"
      ? {
          ...(goalIteration ? { goalIteration } : {}),
          durationMs: info.time.completed ? info.time.completed - info.time.created : undefined,
          thought: thought || undefined,
          tools,
          parts: orderedParts,
        }
      : {}),
  };
}

function mapPromptAttachmentFromFilePart(
  part: Extract<ZCodeMessagePart, { type: "file" }>,
): ZCodePromptAttachment {
  const mimeType = part.mime || "application/octet-stream";
  const metadata = asRecord(part.metadata);
  const filename = part.filename?.trim() || filenameFromPathLike(part.url) || "attachment";
  const sizeBytes = numberValue(metadata.sizeBytes);
  const dataBase64 = dataBase64FromDataUrl(part.url);
  const localPath = localPathFromAttachmentPart(part.url, metadata);

  // 历史恢复链路之前只把 file part 当作模型上下文，不回填 UI 的 attachments 字段。
  // 用户消息恢复后附件 chip 因此消失；这里从 agent 持久化的 file part 反投影回发送时的附件形态。
  const image = mimeType.startsWith("image/");
  if (image || mimeType.startsWith("video/")) {
    return {
      kind: image ? "image" : "video",
      filename,
      mimeType,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(dataBase64 ? { dataBase64 } : {}),
      ...(localPath ? { localPath } : {}),
    };
  }

  if (mimeType.startsWith("audio/")) {
    return {
      kind: "audio",
      filename,
      mimeType,
      ...(dataBase64 ? { dataBase64 } : {}),
      ...(localPath ? { localPath } : {}),
    };
  }

  const textContent = !localPath ? stringValue(asRecord(metadata.preview).text) : undefined;
  return {
    kind: "file",
    filename,
    mimeType,
    sizeBytes: sizeBytes ?? 0,
    ...(dataBase64 ? { dataBase64 } : {}),
    ...(textContent !== undefined ? { textContent } : {}),
    ...(localPath ? { localPath } : {}),
  };
}

function dataBase64FromDataUrl(value: string): string | undefined {
  const match = /^data:[^;,]+;base64,(.*)$/i.exec(value);
  return match?.[1] || undefined;
}

function localPathFromAttachmentPart(
  url: string,
  metadata: Record<string, unknown>,
): string | undefined {
  const originalUrl = stringValue(metadata.originalUrl);
  if (originalUrl && isAbsolutePathLike(originalUrl)) {
    return originalUrl;
  }
  return isAbsolutePathLike(url) ? url : undefined;
}

function isAbsolutePathLike(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");
}

function filenameFromPathLike(value: string): string | undefined {
  if (value.startsWith("data:")) {
    return undefined;
  }
  const pathPart = value.split(/[?#]/u)[0] ?? "";
  const segments = pathPart.split(/[\\/]/u).filter(Boolean);
  const filename = segments.at(-1)?.trim();
  return filename && !filename.includes("://") ? filename : undefined;
}

function mapToolPart(
  part: Extract<ZCodeMessagePart, { type: "tool" }>,
  backgroundTaskNotifications: ReadonlyMap<string, ZCodeBackgroundTaskNotificationInfo>,
): ZCodePersistedToolCall {
  const state = part.state;
  const taskNotification = backgroundTaskNotifications.get(part.callId);
  // ZCode Protocol 的 part.callId 是实时流和终态 snapshot 共同的工具身份。
  // 以前只保存 metadata 会丢掉 toolCallId，手机 replayable 里 result-only 临时工具就无法被终态快照覆盖。
  const raw = attachZCodeBackgroundTaskNotificationToRaw(
    attachToolCallIdToRaw("metadata" in state ? (state.metadata ?? state) : state, part.callId),
    taskNotification,
  );
  if (state.status === "completed") {
    // snapshot 里的 completed 是 background Agent launch ACK；failed
    // notification 必须在 replayable restore 中覆盖它，但不能顺带改变 stopped 等既有语义。
    const notificationStatus = taskNotification?.status
      ? zcodeBackgroundTaskNotificationToolUpdateStatus(taskNotification.status)
      : undefined;
    const notificationFailed = notificationStatus === "failed";
    return {
      toolName: part.tool,
      title: state.title || part.tool,
      kind: part.tool,
      status: notificationFailed ? "failed" : "completed",
      input: state.input,
      output: state.output,
      ...(notificationFailed && taskNotification?.error ? { error: taskNotification.error } : {}),
      raw,
    };
  }
  if (state.status === "error") {
    return {
      toolName: part.tool,
      title: part.tool,
      kind: part.tool,
      status: "failed",
      input: state.input,
      error: state.error,
      raw,
    };
  }
  return {
    toolName: part.tool,
    title: "title" in state && state.title ? state.title : part.tool,
    kind: part.tool,
    input: state.input,
    raw,
  };
}

function attachToolCallIdToRaw(raw: unknown, toolCallId: string): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { toolCallId, raw };
  }
  return {
    ...raw,
    toolCallId:
      typeof (raw as Record<string, unknown>).toolCallId === "string"
        ? (raw as Record<string, unknown>).toolCallId
        : toolCallId,
  };
}

// 仅写本次 map/coalesce 新建的消息和数组，不改协议快照或实时投影表。
// 已有工具在 mapMessage 时已绑定 tool-call part；只有新增工具需要追加位置。
function mergeLiveTools(
  messages: ZCodePersistedMessage[],
  liveTools: ReadonlyMap<string, LiveToolProjection>,
): number {
  let merged = 0;
  let lastAssistant: ZCodePersistedMessage | undefined;
  for (const { toolId, tool, parentToolUseId } of liveTools.values()) {
    const existing = findToolLocation(messages, toolId);
    if (existing) {
      const { tools, index } = existing;
      tools[index] = mergePersistedToolCall(tools[index], tool);
    } else {
      const parent = parentToolUseId ? findToolLocation(messages, parentToolUseId) : undefined;
      const message =
        parent?.message ??
        (lastAssistant ??= messages.findLast((item) => item.role === "assistant"));
      if (!message) continue;
      const toolIndex = (message.tools ??= []).push(tool) - 1;
      (message.parts ??= []).push({ type: "tool-call", toolIndex });
    }
    merged += 1;
  }
  return merged;
}

function findToolLocation(messages: readonly ZCodePersistedMessage[], toolId: string) {
  for (const message of messages) {
    const { tools } = message;
    if (!tools) continue;
    const index = tools.findIndex((tool) => stringValue(asRecord(tool.raw).toolCallId) === toolId);
    if (index >= 0) return { message, tools, index };
  }
  return undefined;
}

function mergeToolRaw(snapshotRaw: unknown, liveRaw: unknown): unknown {
  const snapshotRecord = asRecord(snapshotRaw);
  const liveRecord = asRecord(liveRaw);
  if (Object.keys(snapshotRecord).length === 0) {
    return liveRaw;
  }
  if (Object.keys(liveRecord).length === 0) {
    return snapshotRaw;
  }
  return {
    ...liveRecord,
    ...snapshotRecord,
    parentToolCallId:
      stringValue(snapshotRecord.parentToolCallId) ?? stringValue(liveRecord.parentToolCallId),
    toolCallId: stringValue(snapshotRecord.toolCallId) ?? stringValue(liveRecord.toolCallId),
  };
}

function mergePersistedToolCall(
  snapshotTool: ZCodePersistedToolCall | undefined,
  liveTool: ZCodePersistedToolCall,
): ZCodePersistedToolCall {
  if (!snapshotTool) {
    return liveTool;
  }
  return {
    ...liveTool,
    ...snapshotTool,
    // 终态 snapshot 来自父 session message parts，可能没有 live mirror 的
    // subagent parentToolCallId/raw/output。这里把 snapshot 作为终态事实源，同时保留
    // live 协议事件已经提供的父子归属和大字段，避免 task_complete 后工具树被覆盖丢失。
    input: snapshotTool.input ?? liveTool.input,
    output: snapshotTool.output ?? liveTool.output,
    raw: mergeToolRaw(snapshotTool.raw, liveTool.raw),
    error: snapshotTool.error ?? liveTool.error,
    status: snapshotTool.status ?? liveTool.status,
    snapshotRefs: snapshotTool.snapshotRefs ?? liveTool.snapshotRefs,
  };
}
