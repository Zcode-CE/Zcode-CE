// Modified by ZCode: 前台记忆写入统一走普通审批；hook 改写需复核的目标时另发独立请求。
import {
  CoreErrorType,
  createCoreError,
  isCoreError,
  traceContextToLogContext,
  type CollaborationMode,
  type PermissionBrokerResult,
  type PermissionRuleset,
  type TraceContext,
  type ToolExecutionSpanWriter,
} from "@zcode/contracts";
import type { HookRunResult } from "../../hooks/index.js";
import type { ExecutableToolCall, ToolEntry, ToolExecutionResult } from "../types.js";
import { normalizeToolExecutionInput } from "../input-normalization.js";
import { resolveToolApproval } from "./approval-gate.js";
import { createErrorResult, createPermissionErrorResult } from "./errors.js";
import { emitPermissionDenied, emitPermissionResolved } from "./events.js";
import { applyPreToolPermissionDecision } from "./hook-flow.js";
import { requestPermissionResponse, validatePermissionResponse } from "./permission-request.js";
import {
  loadProjectPermissionRuleset,
  persistProjectPermissionUpdates,
} from "./permission-rules-persistence.js";
import { checkToolPermission, targetsMemoryFile } from "./permission-input-recheck.js";
// Modified by ZCode:F6：确认窗里批准前的调整落进入参（授权之后、handler 之前）。
import { applyPermissionInputAdjustments } from "./permission-input-adjustments.js";
import type { ToolExecutorDeps } from "./types.js";
import { summarizeInput } from "./utils.js";
import { validateInput } from "./validation.js";

type ToolPermissionFlowResult =
  | {
      allowed: true;
      executionInput: unknown;
      permissionWaitMs?: number;
      // Modified by ZCode:F6：确认窗调整中实际生效的那部分（applyInputAdjustments 的 applied）。
      inputAdjustments?: Readonly<Record<string, unknown>>;
    }
  | { allowed: false; result: ToolExecutionResult };

