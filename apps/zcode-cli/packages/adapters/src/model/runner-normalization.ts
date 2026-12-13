// Modified by ZCode: 自上游 zai-org/ZCode v3.18.2 (fec97590, Apache-2.0) 并入本波数据完整性与
// 内容块顺序修复（会话行逐行降级 / blockIndex / 迁移 0023–0026 / schema_too_new 守卫）。
import type { LanguageModelUsage, TextStreamPart, ToolSet } from "ai";
import type {
  Logger,
  ModelReasoningContentBlock,
  ModelSource,
  ModelTextContentBlock,
  ModelStreamEvent,
  ModelTextResult,
  ModelToolResult,
  ModelUsage,
} from "@zcode/contracts";
import { normalizeModelToolInput } from "./tool-input-normalization.js";
import type { AiSdkGenerateTextResult } from "./runner-runtime.js";
import { asRecord, isRecord, numberProperty, stringProperty } from "./runner-record.js";
import { normalizeModelToolName } from "./tool-call-validation.js";

export function normalizeUsage(usage?: Partial<LanguageModelUsage>): ModelUsage {
  const rawUsage = isRecord(usage?.raw) ? usage.raw : undefined;
  const rawServerToolUse = isRecord(rawUsage?.server_tool_use)
    ? rawUsage.server_tool_use
    : undefined;
  const webSearchRequests = numberProperty(rawServerToolUse, "web_search_requests");
  const webFetchRequests = numberProperty(rawServerToolUse, "web_fetch_requests");

  return {
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens,
    cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
    cacheWriteTokens: usage?.inputTokenDetails?.cacheWriteTokens,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens,
    ...(webSearchRequests !== undefined || webFetchRequests !== undefined
      ? {
          serverToolUse: {
            webFetchRequests,
            webSearchRequests,
          },
        }
      : {}),
  };
}

export function normalizeReasoning(
  reasoning?: readonly {
    providerMetadata?: unknown;
    text?: string;
    type?: string;
  }[],
): ModelReasoningContentBlock[] | undefined {
  if (!reasoning || reasoning.length === 0) {
    return undefined;
  }

  return reasoning
    .filter((part) => part.type === "reasoning" && typeof part.text === "string")
    .map((part) => ({
      type: "reasoning",
      text: part.text!,
      providerOptions: isRecord(part.providerMetadata) ? part.providerMetadata : undefined,
    }));
}

/**
 * 非流式结果按 SDK content 的顺序给思考、正文、调用和终态编号。
 * 预览和 SDK 本地校验错误不是服务端结果；块对不上时整组不编号，调用方按旧数据处理。
 */
export function orderGeneratedContent(
  result: AiSdkGenerateTextResult,
  normalized: {
    text: string;
    reasoning?: ModelReasoningContentBlock[];
    toolCalls?: ModelTextResult["toolCalls"];
    toolResults?: ModelToolResult[];
  },
): ModelTextContentBlock[] | undefined {
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  const reasoning = normalized.reasoning ?? [];
  const textBlocks: ModelTextContentBlock[] = [];
  const order: { blockIndex?: number }[] = [];
  let reasoningIndex = 0;
  let callIndex = 0;
  let resultIndex = 0;
  for (const part of content) {
    if (part.type === "reasoning") {
      const block = reasoning[reasoningIndex++];
      if (!block || block.text !== part.text) return undefined;
      order.push(block);
    } else if (part.type === "text") {
      const block: ModelTextContentBlock = { type: "text", text: part.text };
      textBlocks.push(block);
      order.push(block);
    } else if (part.type === "tool-call") {
      const call = normalized.toolCalls?.[callIndex++];
      if (!call || call.id !== part.toolCallId) return undefined;
      order.push(call);
    } else if (isFinalToolResult(part)) {
      const output = normalized.toolResults?.[resultIndex++];
      if (!output || output.id !== part.toolCallId) return undefined;
      order.push(output);
    }
  }
  if (
    reasoningIndex !== reasoning.length ||
    callIndex !== (normalized.toolCalls?.length ?? 0) ||
    textBlocks.map((block) => block.text).join("") !== normalized.text
  )
    return undefined;
  order.forEach((block, index) => {
    block.blockIndex = index;
  });
  return textBlocks;
}

