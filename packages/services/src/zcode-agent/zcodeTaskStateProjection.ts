/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离会话状态投影，沿用旧 task 协议。 */
import {
  isZCodeModelRetryRecoveryProgressPayload,
  normalizeZCodeApiRetryStatus,
  zcodeApiRetryFromModelNetworkStatusPayload,
  zcodeApiRetryFromStreamRecoveryPayload,
  type InputId,
  type TraceId,
  type ZCodeApiRetryStatus,
  type ZCodePlanStep,
  type ZCodeSessionSettingsState,
  type ZCodeSessionStateSnapshot,
  type ZCodeStreamEvent,
  type ZCodeTaskGoal,
  type ZCodeTodoGroup,
} from "@zcode/shared";
import {
  formatModelPickerValue,
  getZCodeAgentAvailableModes,
  normalizeAvailableZCodeMode,
} from "./zcodeConfigOptions.js";
import { asRecord, numberValue, stringValue } from "./zcodeTaskProjectionValues.js";
import { projectTaskModelEvents } from "./zcodeTaskUsageProjection.js";

export function fromZCodeGoal(goal: unknown): ZCodeTaskGoal {
  const record = asRecord(goal);
  const time = asRecord(record.time);
  const status = stringValue(record.status);
  return {
    sessionID: stringValue(record.sessionID) ?? stringValue(record.sessionId) ?? "",
    targetID: stringValue(record.targetID) ?? stringValue(record.targetId) ?? "",
    objective: stringValue(record.objective) ?? "",
    summaryTitle: stringValue(record.summaryTitle) ?? null,
    status: isZCodeTaskGoalStatus(status) ? status : "active",
    tokenBudget: typeof record.tokenBudget === "number" ? record.tokenBudget : null,
    tokensUsed: numberValue(record.tokensUsed) ?? 0,
    timeUsedSeconds: numberValue(record.timeUsedSeconds) ?? 0,
    time: {
      created: numberValue(time.created) ?? numberValue(record.createdAt) ?? 0,
      updated: numberValue(time.updated) ?? numberValue(record.updatedAt) ?? 0,
    },
  };
}

function isZCodeTaskGoalStatus(status: string | undefined): status is ZCodeTaskGoal["status"] {
  return (
    status === "active" ||
    status === "paused" ||
    status === "budget_limited" ||
    status === "complete"
  );
}

function planSteps(
  todos: NonNullable<ZCodeSessionStateSnapshot["todos"]>,
  prefix: string,
): ZCodePlanStep[] {
  return todos.map((todo, index) => ({
    id: `${prefix}-${index}`,
    status: todo.status,
    title: todo.content,
  }));
}

export function sessionTodosToPlanSteps(
  todos: ZCodeSessionStateSnapshot["todos"],
): ZCodePlanStep[] | null {
  return todos?.length ? planSteps(todos, "todo") : null;
}

export function sessionTodoGroupsToRuntime(
  groups: ZCodeSessionStateSnapshot["todoGroups"],
): ZCodeTodoGroup[] | null {
  if (!groups || groups.length === 0) {
    return null;
  }
  return groups.map((group) => ({
    id: group.id,
    source: group.source,
    ...(group.goalIteration ? { goalIteration: group.goalIteration } : {}),
    ...(group.targetId ? { targetId: group.targetId } : {}),
    ...(group.startedAt ? { startedAt: group.startedAt } : {}),
    ...(group.updatedAt ? { updatedAt: group.updatedAt } : {}),
    todos: planSteps(group.todos, `${group.id}-todo`),
  }));
}

export function projectTaskSettings(
  taskId: string,
  traceId: TraceId,
  settings: ZCodeSessionSettingsState,
  reason: string | undefined,
): ZCodeStreamEvent[] {
  const currentValue = formatModelPickerValue(settings.model.current);
  return [
    {
      type: "mode_update",
      taskId,
      traceId,
      currentModeId: normalizeAvailableZCodeMode(settings.mode.current),
      availableModes: getZCodeAgentAvailableModes(),
    },
    {
      type: "glm_agent_model_state_update",
      taskId,
      traceId,
      version: 1,
      sessionId: taskId,
      reason:
        reason === "thought_level_changed"
          ? "thought_level_changed"
          : reason === "model_changed"
            ? "model_changed"
            : "session_initialized",
      model: { currentValue },
      thoughtLevel: {
        enabled: settings.thoughtLevel.enabled,
        currentValue: settings.thoughtLevel.current,
        options: settings.thoughtLevel.available.map((option) => ({
          value: option.value,
          name: option.label,
        })),
      },
      contextWindow: {
        tokens:
          settings.model.available.find(
            (option) => formatModelPickerValue(option.ref) === currentValue,
          )?.contextWindow ?? 0,
      },
    },
  ];
}

export function projectTaskSessionInfo(
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  eventId: string | undefined,
  payload: Record<string, unknown>,
  projection: Record<string, unknown>,
): ZCodeStreamEvent[] {
  const events = projectTaskModelEvents(taskId, traceId, inputId, eventId, payload, projection);
  const title = stringValue(payload.title);
  if (title) {
    events.push({
      type: "session_info_update",
      taskId,
      traceId,
      ...(inputId ? { inputId } : {}),
      title,
    });
  }
  const apiRetry = apiRetryFromSessionInfoPayload(payload);
  if (apiRetry !== undefined) {
    events.push({
      type: "session_info_update",
      taskId,
      traceId,
      ...(inputId ? { inputId } : {}),
      apiRetry,
    });
  }
  if ("target" in payload && ("action" in payload || "source" in payload)) {
    events.push({
      type: "session_info_update",
      taskId,
      traceId,
      ...(inputId ? { inputId } : {}),
      target: {
        action: stringValue(payload.action) === "cleared" ? "cleared" : "set",
        source: stringValue(payload.source) === "tool" ? "tool" : "runtime",
        target: payload.target ? fromZCodeGoal(payload.target) : null,
        previousTarget: payload.previousTarget ? fromZCodeGoal(payload.previousTarget) : undefined,
      },
    });
  }
  return events;
}

function apiRetryFromSessionInfoPayload(
  payload: Record<string, unknown>,
): ZCodeApiRetryStatus | null | undefined {
  // 顶层只看字段是否存在；旧载荷的嵌套值无效时继续查找，显式 null 则清空。
  if ("apiRetry" in payload) return normalizeZCodeApiRetryStatus(payload.apiRetry);
  if (payload.runtime) {
    const retry = normalizeZCodeApiRetryStatus(asRecord(payload.runtime).apiRetry);
    if (retry !== undefined) return retry;
  }
  if (payload._meta) {
    const retry = normalizeZCodeApiRetryStatus(asRecord(asRecord(payload._meta).zcode).apiRetry);
    if (retry !== undefined) return retry;
  }
  return (
    zcodeApiRetryFromStreamRecoveryPayload(payload) ??
    zcodeApiRetryFromModelNetworkStatusPayload(payload)
  );
}

export function maybeBuildApiRetryClearOnModelProgress(
  hasActiveApiRetry: boolean,
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  payload: Record<string, unknown>,
): Extract<ZCodeStreamEvent, { type: "session_info_update" }> | null {
  if (!hasActiveApiRetry || !isZCodeModelRetryRecoveryProgressPayload(payload)) {
    return null;
  }
  // 重试请求开始不代表恢复成功，立即清会让输入栏闪烁；
  // 只有 retry attempt 真的产出模型内容，才清掉“重试中”运行态。
  return {
    type: "session_info_update",
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    apiRetry: null,
  };
}
