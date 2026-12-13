// Modified by ZCode: 从 zcodeAgentService 提取会话请求投影和旧 Agent 的 strict schema 兼容规则。
import {
  resolveWorkspaceKey,
  zcodeProtocolMethods,
  type ZCodeSessionCreateParams,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import type {
  ZCodeAgentCreateSessionParams,
  ZCodeAgentResumeSessionParams,
  ZCodeAgentSendPromptParams,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";

export function buildWorkspaceRef(params: ZCodeAgentWorkspaceTarget): ZCodeWorkspaceRef {
  return {
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity,
    remoteSessionId: params.remoteSessionId,
    workspaceKey: resolveWorkspaceKey(params),
  };
}

// 冷恢复可能重建 runtime，必须和 create 一样下发 MCP、CUA 工具隔离和工具面开关。
// 旧 CLI 不认识开关时省略重试，缺省即不注册对应工具。
const SESSION_START_COMPAT_FIELDS = [
  "thoughtLevel",
  "mcpServers",
  "toolAllowlist",
  "toolDenylist",
  "offPeakToolEnabled",
  "dynamicWorkflowEnabled",
] as const;
const SESSION_COMPAT_FIELDS = {
  [zcodeProtocolMethods.sessionCreate]: [
    ...SESSION_START_COMPAT_FIELDS,
    "persistence",
    "additionalDirectories",
  ],
  [zcodeProtocolMethods.sessionResume]: SESSION_START_COMPAT_FIELDS,
  [zcodeProtocolMethods.sessionSend]: [
    "browserAmbientContext",
    "offPeakTaskId",
    "offPeakRunType",
    "toolDenylist",
  ],
} as const;

type SessionMethod = keyof typeof SESSION_COMPAT_FIELDS;
type SessionCompatField<M extends SessionMethod> = (typeof SESSION_COMPAT_FIELDS)[M][number];
type SessionCreateCompatField = SessionCompatField<typeof zcodeProtocolMethods.sessionCreate>;

function parseInvalidParamsIssues(error: unknown): unknown[] {
  // 新版会在顶层 message 附加 Zod 摘要；两版都只信 data.message 中的结构化 issues。
  if (
    !error ||
    typeof error !== "object" ||
    !("code" in error) ||
    error.code !== -32602 ||
    !("message" in error) ||
    typeof error.message !== "string" ||
    (error.message !== "Invalid params" && !error.message.startsWith("Invalid params — ")) ||
    !("data" in error)
  ) {
    return [];
  }
  const { data } = error;
  if (
    !data ||
    typeof data !== "object" ||
    !("message" in data) ||
    typeof data.message !== "string"
  ) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(data.message);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// MCP 状态请求也读同一套 InvalidParams，但对 status-only 有独立的失败语义。
export function getUnrecognizedTopLevelKeys(error: unknown): string[] {
  const issues = parseInvalidParamsIssues(error);
  if (issues.length === 0) return [];
  const keys = new Set<string>();
  for (const issue of issues) {
    if (
      !issue ||
      typeof issue !== "object" ||
      !("code" in issue) ||
      issue.code !== "unrecognized_keys" ||
      ("path" in issue && Array.isArray(issue.path) && issue.path.length > 0) ||
      !("keys" in issue) ||
      !Array.isArray(issue.keys)
    ) {
      continue;
    }
    for (const key of issue.keys) {
      if (typeof key === "string") keys.add(key);
    }
  }
  return [...keys];
}

export function getSessionCompatFields<M extends SessionMethod>(
  method: M,
  error: unknown,
): SessionCompatField<M>[] {
  const keys = getUnrecognizedTopLevelKeys(error);
  const allowed: readonly string[] = SESSION_COMPAT_FIELDS[method];
  // 不能只取交集：只要夹带一个不可降级字段，就让调用方原样抛错。
  return keys.every((key): key is SessionCompatField<M> => allowed.includes(key)) ? keys : [];
}

// 只从本次新建的 wire 对象摘除字段，不改调用方输入或首次请求。
function omitCompatFields<T extends object>(wire: T, fields?: readonly (keyof T)[]): T {
  if (fields) {
    for (const field of fields) delete wire[field];
  }
  return wire;
}

type SessionStartRequest = (
  | { method: typeof zcodeProtocolMethods.sessionCreate; params: ZCodeAgentCreateSessionParams }
  | { method: typeof zcodeProtocolMethods.sessionResume; params: ZCodeAgentResumeSessionParams }
) & {
  offPeakToolEnabled: boolean;
  dynamicWorkflowEnabled: boolean;
};

export function buildSessionStartParams(
  request: SessionStartRequest,
  omittedFields?: readonly SessionCreateCompatField[],
) {
  const { params } = request;
  const create = request.method === zcodeProtocolMethods.sessionCreate ? request.params : undefined;
  const wire: ZCodeSessionCreateParams = {
    sessionId: params.sessionId,
    workspace: buildWorkspaceRef(params),
  };
  if (create) {
    wire.parentSessionId = create.parentSessionId;
    wire.mode = create.mode;
    wire.model = create.model;
    if (create.persistence !== undefined) wire.persistence = create.persistence;
  }
  if (params.thoughtLevel !== undefined) wire.thoughtLevel = params.thoughtLevel;
  if (create?.titleGenerationEnabled !== undefined) {
    wire.titleGenerationEnabled = create.titleGenerationEnabled;
  }
  if (params.mcpServers !== undefined) wire.mcpServers = params.mcpServers;
  if (create?.additionalDirectories !== undefined) {
    wire.additionalDirectories = create.additionalDirectories;
  }
  if (params.toolAllowlist !== undefined) wire.toolAllowlist = params.toolAllowlist;
  if (params.toolDenylist !== undefined) wire.toolDenylist = params.toolDenylist;
  // 导入历史不可降级，否则会创建能切换模型但没有历史的空会话。
  if (create?.importedHistory !== undefined) wire.importedHistory = create.importedHistory;
  if (request.offPeakToolEnabled === true) wire.offPeakToolEnabled = true;
  if (request.dynamicWorkflowEnabled === true) wire.dynamicWorkflowEnabled = true;
  return omitCompatFields(wire, omittedFields);
}

export function buildSessionSendParams(
  params: ZCodeAgentSendPromptParams,
  omittedFields?: readonly SessionCompatField<typeof zcodeProtocolMethods.sessionSend>[],
) {
  const wire = {
    sessionId: params.sessionId,
    // 执行身份/约束和自动化归属不可降级，不能把自动化输入重试成普通聊天。
    ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}),
    ...(params.modelExecution ? { modelExecution: params.modelExecution } : {}),
    inputId: params.inputId,
    queryId: params.queryId,
    content: params.content,
    attachments: params.attachments,
    ...(params.browserAmbientContext !== undefined
      ? { browserAmbientContext: params.browserAmbientContext }
      : {}),
    expectedRevision: params.expectedRevision,
    expectedProviderRevision: params.expectedProviderRevision,
    ...(params.automationId !== undefined ? { automationId: params.automationId } : {}),
    ...(params.offPeakTaskId !== undefined ? { offPeakTaskId: params.offPeakTaskId } : {}),
    ...(params.offPeakRunType !== undefined ? { offPeakRunType: params.offPeakRunType } : {}),
    ...(params.toolDenylist !== undefined ? { toolDenylist: params.toolDenylist } : {}),
  };
  return omitCompatFields(wire, omittedFields);
}
