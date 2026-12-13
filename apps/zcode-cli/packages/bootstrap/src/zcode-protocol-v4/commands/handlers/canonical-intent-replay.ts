// Modified by ZCode: 自上游 aac47556 (Apache-2.0) 移植（X1：加速回合编辑丢失）。
// edit/retry 在截断之前根据 projection 的 canonical user intent 准备并预检本次重发，
// 截断之后只消费这份输入，不再从已改变的投影或模型目录重新解析。
// 从 fork-edit-retry.ts 抽出：editUserQuery 与 retryTurn 共用，forkAssistant 不经过这里
// （fork 只做 conversation-only copy，不 rewind、不重发）。
//
// CE 偏离（保持现状，不扩大移植面）：上游同族能力放在 commands/input-admission.ts；
// CE 的等价件已在 commands/handlers/session-flow.ts（resolveSubmittedExecutionState 等），
// 因此本模块从 session-flow 取解析器，不引入 input-admission.ts。功能面等价：
// 上游 resolveSessionFallbackModelSelection = resolveSubmittedExecutionState(record, {}).modelSelection。
import type {
  AttachmentRef,
  CommandEnvelope,
  CommandPayloadMap,
} from "@zcode/shared/zcode-protocol-v4";
import { isHighspeedProviderId } from "@zcode/shared";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { resolveSubmittedExecutionState } from "./session-flow.js";
import { inputIntentMetadataFromCanonical } from "../input-intent.js";
import {
  preflightPromptTurn,
  startPromptTurnAfterPreflight,
  V4PromptRejectedError,
} from "../prompt-turn.js";
import { createModelExecutionContext } from "../../../zcode-protocol/model-execution.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { applyGoalCommand } from "./goal-compact.js";
import type { ConversationEditTarget } from "../../product-projection.js";

const EDIT_QUEUE_FALLBACK_REASON = "edit.admissionRace";

export function stableAttachmentRefs(editTarget: ConversationEditTarget) {
  return editTarget.intent.attachments?.flatMap((attachment) =>
    attachment.ref ? [{ ...attachment, ref: attachment.ref }] : [],
  );
}

export async function prepareCanonicalReplay(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  envelope: CommandEnvelope,
  editTarget: ConversationEditTarget,
  text: string,
  attachmentRefs: readonly AttachmentRef[] | undefined,
): Promise<() => Promise<void>> {
  const edit =
    envelope.type === "editUserQuery"
      ? (envelope.payload as CommandPayloadMap["editUserQuery"])
      : undefined;
  const intent = inputIntentMetadataFromCanonical(
    envelope,
    {
      ...editTarget.intent,
      conversationQuotes: edit?.conversationQuotes ?? editTarget.intent.conversationQuotes,
      attachmentRefs,
    },
    text,
  );
  const attachments = await mapAttachmentRefsToTurnAttachments(record.app, attachmentRefs);
  // 编辑是新发送，只能使用本次为当前会话准备的有效卡和成对的执行材料。
  const highspeed =
    intent.kind === "sendText" &&
    edit?.highspeedMeta &&
    edit.highspeedMeta.taskId === record.app.sessionId &&
    edit.highspeedMeta.expiresAt > Date.now() &&
    edit.modelSelection &&
    edit.modelExecution &&
    isHighspeedProviderId(edit.modelSelection.providerId)
      ? { card: edit.highspeedMeta, selection: edit.modelSelection, execution: edit.modelExecution }
      : undefined;
  // 历史加速 Selection 不能脱离凭据沿用。旧输入缺选型时也要检查实际会话模型；
  // 宿主不能暂存凭据时预先固定入队用的非加速选型，避免截断后再读会话。
  const queueHighspeed = host.retainQueuedTurnExecution ? highspeed : undefined;
  if (
    !queueHighspeed &&
    (!intent.modelSelection || isHighspeedProviderId(intent.modelSelection.providerId))
  ) {
    intent.modelSelection = resolveSessionFallbackModelSelection(record);
  }

  const inputId = envelope.commandId;
  const prompt = {
    content: text,
    inputId,
    attachments,
    intent: highspeed
      ? { ...intent, highspeed: highspeed.card, modelSelection: highspeed.selection }
      : intent,
    modelExecution: highspeed ? createModelExecutionContext(highspeed.execution) : undefined,
  };
  await preflightPromptTurn(host, record, prompt);
  if (intent.kind === "sendGoalCommand") {
    return () =>
      applyGoalCommand(host, record, { inputId, objective: text, intent, modelPreflighted: true });
  }

  return async () => {
    try {
      await startPromptTurnAfterPreflight(host, record, prompt);
      return;
    } catch (error) {
      // Core 还在收口旧轮时，新输入不能 steer。只有明确未接纳的时序冲突可以
      // 改成独立排队；不能把超长、空输入等拒绝或结果不明的异常再投递一次。
      if (
        !edit ||
        !(error instanceof V4PromptRejectedError) ||
        (error.admissionReason !== "turn_not_steerable" && error.admissionReason !== "no_active_turn")
      ) {
        throw error;
      }
      host.logger?.warn?.("v4 editUserQuery admission recovered by queue", {
        reason: error.message,
        sessionId: record.app.sessionId,
        targetRowId: edit.target.rowId,
      });
    }

    if (queueHighspeed) {
      host.retainQueuedTurnExecution?.(record.app.sessionId, inputId, queueHighspeed.execution);
    }
    try {
      const queued = await startPromptTurnAfterPreflight(host, record, {
        content: text,
        inputId,
        attachments,
        requireQueue: true,
        intent: {
          ...(queueHighspeed ? prompt.intent : intent),
          requestedDelivery: "queue",
          admittedDelivery: "queue",
          fallbackReasonCode: EDIT_QUEUE_FALLBACK_REASON,
        },
      });
      if (queued.admission.kind !== "queued") {
        throw new Error("edited input was not admitted to the queue");
      }
    } catch (error) {
      if (queueHighspeed) host.deleteQueuedTurnExecution?.(record.app.sessionId, inputId);
      throw error;
    }
  };
}

/**
 * Modified by ZCode:X1。上游 input-admission 的同名 resolver；CE 复用 session-flow 既有解析
 * （见模块头偏离说明）。导出供 queue 提升路径共用：加速 Selection 失效时必须同时改写
 * Selection（只删卡标记会让本轮带着加速 provider 却没有任何凭据）。
 */
export function resolveSessionFallbackModelSelection(
  record: V4SessionRecordView,
): NonNullable<CommandPayloadMap["editUserQuery"]["modelSelection"]> {
  return resolveSubmittedExecutionState(record, {}).modelSelection;
}
