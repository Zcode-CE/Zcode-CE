import { AlertTriangle, InfoIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";

// 团队拒绝可能含「授权记录」，须先于通用凭据错误识别，保留服务端给出的具体原因。
const TEAM_PLAN_REJECTION = /企业主账号|团队套餐|无法创建API\s*Key|授权记录/i;
const CREDENTIAL_ERRORS = [
  // 账号连接失效时服务端直接返回缺凭据原因，不一定有 HTTP 状态码。
  /^(?:zai|bigmodel)_coding_plan_api_key_required$/,
  /^Account request credential is unavailable: \S+$/,
  /token\s+(expired|incorrect)/i,
  /(?:expired|incorrect).*token/i,
  /invalid.*(?:api\s*)?key/i,
  /(?:api\s*)?key.*invalid/i,
  /unauthorized|forbidden|\b40[13]\b/i,
  /认证|鉴权|授权|密钥|无效|过期/,
];

export function UsageStatsErrorNotice({ error }: { error: string }) {
  const { intl } = useZCodeIntl();
  const reason = error.trim();
  const teamRejection = TEAM_PLAN_REJECTION.test(reason);
  const credential = !teamRejection && CREDENTIAL_ERRORS.some((pattern) => pattern.test(reason));
  const message = teamRejection
    ? reason
    : intl.formatMessage({
        id: credential ? "usage.error.stats.credential" : "usage.error.stats.generic",
      });

  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-1.5 text-ui-base">
      {teamRejection ? (
        <InfoIcon className="size-3 shrink-0 text-warning" aria-hidden="true" />
      ) : (
        <AlertTriangle
          aria-hidden="true"
          className={
            credential ? "size-3 shrink-0 text-warning" : "size-3 shrink-0 text-destructive"
          }
        />
      )}
      <span
        className={
          teamRejection
            ? "min-w-0 flex-1 text-warning"
            : credential
              ? "min-w-0 flex-1 text-foreground"
              : "min-w-0 flex-1 text-destructive"
        }
      >
        {message}
      </span>
      {credential ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 rounded-md bg-background"
          onClick={() => setPendingSettingsSection("modelProvider")}
        >
          {intl.formatMessage({ id: "settings.usage.checkApiKey" })}
        </Button>
      ) : null}
    </div>
  );
}
