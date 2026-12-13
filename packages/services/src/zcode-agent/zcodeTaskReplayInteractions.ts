/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离实时交互与回放快照的权限、问答投影。 */
import {
  generateTraceId,
  type InputId,
  type TraceId,
  type ZCodePermissionOption,
  type ZCodePermissionRequest,
  type ZCodePermissionRequestParams,
  type ZCodeSessionStateSnapshot,
  type ZCodeStreamEvent,
  type ZCodeUserInputRequestParams,
  type ZCodeUserInputResponse,
} from "@zcode/shared";
import {
  asRecord,
  parentToolUseIdFromToolPayload,
  stringValue,
} from "./zcodeTaskProjectionValues.js";

type PendingPermission = ZCodeSessionStateSnapshot["projection"]["pendingPermissions"][number];
type Elicitation = Extract<ZCodeStreamEvent, { type: "elicitation_request" }>;
type Question = {
  question: string;
  header: string;
  options: Array<{ value: string; label: string; description?: string }>;
  multiSelect?: boolean;
};

function isElicitation(toolName: string | undefined) {
  return toolName === "AskUserQuestion" || toolName === "ExitPlanMode";
}

export function permissionRequestToStreamEvent(
  taskId: string,
  request: ZCodePermissionRequestParams | PendingPermission,
  live?: { inputId: InputId | undefined },
): ZCodePermissionRequest {
  return {
    type: "permission_request",
    taskId,
    traceId: live?.inputId ?? generateTraceId(taskId),
    ...live,
    requestId: request.requestId,
    description: request.reason || request.toolName,
    kind: request.toolName,
    title: request.toolName,
    options: request.options,
    ...(request.origin ? { origin: request.origin } : {}),
    raw: request,
  };
}

function planText(input: unknown): string | undefined {
  const { plan } = asRecord(input);
  return typeof plan === "string" ? plan.trim() || undefined : undefined;
}

export function userInputRequestToElicitationStreamEvent(
  taskId: string,
  request: ZCodeUserInputRequestParams,
  inputId?: InputId,
): Elicitation {
  const questions = request.questions?.map((question) => ({
    question: question.question,
    header: question.header,
    options: question.options.map((option) => ({
      value: option.value,
      label: option.label,
      description: option.description,
    })),
    ...(question.multiSelect ? { multiSelect: true } : {}),
  }));
  const first = questions?.[0];
  const schema = asRecord(request.schema);
  // 计划审批的正文在 input 中；只合入 plan，不暴露其他工具参数。
  const plan = schema.interaction === "plan_approval" ? planText(request.input) : undefined;
  return {
    type: "elicitation_request",
    taskId,
    traceId: inputId ?? generateTraceId(taskId),
    inputId,
    requestId: request.requestId,
    message: first?.question ?? request.prompt ?? "Input required",
    header: first?.header,
    options: first?.options ?? [],
    ...(first?.multiSelect ? { multiSelect: true } : {}),
    ...(questions?.length ? { questions } : {}),
    ...(request.origin ? { origin: request.origin } : {}),
    schema: plan ? { ...schema, plan } : (request.schema ?? request.input),
  };
}

export function userInputResponseToElicitationStreamEvent(
  taskId: string,
  requestId: string,
  response: ZCodeUserInputResponse,
): Extract<ZCodeStreamEvent, { type: "elicitation_response" }> {
  return {
    type: "elicitation_response",
    taskId,
    traceId: generateTraceId(taskId),
    requestId,
    action: response.action,
    ...(response.content ? { content: response.content } : {}),
  };
}

