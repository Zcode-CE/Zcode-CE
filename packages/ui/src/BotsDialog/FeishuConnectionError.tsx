// Modified by ZCode: 组件加载失败与连接失败需要不同的恢复操作。
import { CircleAlert } from "lucide-react";
import type { BotRuntimeInfo } from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function FeishuConnectionError({
  runtime,
  bound,
}: {
  runtime: BotRuntimeInfo;
  bound: boolean;
}) {
  const { intl } = useZCodeIntl();
  const lark = runtime.provider === "lark";
  const loadFailed = runtime.messageId === "bots.runtime.feishuSdkLoadFailed";
  const errorCode = loadFailed ? undefined : runtime.message?.match(/\b\d{7,}\b/)?.[0];

  return (
    <div role="alert" className="flex items-start gap-2">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1 text-ui-base">
        <div className="font-medium text-foreground">
          {intl.formatMessage({
            id: bound
              ? lark
                ? "bots.runtime.larkConnectionInterrupted"
                : "bots.runtime.feishuConnectionInterrupted"
              : lark
                ? "bots.runtime.cannotConnectLark"
                : "bots.runtime.cannotConnectFeishu",
          })}
        </div>
        <div className="mt-1 leading-5 text-foreground-subtle">
          {intl.formatMessage({
            id: loadFailed
              ? "bots.runtime.feishuSdkLoadFailed"
              : !bound
                ? "bots.runtime.connectionBlocksBinding"
                : lark
                  ? "bots.runtime.larkConnectionRecoverySuggestion"
                  : "bots.runtime.feishuConnectionRecoverySuggestion",
          })}
        </div>
        {loadFailed ? null : (
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 leading-5">
            {errorCode ? (
              <>
                <dt className="text-foreground-subtle">
                  {intl.formatMessage({ id: "bots.runtime.errorCode" })}
                </dt>
                <dd className="min-w-0 break-all font-mono text-foreground">{errorCode}</dd>
              </>
            ) : null}
            <dt className="text-foreground-subtle">
              {intl.formatMessage({ id: "bots.runtime.errorDetail" })}
            </dt>
            <dd className="min-w-0 break-words text-foreground">
              {runtime.message ?? intl.formatMessage({ id: "bots.runtime.unknownError" })}
            </dd>
          </dl>
        )}
      </div>
    </div>
  );
}
