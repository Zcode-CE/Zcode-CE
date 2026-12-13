import { useCallback, useMemo, useState } from "react";
import { MonitorSmartphoneIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  REMOTE_CONTROL_DEVICES_TEST_ID,
  REMOTE_CONTROL_DEVICE_REVOKE_ALL_TEST_ID,
  REMOTE_CONTROL_DEVICE_REVOKE_ONE_TEST_ID,
  REMOTE_CONTROL_DEVICE_ROW_TEST_ID,
  type RemoteControlConnection,
  type RemoteControlConnectionsSnapshotOrUnknown,
} from "@/remoteControlPanelModel.js";

export interface RemoteControlDevicesSectionProps {
  /** null 表示无法读取，不代表没有连接。 */
  connections: RemoteControlConnectionsSnapshotOrUnknown;
  refreshing?: boolean;
  onRevoke?: (input: { id: string } | { all: true }) => void | Promise<void>;
  className?: string;
}

export function RemoteControlDevicesSection({
  connections,
  refreshing,
  onRevoke,
  className,
}: RemoteControlDevicesSectionProps) {
  const { intl, locale } = useZCodeIntl();
  const t = useCallback((id: string) => intl.formatMessage({ id }), [intl]);
  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }),
    [locale],
  );
  const confirmDialog = useConfirmDialog();
  // 在途标记是渲染进程本地状态：断开请求发出到结算之间必须让用户看出"正在断"，
  // 否则连点会发第二次请求（与面板 start/stop 的在途机制同源）。
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const revoke = useCallback(
    async (input: { id: string } | { all: true }, confirmKey: "revokeOne" | "revokeAll") => {
      if (!onRevoke) return;
      const confirmed = await confirmDialog({
        title: t(`remotePanel.confirm.${confirmKey}.title`),
        description: t(`remotePanel.confirm.${confirmKey}.body`),
        confirmLabel: t(`remotePanel.devices.${confirmKey}`),
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
      const key = "all" in input ? "all" : input.id;
      setFailed(false);
      setInFlight(key);
      try {
        await onRevoke(input);
      } catch {
        setFailed(true);
      } finally {
        setInFlight(null);
      }
    },
    [confirmDialog, onRevoke, t],
  );

  const rows = connections?.connections;

  return (
    <section
      data-testid={REMOTE_CONTROL_DEVICES_TEST_ID}
      data-remote-control-devices={
        refreshing ? "loading" : !rows ? "unknown" : rows.length === 0 ? "empty" : "listed"
      }
      data-remote-control-devices-revision={connections?.revision}
      className={className}
      aria-busy={refreshing}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-base font-medium text-foreground">
          {t("remotePanel.devices.title")}
        </span>
        {onRevoke && rows && rows.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={REMOTE_CONTROL_DEVICE_REVOKE_ALL_TEST_ID}
            disabled={inFlight !== null}
            className="[@media(pointer:coarse)]:min-h-11"
            onClick={() => void revoke({ all: true }, "revokeAll")}
          >
            {t("remotePanel.devices.revokeAll")}
          </Button>
        ) : null}
      </div>

      {failed ? (
        <p role="alert" className="text-ui-base text-destructive">
          {t("remotePanel.devices.revokeFailed")}
        </p>
      ) : null}
      {refreshing || !rows || rows.length === 0 ? (
        <p role="status" className="text-ui-base text-foreground-subtle">
          {t(
            refreshing
              ? "remotePanel.action.refreshing"
              : !rows
                ? "remotePanel.devices.unknown"
                : "remotePanel.devices.empty",
          )}
        </p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {rows.map((row) => (
            <DeviceRow
              key={row.id}
              row={row}
              connectedAt={timeFormatter.format(row.connectedAt)}
              busy={inFlight !== null}
              onRevoke={onRevoke ? () => void revoke({ id: row.id }, "revokeOne") : undefined}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

const ROLE_MESSAGE_ID: Record<RemoteControlConnection["role"], string> = {
  "terminal-client": "remotePanel.devices.role.terminalClient",
  "trusted-host": "remotePanel.devices.role.trustedHost",
};

function DeviceRow({
  row,
  connectedAt,
  busy,
  onRevoke,
}: {
  row: RemoteControlConnection;
  connectedAt: string;
  busy: boolean;
  onRevoke?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id });

  return (
    <li
      data-testid={REMOTE_CONTROL_DEVICE_ROW_TEST_ID}
      data-remote-control-device-role={row.role}
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2"
    >
      <MonitorSmartphoneIcon
        aria-hidden="true"
        className="size-4 shrink-0 text-foreground-subtle"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="min-w-0 break-all text-ui-base text-foreground">{row.address}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-caption text-foreground-subtle">
          <Badge variant="outline" className="shrink-0">
            {t(ROLE_MESSAGE_ID[row.role])}
          </Badge>
          <span>{connectedAt}</span>
          {row.userAgent ? (
            <span className="min-w-0 truncate" title={row.userAgent}>
              {row.userAgent}
            </span>
          ) : null}
        </span>
      </div>
      {onRevoke ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={REMOTE_CONTROL_DEVICE_REVOKE_ONE_TEST_ID}
          data-remote-control-revoke-device-id={row.id}
          disabled={busy}
          className="shrink-0 [@media(pointer:coarse)]:min-h-11"
          onClick={onRevoke}
        >
          {t("remotePanel.devices.revokeOne")}
        </Button>
      ) : null}
    </li>
  );
}