export function projectPendingInteractions(taskId: string, pending: readonly PendingPermission[]) {
  const pendingPermissions: ZCodePermissionRequest[] = [];
  const pendingElicitations: Elicitation[] = [];
  for (const permission of pending) {
    if (!isElicitation(permission.toolName)) {
      pendingPermissions.push(permissionRequestToStreamEvent(taskId, permission));
      continue;
    }
    const approval = permission.toolName === "ExitPlanMode";
    const questions = approval ? planApprovalQuestions() : askUserQuestions(permission.input);
    const first = questions[0];
    if (!first) continue;
    const plan = approval ? planText(permission.input) : undefined;
    pendingElicitations.push({
      type: "elicitation_request",
      taskId,
      traceId: generateTraceId(taskId),
      requestId: permission.requestId,
      message: first.question,
      header: first.header,
      options: first.options,
      ...(first.multiSelect ? { multiSelect: true } : {}),
      questions,
      ...(permission.origin ? { origin: permission.origin } : {}),
      schema: approval
        ? { interaction: "plan_approval", toolName: permission.toolName, ...(plan ? { plan } : {}) }
        : permission.input,
    });
  }
  return { pendingPermissions, pendingElicitations };
}

function planApprovalQuestions(): Question[] {
  return [
    {
      header: "Plan",
      options: [
        {
          description: "Exit plan mode and start implementation.",
          label: "Approve",
          value: "approve",
        },
      ],
      question: "Review this implementation plan.",
    },
  ];
}

function askUserQuestions(input: unknown): Question[] {
  const { questions } = asRecord(input);
  if (!Array.isArray(questions)) return [];
  const result: Question[] = [];
  for (const item of questions) {
    const record = asRecord(item);
    const question = stringValue(record.question);
    if (!question || !Array.isArray(record.options)) continue;
    const options: Question["options"] = [];
    for (const raw of record.options) {
      const option = asRecord(raw);
      const label = stringValue(option.label);
      if (!label) continue;
      const description = stringValue(option.description);
      options.push({ value: label, label, ...(description ? { description } : {}) });
    }
    if (!options.length) continue;
    result.push({
      question,
      header: stringValue(record.header) ?? question,
      options,
      ...(record.multiSelect === true ? { multiSelect: true } : {}),
    });
  }
  return result;
}

export function projectPermissionEvent(
  type: "permission.requested" | "permission.resolved",
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  payload: Record<string, unknown>,
  toolNameById?: Map<string, string>,
): ZCodeStreamEvent[] {
  const toolCallId = stringValue(payload.toolCallId);
  const name = stringValue(payload.toolName);
  const requestId = stringValue(payload.requestId) ?? toolCallId ?? "unknown";
  if (type === "permission.requested") {
    if (toolCallId && name) toolNameById?.set(toolCallId, name);
    // 问答的 permission.requested 只标记等待；展示和应答走 userInput.request。
    if (isElicitation(name)) return [];
    return [
      {
        type: "permission_request",
        taskId,
        traceId,
        ...(inputId ? { inputId } : {}),
        requestId,
        description: stringValue(payload.reason) ?? name ?? "Permission required",
        kind: name ?? "tool",
        title: name,
        options: Array.isArray(payload.options) ? (payload.options as ZCodePermissionOption[]) : [],
        raw: payload,
      },
    ];
  }

  const toolName = name ?? (toolCallId ? toolNameById?.get(toolCallId) : undefined);
  const decision = stringValue(payload.decision);
  if (isElicitation(toolName)) {
    return [
      {
        type: "elicitation_response",
        taskId,
        traceId,
        ...(inputId ? { inputId } : {}),
        requestId,
        action: decision === "deny" ? "decline" : "accept",
      },
    ];
  }

  const permissionResponse = {
    type: "permission_response",
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    requestId,
    optionId: decision ?? "allow",
    response: {
      decision: decision === "deny" ? "deny" : "allow",
    },
  } as Extract<ZCodeStreamEvent, { type: "permission_response" }>;
  if (decision !== "deny" || !toolCallId) return [permissionResponse];

  // 运行时拒绝不一定附带 tool.updated(error)，必须同时结束已启动的工具卡。
  return [
    permissionResponse,
    {
      type: "tool_call_update",
      taskId,
      traceId,
      ...(inputId ? { inputId } : {}),
      toolId: toolCallId,
      parentToolUseId: parentToolUseIdFromToolPayload(payload),
      status: "failed",
      toolName,
      kind: toolName,
      title: toolName,
      error: stringValue(payload.reason) ?? "Permission denied",
      raw: payload,
    },
  ];
}
