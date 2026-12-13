// Modified by ZCode: 从 botsService.ts 归并 /status 文案与状态投影（zai-org/ZCode aac47556，Apache-2.0）。
import type { Locale, ZCodeSessionFile, ZCodeStreamEvent, ZCodeTaskMeta } from "@zcode/shared";
import { buildPerTurnChangeSummaries } from "../session/taskChangeSummary.js";
import { formatBotMessage as msg, type BotMessageId } from "./messages.js";

const MS_IN_SECOND = 1_000;
const MS_IN_MINUTE = 60 * MS_IN_SECOND;
const MS_IN_HOUR = 60 * MS_IN_MINUTE;
const MS_IN_DAY = 24 * MS_IN_HOUR;

export function taskStatus(task: ZCodeTaskMeta): string {
  return task.status ?? "running";
}

export function formatTaskRunningDuration(durationMs: number): string {
  const safeDurationMs = Math.max(durationMs, 0);
  const days = Math.floor(safeDurationMs / MS_IN_DAY);
  const hours = Math.floor((safeDurationMs % MS_IN_DAY) / MS_IN_HOUR);
  const minutes = Math.floor((safeDurationMs % MS_IN_HOUR) / MS_IN_MINUTE);
  const seconds = Math.floor((safeDurationMs % MS_IN_MINUTE) / MS_IN_SECOND);
  const parts: string[] = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0) {
    parts.push(`${minutes}m`);
  }
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds}s`);
  }

  return parts.join(" ");
}

function readRunningTaskStartedAt(
  snapshot: ZCodeSessionFile | null,
  task: ZCodeTaskMeta,
): number | null {
  const messages = snapshot?.messages ?? [];
  const assistantStartedAt = messages.findLast(
    (message) => message.role === "assistant",
  )?.timestamp;
  if (assistantStartedAt !== undefined) {
    return assistantStartedAt;
  }
  const userStartedAt = messages.findLast((message) => message.role === "user")?.timestamp;
  if (userStartedAt !== undefined) {
    return userStartedAt;
  }
  return task.createdAt ?? task.updatedAt ?? null;
}

export function formatStatusTaskLine(task: ZCodeTaskMeta, label = "Task"): string {
  return `${label}: ${task.title} (${task.taskId})`;
}

function formatStatusStateValue(locale: Locale | undefined, state: string): string {
  if (locale === "en-US") return state;
  switch (state) {
    case "draft":
      return msg(locale, "statusDraft");
    case "remote disconnected":
      return msg(locale, "statusRemoteDisconnected");
    case "running":
      return msg(locale, "streamingStatusRunning");
    case "completed":
      return msg(locale, "streamingStatusCompleted");
    case "error":
    case "failed":
      return msg(locale, "streamingStatusFailed");
    case "cancelled":
      return msg(locale, "statusCancelled");
    case "stopped":
      return msg(locale, "statusStopped");
    default:
      return state;
  }
}

export function formatBotStatus(
  locale: Locale | undefined,
  workspace: string,
  model: string,
  status:
    | { disconnected: true; taskId: string | null; workspacePath: string }
    | {
        disconnected: false;
        task: ZCodeTaskMeta | null;
        workedDurationMs: number | null;
        latestProgress: string | null | undefined;
      },
): string {
  const line = (label: BotMessageId, value: string) => `${msg(locale, label)}: ${value}`;
  const lines = [line("statusWorkspace", workspace), line("statusModel", model), "------"];
  if (status.disconnected) {
    lines.push(
      line("statusTask", status.taskId ?? msg(locale, "statusDraft")),
      line("statusState", formatStatusStateValue(locale, "remote disconnected")),
      msg(locale, "remoteDisconnectedStatus", { workspacePath: status.workspacePath }),
    );
  } else {
    const { task, workedDurationMs, latestProgress } = status;
    lines.push(
      task
        ? formatStatusTaskLine(task, msg(locale, "statusTask"))
        : line("statusTask", msg(locale, "statusDraft")),
      line("statusState", formatStatusStateValue(locale, task ? taskStatus(task) : "draft")),
    );
    if (workedDurationMs !== null) {
      lines.push(line("statusWorked", formatTaskRunningDuration(workedDurationMs)));
    }
    if (latestProgress) lines.push(line("statusProgress", latestProgress));
  }
  return lines.join("\n");
}

export function readTaskWorkedDurationMs(
  snapshot: ZCodeSessionFile | null,
  task: ZCodeTaskMeta,
): number | null {
  const status = taskStatus(task);
  if (status === "running") {
    const startedAt = readRunningTaskStartedAt(snapshot, task);
    if (startedAt === null) {
      return null;
    }
    // Bugfix: 第三方 /status 之前把运行时长塞进 Task 行；这里按 UI 的已工作时长语义单独输出 Worked。
    return Math.max(Date.now() - startedAt, 0);
  }
  const completedDurationMs = snapshot?.messages.findLast(
    (message) => message.role === "assistant",
  )?.durationMs;
  if (completedDurationMs !== undefined) {
    return completedDurationMs;
  }
  if (
    task.updatedAt !== undefined &&
    task.createdAt !== undefined &&
    task.updatedAt >= task.createdAt
  ) {
    return task.updatedAt - task.createdAt;
  }
  return null;
}

export function readAssistantTurnChangeSummary(
  snapshot: ZCodeSessionFile | null,
  turnIndex: number,
): ZCodeTaskMeta["changeSummary"] | null {
  const turn = snapshot?.fileChanges?.find((item) => item.turnIndex === turnIndex);
  if (!turn) return null;
  const summary = buildPerTurnChangeSummaries([turn]).get(turnIndex);
  return summary && summary.fileCount > 0 && summary.files.length > 0 ? summary : null;
}

export function normalizeStatusProgressText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function truncateLiveStatusProgressText(value: string, maxLength = 1000): string {
  return value.length > maxLength ? value.slice(value.length - maxLength) : value;
}

function readStatusStringField(value: unknown, keys: readonly string[]): string | null {
  if (typeof value === "string") {
    const text = normalizeStatusProgressText(value);
    return text || null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string") {
      const text = normalizeStatusProgressText(candidate);
      if (text) {
        return text;
      }
    }
  }
  return null;
}

export function formatStatusStreamToolProgress(
  event: Extract<ZCodeStreamEvent, { type: "tool_call" | "tool_call_update" }>,
): string | null {
  const title = normalizeStatusProgressText(event.title ?? event.kind ?? "tool");
  const detail =
    readStatusStringField(event.input, ["command", "path", "file_path", "filePath", "prompt"]) ??
    ("content" in event
      ? readStatusStringField(event.content, ["command", "path", "file_path", "filePath", "prompt"])
      : null) ??
    readStatusStringField(event.raw, ["command", "path", "file_path", "filePath", "prompt"]);
  const status = "status" in event && event.status ? ` [${event.status}]` : "";
  return detail ? `${title}${status}: ${detail}` : `${title}${status}`;
}
