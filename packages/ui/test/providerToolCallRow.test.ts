import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { ProviderToolCallRow } from "../src/v4/ProviderToolCallRow.js";
import { buildAssistantWorkRenderItems } from "../src/v4/conversationAssistantWorkItems.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import { buildWorkflowDraftByToolCallId } from "../src/v4/workflowDraftJoin.js";
import { buildWorkflowSaveCandidatesByRunId } from "../src/v4/workflowRunCardJoin.js";

function tool(toolName: string, rowId: number, patch: Partial<ToolCallRow> = {}): ToolCallRow {
  return {
    kind: "toolCall",
    toolName,
    rowId,
    turnId: "turn",
    assistantResponseId: "assistant",
    createdAt: 1_000,
    createdAtSeq: rowId,
    toolCallId: `call-${rowId}`,
    providerExecuted: true,
    inputText: "{}",
    status: "success",
    ...patch,
  };
}

test("服务端同名工具不并入本地终端、文件和 CUA 分组，也不按内部模式切换隐藏", () => {
  const rows = [
    tool("Bash", 1, { status: "running" }),
    tool("Bash", 2, { input: { command: "echo ok" } }),
    tool("Read", 3),
    tool("Read", 4),
    tool("EnterPlanMode", 5),
    tool("mcp__computer-use__click", 6),
  ];
  const [unit] = buildConversationTurnRenderUnits(rows, {});
  assert.ok(unit);
  const items = buildAssistantWorkRenderItems(unit.assistantWorkRows, {});
  assert.deepEqual(
    items.map((item) => (item.kind === "row" ? item.row.rowId : item.kind)),
    [1, 2, 3, 4, 5, 6],
  );
});

test("服务端调用不能替代本地工作流草稿或成为已保存工作流候选", () => {
  const rows = [
    tool("CreateWorkflow", 1, { providerExecuted: undefined }),
    tool("CreateWorkflow", 2),
    tool("SaveWorkflow", 3, { input: { run_id: "run", name: "remote" } }),
  ];
  assert.equal(buildWorkflowDraftByToolCallId(rows).get("call-1")?.superseded, false);
  assert.equal(buildWorkflowSaveCandidatesByRunId(rows).has("run"), false);
});

test("只读工具摘要显示提供方、原始名称和终态，不提供同名本地操作", () => {
  for (const [locale, status, source, label] of [
    ["zh-CN", "error", "模型服务端", "执行失败"],
    ["en-US", "success", "Model provider", "Completed"],
  ] as const) {
    const row = tool("ExitPlanMode", 1, {
      status,
      inputText: '{"plan":"local action must not run"}',
      output: { text: "null" },
    });
    const html = renderToStaticMarkup(
      createElement(ZCodeIntlProvider, {
        initialLocale: locale,
        children: createElement(ProviderToolCallRow, { row }),
      }),
    );
    assert.ok(html.includes(source), html);
    assert.ok(html.includes(label), html);
    assert.match(html, /ExitPlanMode/);
    assert.doesNotMatch(html, /<a\b|local action must not run/);
  }
});
