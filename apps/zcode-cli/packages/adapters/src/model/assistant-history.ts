// Modified by ZCode: 从 transform.ts 拆出 assistant 请求投影，按原始块序重放服务端工具与结果。
import type { AssistantContent, JSONValue } from "ai";
import {
  isBlockIndex,
  modelMessageContentToText,
  ModelErrorCode,
  WEBSEARCH_PROVIDER_NATIVE_SPEC,
  type ModelInputMessage,
  type ModelMessageContentBlock,
  type ModelProviderId,
  type ModelProviderToolResult,
} from "@zcode/contracts";
import { providerOptionsForReasoningBlock } from "./anthropic-reasoning-metadata.js";
import { AiSdkModelAdapterError } from "./errors.js";
import { asRecord } from "./runner-record.js";

export interface AssistantHistoryOptions {
  apiFormat?: string;
  providerId?: ModelProviderId;
  providerOptions?: Record<string, unknown>;
  providerKind?: "openai" | "anthropic" | "openai-compatible" | "gateway" | "custom";
}

type AssistantPart = Extract<AssistantContent, unknown[]>[number];

export function toAiSdkAssistantContent(
  message: ModelInputMessage,
  options: AssistantHistoryOptions,
): AssistantContent {
  const { content, toolCalls } = message;
  if (typeof content === "string" && !toolCalls?.length) return content;

  // 先筛选可投递的整对调用/结果，再判断序号是否齐全。缺结果的旧记录不能打乱其余块。
  // 只排序本次请求的投影，序号相同时维持内容在前、调用在后的旧顺序。
  const items: { part: AssistantPart; blockIndex?: number }[] = [];
  if (typeof content === "string") {
    if (content) items.push({ part: { type: "text", text: content } });
  } else {
    for (const block of content) {
      const part = assistantPart(block, options);
      if (part)
        items.push({ part, blockIndex: "blockIndex" in block ? block.blockIndex : undefined });
    }
  }
  for (const call of toolCalls ?? []) {
    const { id: toolCallId, input, blockIndex, providerResult } = call;
    if (!call.providerExecuted) {
      const toolName = projectToolNameForProvider(call.name, options);
      items.push({ part: { type: "tool-call", toolCallId, toolName, input }, blockIndex });
      continue;
    }
    if (providerResult?.output === undefined) continue;
    const toolName = replayableProviderTool(call.name, providerResult, message.providerId, options);
    if (!toolName) continue;

    // SDK 用 assistant 内的 tool-result 表示服务端结果；拆成 role:tool 会伪造一次本地执行。
    items.push(
      {
        part: { type: "tool-call", toolCallId, toolName, input, providerExecuted: true },
        blockIndex,
      },
      {
        part: {
          type: "tool-result",
          toolCallId,
          toolName,
          output: {
            type: providerResult.isError ? "error-json" : "json",
            value: providerResult.output as JSONValue,
          },
        },
        blockIndex: providerResult.blockIndex,
      },
    );
  }
  if (items.length > 1 && items.every((item) => isBlockIndex(item.blockIndex))) {
    items.sort((a, b) => a.blockIndex! - b.blockIndex!);
  }
  return items.map(({ part }) => part);
}

// Responses SDK 仅对这些单项工具以调用 ID 引用原项目。shell、tool_search 等的调用和
// 结果是不同项目，不能拿一个 ID 代替两个，也不能跨供应商引用旧 ID。
const RESPONSES_SINGLE_ITEM_TOOLS: Record<string, true> = {
  web_search: true,
  web_search_preview: true,
  file_search: true,
  image_generation: true,
  code_interpreter: true,
  computer_use: true,
};