export function toModelStreamEvent(chunk: TextStreamPart<ToolSet>): ModelStreamEvent | undefined {
  switch (chunk.type) {
    case "start":
      return {
        type: "start",
      };

    case "text-start":
      return {
        type: "text_start",
        id: chunk.id,
      };

    case "text-delta":
      return {
        type: "text_delta",
        id: chunk.id,
        text: chunk.text,
      };

    case "text-end":
      return {
        type: "text_end",
        id: chunk.id,
      };

    case "reasoning-start":
      return {
        type: "reasoning_start",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-delta":
      return {
        type: "reasoning_delta",
        id: chunk.id,
        text:
          stringProperty(asRecord(chunk), "delta") ?? stringProperty(asRecord(chunk), "text") ?? "",
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "reasoning-end":
      return {
        type: "reasoning_end",
        id: chunk.id,
        providerMetadata: isRecord(chunk.providerMetadata) ? chunk.providerMetadata : undefined,
      };

    case "tool-input-start": {
      const inputStartToolName = normalizeModelToolName(chunk.toolName, {
        providerExecuted: chunk.providerExecuted,
        source: "streamText",
        streamChunkType: chunk.type,
        toolCallId: chunk.id,
      });
      return {
        type: "tool_input_start",
        id: chunk.id,
        providerExecuted: chunk.providerExecuted,
        toolName: inputStartToolName,
      };
    }

    case "tool-input-delta":
      return {
        type: "tool_input_delta",
        id: chunk.id,
        delta: chunk.delta,
      };

    case "tool-input-end":
      return {
        type: "tool_input_end",
        id: chunk.id,
      };

    case "tool-call": {
      return {
        type: "tool_call",
        toolCall: {
          id: chunk.toolCallId,
          // Final tool-call 的 name/input 由 assembler 统一校验和归一化。
          name: chunk.toolName,
          providerExecuted: chunk.providerExecuted,
          // 执行参数只取 AI SDK final tool-call，避免从展示用 delta 猜测输入，
          // 也避免 stream/model-io 多次解析并重复告警。
          input: chunk.input,
        },
      };
    }

    case "tool-result":
    case "tool-error":
      if (chunk.providerExecuted !== true || !isFinalToolResult(chunk)) return undefined;
      return { type: "tool_result", toolResult: normalizeToolResult(chunk) };

    case "finish":
      return {
        type: "finish",
        finishReason: chunk.finishReason,
        providerMetadata: buildFinishProviderMetadata(chunk),
        usage: normalizeUsage(chunk.totalUsage),
      };

    case "error":
      return {
        type: "error",
        error: chunk.error,
      };

    default:
      return undefined;
  }
}

export function normalizeToolCalls(
  result: AiSdkGenerateTextResult,
  logger?: Logger,
): ModelTextResult["toolCalls"] {
  const toolCalls = (result as unknown as { toolCalls?: unknown[] }).toolCalls;
  if (!Array.isArray(toolCalls)) return undefined;

  return toolCalls.map((toolCall, index) => {
    const value = toolCall as {
      toolCallId?: string;
      id?: string;
      toolName?: string;
      name?: string;
      input?: unknown;
      args?: unknown;
      providerExecuted?: boolean;
    };
    const id = value.toolCallId ?? value.id ?? crypto.randomUUID();
    const name = normalizeModelToolName(value.toolName ?? value.name, {
      providerExecuted: value.providerExecuted,
      source: "generateText",
      toolCallId: id,
      toolCallIndex: index,
    });

    return {
      id,
      name,
      providerExecuted: value.providerExecuted,
      // 上游会把 JSON "null" 转成原生 null；显式 null 不能被
      // nullish fallback 擦成旧版 args，否则 runtime 与 provider-visible input 漂移。
      input: normalizeModelToolInput(value.input !== undefined ? value.input : value.args, {
        logger,
        source: "generateText",
        toolName: name,
      }),
    };
  });
}

type ContentPart = AiSdkGenerateTextResult["content"][number];
type ToolOutput = Extract<ContentPart, { type: "tool-result" | "tool-error" }>;

function isFinalToolResult(part: ContentPart): part is ToolOutput {
  // SDK 把参数校验失败也包装成 tool-error，只有 providerExecuted 才是服务端终态。
  return (
    (part.type === "tool-result" && !part.preliminary) ||
    (part.type === "tool-error" && part.providerExecuted === true)
  );
}

function normalizeToolResult(
  value: ToolOutput & { id?: string; name?: string; result?: unknown; isError?: boolean },
): ModelToolResult {
  return {
    id: value.toolCallId ?? value.id ?? crypto.randomUUID(),
    name: value.toolName ?? value.name ?? "unknown",
    input: value.input,
    // error 是供应商的结构化载荷，不能字符串化；显式 null 也不能回退到旧 result。
    output:
      value.type === "tool-error"
        ? value.error
        : value.output !== undefined
          ? value.output
          : value.result,
    ...(value.type === "tool-error" || value.isError ? { isError: true } : {}),
    providerExecuted: value.providerExecuted,
    providerMetadata: isRecord(value.providerMetadata) ? value.providerMetadata : undefined,
  };
}

export function normalizeToolResults(
  result: AiSdkGenerateTextResult,
  normalizedToolCalls?: ModelTextResult["toolCalls"],
): ModelToolResult[] | undefined {
  // SDK 6 的 toolResults getter 只含成功项；从 content 取终态才能保留失败和交错顺序。
  let outputs: ModelToolResult[] | undefined;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (isFinalToolResult(part)) (outputs ??= []).push(normalizeToolResult(part));
    }
  }
  if (!outputs) {
    // 老版本只提供聚合结果，可能没有 type 字段。
    const legacy = result.toolResults;
    if (!Array.isArray(legacy)) return undefined;
    for (const part of legacy) {
      if (!part.type || isFinalToolResult(part)) (outputs ??= []).push(normalizeToolResult(part));
    }
  }
  if (outputs && normalizedToolCalls?.length) {
    // 与流式 assembler 一致，使用同 id final call 的归一化参数，不重复解析。
    const inputs = new Map(normalizedToolCalls.map((call) => [call.id, call.input]));
    for (const output of outputs) {
      if (inputs.has(output.id)) output.input = inputs.get(output.id);
    }
  }
  return outputs;
}

