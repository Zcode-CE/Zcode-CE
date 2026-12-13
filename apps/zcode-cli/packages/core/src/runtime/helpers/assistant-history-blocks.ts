import type { AssistantHistoryBlock, ToolCallInput } from "../../agent/message-history.js";
import { hasOrderedAssistantHistoryBlocks } from "../../agent/message-history.js";
import type { RuntimeModelTextResult } from "../types.js";

/**
 * 调用块与正文共用序号；服务端结果保留自己的序号，不额外拆分 assistant。
 *
 * 没有 textBlocks 时返回 undefined：非流式未编号、或旧适配层结果，调用方按旧条目提交，
 * 行为与改动前完全一致（旧数据硬护栏）。
 */
export function orderedAssistantHistoryBlocks(
  output: Pick<RuntimeModelTextResult, "reasoning" | "textBlocks">,
  toolCalls?: readonly ToolCallInput[],
): AssistantHistoryBlock[] | undefined {
  if (!output.textBlocks) return undefined;
  const blocks: AssistantHistoryBlock[] = [
    ...(output.reasoning ?? []).map((block): AssistantHistoryBlock => ({ kind: "content", block })),
    ...output.textBlocks.map((block): AssistantHistoryBlock => ({ kind: "content", block })),
    ...(toolCalls ?? []).map((call): AssistantHistoryBlock => ({ kind: "tool", call })),
  ];
  return hasOrderedAssistantHistoryBlocks(blocks) ? blocks : undefined;
}