function replayableProviderTool(
  name: string,
  { output, isError }: ModelProviderToolResult,
  source: ModelProviderId | undefined,
  options: AssistantHistoryOptions,
): string | undefined {
  if (source && source !== options.providerId) return undefined;
  const format = resolveApiFormat(options);
  const { logicalName, providerToolName } = WEBSEARCH_PROVIDER_NATIVE_SPEC;
  // 下一轮（尤其压缩）可能没有工具声明，SDK 此时不能从 WebSearch 反查 web_search。
  const toolName = name === logicalName ? providerToolName : name;
  if (options.providerKind === "openai" && format === "openai-responses") {
    const openai = asRecord(options.providerOptions?.openai);
    if (!source || openai.store === false || openai.conversation != null) return undefined;
    if (RESPONSES_SINGLE_ITEM_TOOLS[toolName] !== true) return undefined;
    if (toolName === providerToolName && Array.isArray(output)) return undefined;
    return toolName;
  }
  if (options.providerKind !== "anthropic" || (format && format !== "anthropic-messages")) {
    return undefined;
  }

  // Anthropic SDK 对不支持的结果类型会单独丢弃或拒绝序列化，不能留下悬空 server_tool_use。
  switch (toolName) {
    case "web_search":
      return isError || Array.isArray(output) ? toolName : undefined;
    case "web_fetch":
    case "code_execution":
      return isError || typeof asRecord(output).type === "string" ? toolName : undefined;
    case "advisor":
      return typeof asRecord(output).type === "string" ? toolName : undefined;
    case "tool_search_tool_regex":
    case "tool_search_tool_bm25":
      return !isError && Array.isArray(output) ? toolName : undefined;
    default:
      return undefined;
  }
}

function assistantPart(
  block: ModelMessageContentBlock,
  options: AssistantHistoryOptions,
): AssistantPart | undefined {
  switch (block.type) {
    case "tool_reference":
      throw new AiSdkModelAdapterError(
        ModelErrorCode.InvalidModelRequest,
        "Tool references must appear inside tool results",
      );
    case "text":
      return block.text ? { type: "text", text: block.text } : undefined;
    case "reasoning": {
      // 空壳不能被补全为 thinking；Responses 无状态回放也不能依赖旧的推理项目引用。
      if (!block.text && !Object.keys(block.providerOptions ?? {}).length) return undefined;
      const itemId = asRecord(block.providerOptions?.openai).itemId;
      if (typeof itemId === "string" && itemId && stripStoredReasoning(options)) return undefined;
      return {
        type: "reasoning",
        text: block.text,
        ...providerOptionsForReasoningBlock(block, options),
      } as AssistantPart;
    }
    case "image":
    case "video":
    case "file":
    case "resource_link": {
      const text = modelMessageContentToText([block]);
      return text ? { type: "text", text } : undefined;
    }
  }
}

function stripStoredReasoning(options: AssistantHistoryOptions): boolean {
  if (options.providerKind !== "openai" || resolveApiFormat(options) !== "openai-responses") {
    return false;
  }
  const openai = asRecord(options.providerOptions?.openai);
  return (
    typeof openai.previousResponseId !== "string" &&
    typeof openai.conversation !== "string" &&
    openai.store !== false
  );
}

function resolveApiFormat(options: AssistantHistoryOptions): string | undefined {
  const format = options.apiFormat ?? options.providerOptions?.apiFormat;
  return typeof format === "string" ? format : undefined;
}

export function projectToolNameForProvider(
  toolName: unknown,
  options: AssistantHistoryOptions,
): string {
  if (typeof toolName !== "string") {
    throw new AiSdkModelAdapterError(
      ModelErrorCode.InvalidModelRequest,
      "Tool model messages require toolCallId and toolName",
    );
  }
  if (toolName.trim().length > 0) return toolName;
  // 兼容网关不可靠接受空 function name；Anthropic 仍需保留历史原名。
  const format = resolveApiFormat(options);
  const anthropic =
    format === undefined ? options.providerKind === "anthropic" : format === "anthropic-messages";
  return anthropic ? toolName : "empty_tool_name";
}
