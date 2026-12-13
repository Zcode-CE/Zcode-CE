// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 拆出问答菜单和进度投影（Apache-2.0）。
import { createHash } from "node:crypto";
import type {
  BotOutboundElicitationRequest,
  BotPendingElicitation,
  Locale,
  SelectionPrompt,
  ZCodeElicitationRequest,
} from "@zcode/shared";
import { BOT_ELICITATION_SUBMIT_OPTION_ID } from "./commandParser.js";
import { formatBotMessage as msg } from "./messages.js";

export const BOT_ELICITATION_CUSTOM_OPTION_ID = "__custom__";

export function projectElicitationQuestions(
  event: ZCodeElicitationRequest,
  locale?: Locale,
): Pick<BotPendingElicitation, "questions" | "renderContext"> {
  const { schema } = event;
  if (
    schema &&
    typeof schema === "object" &&
    "interaction" in schema &&
    schema.interaction === "plan_approval"
  ) {
    // 审批标题由 Bot 本地化；计划随待答状态保留，渠道重建卡片时仍可展示。
    const plan = "plan" in schema && typeof schema.plan === "string" && schema.plan.trim();
    return {
      questions: [
        {
          question: msg(locale, "planApprovalTitle"),
          header: msg(locale, "planApprovalHeader"),
          options: [
            {
              value: "approve",
              label: msg(locale, "planApprovalApprove"),
              description: msg(locale, "planApprovalApproveDescription"),
            },
          ],
        },
      ],
      ...(plan ? { renderContext: { kind: "plan_approval", plan } } : {}),
    };
  }
  const questions = event.questions?.length
    ? event.questions
    : [
        {
          question: event.message,
          header: event.header,
          options: event.options,
          multiSelect: event.multiSelect,
        },
      ];
  return {
    questions: questions.map((question) => ({
      question: question.question,
      header: question.header || question.question,
      options: question.options.map((option) => ({
        value: option.value,
        label: option.label || option.value,
        description: option.description,
      })),
      ...(question.multiSelect ? { multiSelect: true } : {}),
    })),
  };
}

export function getPendingElicitationSelectionToken(pending: BotPendingElicitation): string {
  return createHash("sha256")
    .update(
      [pending.taskId, pending.runId, pending.requestId, pending.currentQuestionIndex].join("::"),
    )
    .digest("hex")
    .slice(0, 12);
}

export function elicitationSkipOptionId(token: string): string {
  return `__skip__:${token}`;
}

function planSchema(pending: BotPendingElicitation) {
  return pending.renderContext?.kind === "plan_approval"
    ? { schema: { interaction: "plan_approval", plan: pending.renderContext.plan } }
    : {};
}

export function createBotElicitationRequestSnapshot(
  pending: BotPendingElicitation,
): ZCodeElicitationRequest {
  const currentQuestion = pending.questions[pending.currentQuestionIndex] ?? pending.questions[0];
  const answerDrafts = Object.fromEntries(
    Object.entries(pending.answers).map(([index, values]) => [`answer_${index}`, values]),
  );
  return {
    type: "elicitation_request",
    taskId: pending.taskId,
    traceId: pending.runId,
    requestId: pending.requestId,
    ...(pending.origin ? { origin: pending.origin } : {}),
    message: currentQuestion?.question ?? "",
    header: currentQuestion?.header,
    options: currentQuestion?.options ?? [],
    ...(currentQuestion?.multiSelect ? { multiSelect: true } : {}),
    questions: pending.questions,
    currentQuestionIndex: pending.currentQuestionIndex,
    answerDrafts,
    ...planSchema(pending),
  };
}

export function outboundElicitation(
  pending: BotPendingElicitation,
  status: NonNullable<BotOutboundElicitationRequest["status"]>,
): BotOutboundElicitationRequest {
  return {
    requestId: pending.requestId,
    taskId: pending.taskId,
    runId: pending.runId,
    currentQuestionIndex:
      status === "pending"
        ? pending.currentQuestionIndex
        : Math.max(0, pending.questions.length - 1),
    questions: pending.questions,
    answers: pending.answers,
    status,
    ...(status === "pending" && pending.expandedCustomAnswerQuestionIndexes?.length
      ? { expandedCustomAnswerQuestionIndexes: pending.expandedCustomAnswerQuestionIndexes }
      : {}),
    ...planSchema(pending),
  };
}

function formatBotElicitationTitle(pending: BotPendingElicitation, locale?: Locale): string {
  const { currentQuestionIndex, questions, renderContext } = pending;
  const question = questions[currentQuestionIndex];
  if (!question) return pending.requestId;
  const custom = pending.expandedCustomAnswerQuestionIndexes?.includes(currentQuestionIndex)
    ? msg(locale, "elicitationCustomPlaceholder")
    : null;
  // 飞书卡片消费 schema.plan，Telegram 和微信需要完整计划出现在消息正文中。
  if (renderContext?.kind === "plan_approval") {
    return [renderContext.plan, "------", msg(locale, "planApprovalTitle"), custom]
      .filter(Boolean)
      .join("\n\n");
  }
  return [
    questions.length > 1 ? `${currentQuestionIndex + 1}/${questions.length}` : null,
    question.header && question.header !== question.question ? question.header : null,
    question.question,
    question.multiSelect ? msg(locale, "elicitationMultiSelectHint") : null,
    custom,
    msg(locale, "elicitationTextHint"),
  ]
    .filter(Boolean)
    .join("\n");
}

export function createBotElicitationSelection(
  pending: BotPendingElicitation,
  locale?: Locale,
): SelectionPrompt {
  const question = pending.questions[pending.currentQuestionIndex];
  const token = getPendingElicitationSelectionToken(pending);
  const selected = question?.multiSelect
    ? new Set(pending.answers[pending.currentQuestionIndex])
    : null;
  const planApproval = pending.renderContext?.kind === "plan_approval";
  const options: SelectionPrompt["options"] =
    question?.options.map((option) => ({
      id: option.value,
      label: selected
        ? `${selected.has(option.value) ? "[x]" : "[ ]"} ${option.label}`
        : option.label,
      description: planApproval ? undefined : option.description,
    })) ?? [];
  if (planApproval) {
    // 非卡片渠道也要能提交修改意见。
    options.push({
      id: BOT_ELICITATION_CUSTOM_OPTION_ID,
      label: msg(locale, "elicitationCustomOption"),
    });
  }
  if (question?.multiSelect) {
    options.push({
      id: BOT_ELICITATION_SUBMIT_OPTION_ID,
      label: msg(locale, "elicitationSubmitOption"),
    });
  } else if (question) {
    options.push({
      id: elicitationSkipOptionId(token),
      label: msg(locale, "elicitationSkipOption"),
    });
  }
  return {
    id: `elicitation-${pending.requestId}-${pending.currentQuestionIndex}`,
    token,
    title: formatBotElicitationTitle(pending, locale),
    action: "elicitation.respond",
    options,
  };
}