export async function resolveToolPermission(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  entry: ToolEntry,
  executionInput: unknown,
  preToolHookResult: HookRunResult,
  mode: CollaborationMode,
  traceContext: TraceContext,
  signal?: AbortSignal,
  telemetry?: ToolExecutionSpanWriter,
): Promise<ToolPermissionFlowResult> {
  let projectRules: PermissionRuleset | null;
  try {
    projectRules = await loadProjectPermissionRuleset(deps);
  } catch (error) {
    return {
      allowed: false,
      result: createErrorResult(
        toolCall,
        createCoreError(CoreErrorType.StorageError, "Failed to load project permission rules", {
          cause: error instanceof Error ? error : undefined,
          context: { sessionId: deps.sessionId, toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: true,
        }),
      ),
    };
  }

  // 修复原因：按记忆目录和扩展名放行会覆盖 Plan 的只读拒绝和 build 的审批。
  // 首次判定和 hook 改写后均以 PermissionService 为准，目录只用于判断是否需要重新询问。
  const initial = checkToolPermission(
    deps,
    entry,
    toolCall.name,
    mode,
    executionInput,
    projectRules,
  );
  let permissionDecision = applyPreToolPermissionDecision(
    initial.decision,
    preToolHookResult,
    mode,
  );

  deps.logger?.debug("Tool permission evaluated", {
    ...traceContextToLogContext(traceContext),
    decision: permissionDecision.decision,
    event: "tool.permission.evaluated",
    inputSummary: summarizeInput(toolCall.input),
    mode,
    module: "core.tool.executor",
    reason: permissionDecision.reason,
    riskLevel: permissionDecision.riskLevel,
    ruleId: permissionDecision.ruleId,
    sideEffectScope: permissionDecision.sideEffectScope,
    status:
      permissionDecision.decision === "allow"
        ? "completed"
        : permissionDecision.decision === "ask"
          ? "waiting"
          : "failed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  });

  if (permissionDecision.allowed) {
    telemetry?.setPermissionDecision("not_required");
    return { allowed: true, executionInput };
  }

  if (permissionDecision.decision === "deny") {
    telemetry?.setPermissionDecision("denied");
    await emitPermissionDenied(deps, toolCall, permissionDecision.reason, traceContext);

    deps.logger?.warn("Tool permission denied", {
      ...traceContextToLogContext(traceContext),
      decision: permissionDecision.decision,
      event: "tool.permission.denied",
      mode,
      module: "core.tool.executor",
      reason: permissionDecision.reason,
      ruleId: permissionDecision.ruleId,
      status: "failed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
    return {
      allowed: false,
      result: createPermissionErrorResult(toolCall, permissionDecision.reason, {
        decision: permissionDecision.decision,
        mode,
        ruleId: permissionDecision.ruleId,
      }),
    };
  }

  // 传 rulePolicy：Bash 用它在运行时收窄选项集（危险命令不得持久授权），
  // 静态的 entry.permission.askOptions 表达不了「取决于这次命令内容」的策略。
  const approval = resolveToolApproval(
    deps,
    toolCall,
    entry,
    executionInput,
    traceContext,
    initial.rulePolicy,
  );
  if (approval.gate === "proceed") {
    telemetry?.setPermissionDecision("not_required");
    return { allowed: true, executionInput };
  }

  let requestId = `perm_${crypto.randomUUID()}`;
  let brokerResult: PermissionBrokerResult;
  let hookInputApproved = false;
  const permissionWaitStartedAt = Date.now();
  try {
    telemetry?.markPermissionRequested();
    const request = { deps, toolCall, entry, traceContext, signal };
    const outcome = await requestPermissionResponse({
      ...request,
      input: executionInput,
      decision: permissionDecision,
      rulePolicy: initial.rulePolicy,
      approval,
      requestId,
      runHooks: true,
    });
    brokerResult = outcome.result;
    if (outcome.source === "hook" && brokerResult.decision === "modify") {
      const modifiedInput = normalizeToolExecutionInput({
        entry,
        input: brokerResult.modifiedInput ?? executionInput,
        logger: deps.logger,
        source: "permission",
      });
      const invalid = validateInput(modifiedInput, entry);
      if (invalid) throw invalid;

      const { decision, rulePolicy } = checkToolPermission(
        deps,
        entry,
        toolCall.name,
        mode,
        modifiedInput,
        projectRules,
      );
      executionInput = modifiedInput;
      if (decision.decision === "deny") {
        permissionDecision = decision;
        brokerResult = { decision: "deny", reason: decision.reason };
      } else if (
        decision.decision === "ask" &&
        (decision.ruleId === "rule.project.ask" ||
          targetsMemoryFile(deps, toolCall.name, modifiedInput))
      ) {
        // 原请求的应答只对原目标有效。先结束它再展示新目标，迟到的应答不能批准新输入。
        await emitPermissionResolved(deps, toolCall, requestId, brokerResult, traceContext);
        requestId = `perm_${crypto.randomUUID()}`;
        permissionDecision = decision;
        const next = await requestPermissionResponse({
          ...request,
          input: modifiedInput,
          decision,
          rulePolicy,
          approval: resolveToolApproval(
            deps,
            toolCall,
            entry,
            modifiedInput,
            traceContext,
            rulePolicy,
          ),
          requestId,
          runHooks: false,
        });
        brokerResult = next.result;
      } else {
        hookInputApproved = true;
      }
    }
  } catch (error) {
    telemetry?.setPermissionDecision("denied");
    const coreError = isCoreError(error)
      ? error
      : createCoreError(CoreErrorType.PermissionDenied, "Permission request failed", {
          cause: error instanceof Error ? error : undefined,
          context: { requestId, toolCallId: toolCall.id, toolName: toolCall.name },
          recoverable: true,
        });
    await emitPermissionResolved(
      deps,
      toolCall,
      requestId,
      {
        decision: "deny",
        reason: coreError.message,
        resolvedAt: new Date(),
      },
      traceContext,
    );
    return { allowed: false, result: createErrorResult(toolCall, coreError) };
  }

  // Modified by ZCode:F3：guarded 的单次确认（user-once）要求 broker 应答形状合法：
  // 不得携带任何持久/会话规则更新（不可绕过的确认不能被规则化），modify 必须带 modifiedInput。
  if (mode === "guarded") {
    validatePermissionResponse(brokerResult, permissionDecision.approvalMode === "user-once");
  }

  const resolvedPermission = {
    ...brokerResult,
    resolvedAt: brokerResult.resolvedAt ?? new Date(),
  };
  const permissionWaitMs = Math.max(0, Math.round(Date.now() - permissionWaitStartedAt));
  await emitPermissionResolved(deps, toolCall, requestId, resolvedPermission, traceContext);

  deps.logger?.info("Tool permission resolved", {
    ...traceContextToLogContext(traceContext),
    decision: resolvedPermission.decision,
    event: "tool.permission.resolved",
    mode,
    module: "core.tool.executor",
    reason: resolvedPermission.reason,
    requestId,
    status:
      resolvedPermission.decision === "allow" || resolvedPermission.decision === "modify"
        ? "completed"
        : "failed",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
  });

  if (resolvedPermission.decision === "deny") {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createPermissionErrorResult(
        toolCall,
        resolvedPermission.reason,
        {
          decision: resolvedPermission.decision,
          mode,
          reasonSource: resolvedPermission.reasonSource,
          requestId,
          ruleId: permissionDecision.ruleId,
        },
        resolvedPermission.preserveReasonFormatting
          ? { preserveReasonFormatting: true }
          : undefined,
      ),
    };
  }

  if (resolvedPermission.decision === "escalate") {
    telemetry?.setPermissionDecision("denied");
    return {
      allowed: false,
      result: createErrorResult(
        toolCall,
        createCoreError(
          CoreErrorType.PermissionEscalation,
          resolvedPermission.reason ?? `Permission escalation requested for ${toolCall.name}`,
          {
            context: {
              decision: resolvedPermission.decision,
              mode,
              requestId,
              ruleId: permissionDecision.ruleId,
              toolName: toolCall.name,
            },
            recoverable: true,
          },
        ),
      ),
    };
  }

  if (resolvedPermission.permissionUpdates?.length) {
    try {
      await persistProjectPermissionUpdates(
        deps,
        resolvedPermission.permissionUpdates,
        traceContext,
      );
    } catch (error) {
      return {
        allowed: false,
        result: createErrorResult(
          toolCall,
          createCoreError(
            CoreErrorType.StorageError,
            "Failed to persist project permission update",
            {
              cause: error instanceof Error ? error : undefined,
              context: {
                requestId,
                sessionId: deps.sessionId,
                toolCallId: toolCall.id,
                toolName: toolCall.name,
              },
              recoverable: true,
            },
          ),
        ),
      };
    }
  }

  if (resolvedPermission.sessionPermissionUpdates?.length) {
    // 会话免确认：只进内存里的会话 ruleset，
    // 与上面的项目级持久化互不可见。
    deps.permissionService.grantSessionPermission(resolvedPermission.sessionPermissionUpdates);
    deps.logger?.info("Session permission granted", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.session_grant.applied",
      module: "core.tool.executor",
      requestId,
      status: "completed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      updateCount: resolvedPermission.sessionPermissionUpdates.length,
    });
  }

  telemetry?.setPermissionDecision("granted");
  // hook 改写已在重判前校验，客户端改写仍需在应用确认窗调整前校验。
  if (resolvedPermission.decision === "modify" && !hookInputApproved) {
    executionInput = normalizeToolExecutionInput({
      entry,
      input: resolvedPermission.modifiedInput ?? executionInput,
      logger: deps.logger,
      source: "permission",
    });
    const invalid = validateInput(executionInput, entry);
    if (invalid) return { allowed: false, result: createErrorResult(toolCall, invalid) };
  }
  const adjusted = applyPermissionInputAdjustments({
    deps,
    entry,
    toolCall,
    executionInput,
    adjustments: resolvedPermission.inputAdjustments,
    traceContext,
  });
  if (!adjusted.ok) return { allowed: false, result: adjusted.result };
  return {
    allowed: true,
    executionInput: adjusted.executionInput,
    permissionWaitMs,
    ...(adjusted.applied === undefined ? {} : { inputAdjustments: adjusted.applied }),
  };
}