export function normalizeSources(result: AiSdkGenerateTextResult): ModelSource[] | undefined {
  const sources = (result as unknown as { sources?: unknown[] }).sources;
  if (!Array.isArray(sources)) return undefined;

  const normalized = sources
    .map((source): ModelSource | undefined => {
      if (!isRecord(source)) return undefined;
      const sourceType = stringProperty(source, "sourceType");
      if (sourceType !== "url" && sourceType !== "document") return undefined;

      return {
        type: "source",
        sourceType,
        id: stringProperty(source, "id"),
        url: stringProperty(source, "url"),
        title: stringProperty(source, "title"),
        mediaType: stringProperty(source, "mediaType"),
        filename: stringProperty(source, "filename"),
        providerMetadata: isRecord(source.providerMetadata)
          ? (source.providerMetadata as Record<string, unknown>)
          : undefined,
      };
    })
    .filter((source): source is ModelSource => source !== undefined);

  return normalized.length > 0 ? normalized : undefined;
}

function buildFinishProviderMetadata(
  chunk: TextStreamPart<ToolSet>,
): Record<string, unknown> | undefined {
  if (chunk.type !== "finish") return undefined;

  const record = asRecord(chunk);
  const providerMetadata = isRecord(record.providerMetadata) ? { ...record.providerMetadata } : {};
  const response = isRecord(record.response) ? record.response : undefined;
  const responseBody = response && isRecord(response.body) ? response.body : undefined;

  const merged = {
    ...providerMetadata,
    ...(response ? { response } : {}),
    ...(responseBody ?? {}),
    ...(record.rawFinishReason === undefined ? {} : { rawFinishReason: record.rawFinishReason }),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}
