/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离旧事件字段读取，沿用旧 task 协议。 */
import { resolveWorkspaceKey } from "@zcode/shared";

export interface TaskTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  cronAutomationId?: string;
  remoteSessionId?: string;
}

export function taskKey(target: TaskTarget): string {
  return `${resolveWorkspaceKey(target)}\u0000${target.taskId}`;
}

export function parentToolUseIdFromToolPayload(payload: Record<string, unknown>): string | null {
  return stringValue(payload.parentToolUseId) ?? stringValue(payload.parentToolCallId) ?? null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function nonNegativeIntegerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}
