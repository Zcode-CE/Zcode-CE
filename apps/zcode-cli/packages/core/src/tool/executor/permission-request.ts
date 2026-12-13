// Modified by ZCode: 对齐上游 permission-request.ts，沿用 CE 的事件和 broker 契约。
import {
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
  type PermissionOptionsPolicy,
  type ToolResultDisplayPayload,
  type TraceContext,
} from "@zcode/contracts";
import type { PermissionDecisionResult } from "../../permission/service.js";
import type { ExecutableToolCall, ToolEntry, ToolPermissionRulePolicy } from "../types.js";
import { emitPermissionRequested } from "./events.js";
import { runPermissionRequestHooks } from "./hook-flow.js";
import { racePermissionResponders } from "./permission-responder-race.js";
import { buildDefaultPermissionUpdates } from "./permission-suggestions.js";
import type { ToolExecutorDeps } from "./types.js";

// Modified by ZCode:F3（自上游 permission-response.ts 合并）：guarded 的 user-once 应答形状校验。
// 单次确认不能被任何规则持久化（permissionUpdates / sessionPermissionUpdates 必须为空），
// modify 必须带 modifiedInput；越界形状直接抛 InvalidInput，而不是替用户做决定。
export function validatePermissionResponse(response: PermissionBrokerResult, once: boolean): void {
  if (
    !response ||
    !["allow", "deny", "modify", ...(once ? [] : ["escalate"])].includes(response.decision) ||
    (response.reason !== undefined && typeof response.reason !== "string") ||
    (response.permissionUpdates !== undefined &&
      (!Array.isArray(response.permissionUpdates) ||
        (once && response.permissionUpdates.length > 0))) ||
    (response.decision === "modify" && response.modifiedInput === undefined) ||
    (response.sessionPermissionUpdates !== undefined &&
      (!Array.isArray(response.sessionPermissionUpdates) ||
        (once && response.sessionPermissionUpdates.length > 0)))
  ) {
    throw createCoreError(
      CoreErrorType.InvalidInput,
      "Invalid permission response; single-use requests cannot persist project rules",
      { recoverable: true },
    );
  }
}

/** 首次询问与改写后的询问共用事件和应答通道，只有首次允许 hook 参与竞速。 */
export async function requestPermissionResponse(params: {
  deps: ToolExecutorDeps;
  toolCall: ExecutableToolCall;
  entry: ToolEntry;
  input: unknown;
  decision: PermissionDecisionResult;
  rulePolicy?: ToolPermissionRulePolicy;
  approval: { display?: ToolResultDisplayPayload; optionsPolicy?: PermissionOptionsPolicy };
  requestId: string;
  traceContext: TraceContext;
  runHooks: boolean;
  signal?: AbortSignal;
}) {
  const { deps, toolCall, input, decision, requestId, traceContext, signal } = params;
  const { mode } = decision;
  const suggestedPermissionUpdates =
    params.rulePolicy?.suggestedPermissionUpdates ??
    buildDefaultPermissionUpdates(toolCall.name, input, params.entry.permissionCapabilityGroup);
  const approval = decision.optionsPolicy
    ? { ...params.approval, optionsPolicy: decision.optionsPolicy }
    : params.approval;
  await emitPermissionRequested(
    deps,
    toolCall,
    input,
    requestId,
    decision.riskLevel,
    decision.reason,
    suggestedPermissionUpdates,
    traceContext,
    approval,
  );

  // broker 和 hook 必须并发启动。串行等待 hook 会让界面可见时尚无 broker 接收用户应答。
  return racePermissionResponders({
    onHookFailure: (error) => {
      deps.logger?.warn("PermissionRequest hook chain failed; waiting for client decision", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "tool.permission.hook_race_forfeited",
        module: "core.tool.executor",
        requestId,
        status: "waiting",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
      });
    },
    requestBroker: (brokerSignal, claimResponse) =>
      deps.permissionBroker.requestPermission(
        {
          input,
          mode,
          reason: decision.reason ?? `Tool ${toolCall.name} requires approval`,
          requestId,
          requestedAt: new Date(),
          riskLevel: decision.riskLevel,
          ruleId: decision.ruleId,
          sessionId: deps.sessionId,
          sideEffectScope: decision.sideEffectScope,
          suggestedPermissionUpdates,
          ...(approval.optionsPolicy ? { optionsPolicy: approval.optionsPolicy } : {}),
          ...(decision.approvalMode ? { approvalMode: decision.approvalMode } : {}),
          toolCallId: toolCall.id as PermissionBrokerRequest["toolCallId"],
          toolName: toolCall.name,
          traceId: traceContext.traceId,
          turnId: traceContext.turnId ?? deps.turnId,
        },
        { signal: brokerSignal, claimResponse, timeoutMs: deps.permissionTimeoutMs },
      ),
    runHooks: (hookSignal) =>
      params.runHooks
        ? runPermissionRequestHooks(
            deps,
            toolCall,
            input,
            requestId,
            decision,
            mode,
            traceContext,
            hookSignal,
          )
        : Promise.resolve(undefined),
    signal,
  });
}
