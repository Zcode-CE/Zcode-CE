import { WrenchIcon } from "lucide-react";
import { memo, useCallback } from "react";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import { resolveToolStatusLabel } from "@/v4/toolCallRowAdapter.js";

const PROVIDER_TOOL_ICON = <WrenchIcon className="size-4" aria-hidden />;

/** 只读文本，不将提供方的参数、路径或输出解释成本地动作。分享视图只用公开结果。 */
export const ProviderToolCallRow = memo(function ProviderToolCallRow({
  row,
  shared = false,
}: {
  row: ToolCallRow;
  shared?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const source = intl.formatMessage({ id: "chat.toolCall.kind.provider" });
  const status = resolveToolStatusLabel(row.status, intl.formatMessage);
  const input = shared ? undefined : row.inputText;
  const output = row.output?.text;
  const error = !shared && row.status === "error" ? row.error?.message : undefined;
  const renderContent = useCallback(
    () => (
      <dl className="flex max-h-60 flex-col gap-1 overflow-auto rounded-xl bg-surface px-4 py-3 text-ui-sm text-foreground-subtle">
        {input && (
          <>
            <dt>{intl.formatMessage({ id: "chat.toolCall.mcp.parameters" })}</dt>
            <dd className="font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{input}</dd>
          </>
        )}
        {error && (
          <>
            <dt>{status}</dt>
            <dd className="text-destructive whitespace-pre-wrap [overflow-wrap:anywhere]">
              {error}
            </dd>
          </>
        )}
        {output && output !== error && (
          <>
            <dt>{intl.formatMessage({ id: "chat.toolCall.result" })}</dt>
            <dd className="font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{output}</dd>
          </>
        )}
      </dl>
    ),
    [error, input, intl, output, status],
  );
  return (
    <div
      role="group"
      aria-label={`${source} · ${row.toolName} · ${status}`}
      data-conversation-selectable="true"
      data-conversation-share-row-kind={shared ? "toolCall" : undefined}
      data-tool-call-id={row.toolCallId}
      data-provider-executed="true"
    >
      <ToolLayout
        toolId={row.toolCallId}
        persistOpenKey={`provider:${row.assistantResponseId ?? row.turnId}:${row.toolCallId}`}
        icon={PROVIDER_TOOL_ICON}
        kindLabel={source}
        primaryText={row.toolName}
        title={row.toolName}
        isRunning={row.status === "inputStreaming" || row.status === "running"}
        statusLabel={status}
        showStatusLabel
        showFailureStatus={row.status === "error"}
        canToggle={Boolean(input || output || error)}
        disableSummaryContentAnimation
        renderContent={renderContent}
      />
    </div>
  );
});
