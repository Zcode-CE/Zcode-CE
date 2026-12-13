import {
  SessionEventType,
  sortByCompleteIndex,
  type ModelStreamingPayload,
  type ModelToolResult,
  type ToolCallResultPayload,
  type ToolCallScheduledPayload,
} from "@zcode/contracts";
import {
  createPartId,
  type MessageId,
  type ModelToolCall,
  type SessionEvent,
  type ToolCallId,
  type TraceContext,
} from "../deps.js";
import { toRecordInput } from "../helpers/tool-result.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RuntimeModelTextResult } from "../types.js";

// 只有本次请求中已确认由服务端执行的调用才能接收结果。null 是有效输出，undefined 不是。
export function attachProviderResult(
  call: ModelToolCall | undefined,
  result: ModelToolResult,
  nextIndex?: () => number,
): void {
  if (
    !call?.providerExecuted ||
    call.providerResult ||
    result.providerExecuted === false ||
    result.output === undefined
  )
    return;
  const blockIndex = nextIndex ? nextIndex() : result.blockIndex;
  call.providerResult = {
    output: result.output,
    ...(result.isError ? { isError: true } : {}),
    ...(blockIndex === undefined ? {} : { blockIndex }),
  };
}

export function pairProviderToolResults(
  calls: ModelToolCall[] | undefined,
  results: ModelToolResult[] | undefined,
): ModelToolCall[] | undefined {
  if (!calls?.some((call) => call.providerExecuted)) return calls;
  const byId = new Map<string, ModelToolCall>();
  for (const call of calls) if (!byId.has(call.id)) byId.set(call.id, call);
  for (const result of results ?? []) attachProviderResult(byId.get(result.id), result);
  return byId.size === calls.length ? calls : [...byId.values()];
}

// 非流式的 ModelComplete 只有整段正文，先按实际块序投影，避免工具挤到正文之前。
async function emitGeneratedBlocks(
  runtime: AgentRuntimeInternal,
  events: SessionEvent[],
  assistantMessageId: MessageId,
  trace: TraceContext,
  result: RuntimeModelTextResult,
) {
  const emit = (
    kind: ModelStreamingPayload["kind"],
    delta = "",
    extra?: Partial<ModelStreamingPayload>,
  ) =>
    runtime.emitModelStreamingEvent(
      { assistantMessageId, delta, done: false, kind, ...extra },
      trace,
      events,
    );
  const blocks = [
    ...(result.reasoning ?? []),
    ...(result.textBlocks ??
      (result.text ? [{ type: "text" as const, text: result.text, blockIndex: undefined }] : [])),
    ...(result.toolCalls ?? []),
  ];
  for (const block of sortByCompleteIndex(blocks, (entry) => entry.blockIndex) ?? blocks) {
    if ("name" in block) {
      await emit("tool_call", "", {
        toolCallId: block.id as ToolCallId,
        toolName: block.name,
        input: block.input,
        providerExecuted: block.providerExecuted,
      });
    } else {
      const reasoning = block.type === "reasoning";
      await emit(reasoning ? "reasoning_start" : "text_start");
      await emit(reasoning ? "reasoning_delta" : "text_delta", block.text);
      await emit(reasoning ? "reasoning_end" : "text_end");
    }
  }
}

export async function commitProviderToolResults(
  runtime: AgentRuntimeInternal,
  events: SessionEvent[],
  assistantMessageId: MessageId,
  trace: TraceContext,
  result: RuntimeModelTextResult,
): Promise<void> {
  if (!runtime.shouldStreamModelText())
    await emitGeneratedBlocks(runtime, events, assistantMessageId, trace, result);
  // 走已成功的模型响应提交边界。被丢弃的流式尝试不留下可在冷恢复中重放的孤立工具。
  for (const call of result.toolCalls ?? []) {
    if (!call.providerExecuted) continue;
    const toolCallId = call.id as ToolCallId;
    const input = toRecordInput(call.input);
    const terminal = call.providerResult;
    const success = terminal !== undefined && !terminal.isError;
    const content = !terminal
      ? "The model provider did not return a tool result."
      : typeof terminal.output === "string"
        ? terminal.output
        : JSON.stringify(terminal.output);
    const now = Date.now();
    const time = { start: now, end: now };
    await runtime.persistPart(
      {
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: assistantMessageId,
        type: "tool",
        callID: call.id,
        tool: call.name,
        blockIndex: call.blockIndex,
        providerExecuted: true,
        ...(terminal
          ? {
              providerResult: {
                encoding:
                  typeof terminal.output === "string" ? ("text" as const) : ("json" as const),
                blockIndex: terminal.blockIndex,
              },
            }
          : {}),
        state: success
          ? { status: "completed", input, output: content, title: call.name, metadata: {}, time }
          : { status: "error", input, error: content, time },
      },
      trace,
    );
    const scheduled = runtime.createEvent(
      SessionEventType.ToolCallScheduled,
      {
        assistantMessageId,
        toolCallId,
        toolName: call.name,
        providerExecuted: true,
        input,
        schedule: { executionOrder: [], parallelGroups: [] },
      } satisfies ToolCallScheduledPayload,
      trace,
    );
    await runtime.appendEvent(scheduled, trace);
    events.push(scheduled);
    const completed = runtime.createEvent(
      SessionEventType.ToolCallResult,
      {
        toolCallId,
        duration: 0,
        result: {
          success,
          content,
          ...(!success ? { error: { type: "fault.runtime.toolFailed", message: content } } : {}),
        },
      } satisfies ToolCallResultPayload,
      trace,
    );
    await runtime.appendEvent(completed, trace);
    events.push(completed);
  }
}
