import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { AlertTriangleIcon, CheckIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";
import { writeTextToClipboard } from "@/lib/clipboardText.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  REMOTE_CONTROL_PANEL_CONNECTION_TEST_ID,
  REMOTE_CONTROL_PANEL_COPY_TEST_ID,
  REMOTE_CONTROL_PANEL_FAILURE_TEST_ID,
  REMOTE_CONTROL_PANEL_LINK_TEST_ID,
  REMOTE_CONTROL_PANEL_QR_TEST_ID,
  hasUsableRemoteControlLink,
  shouldRenderQrCode,
  type RemoteControlConnectionInfo,
  type RemoteControlPanelView,
} from "@/remoteControlPanelModel.js";

export function RemoteControlConnectionSection({
  view,
  connection,
  refreshing,
  className,
}: {
  view: RemoteControlPanelView;
  connection?: RemoteControlConnectionInfo | null;
  refreshing?: boolean;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id });
  // 只记无凭据的选择。轮换时复用仍然存在的网卡，从最新载荷取对应链接，不改写令牌或地址。
  const [selectedUrl, setSelectedUrl] = useState<string>();
  if (view.branch === "failed" || view.branch === "untrusted") {
    return (
      <div
        data-testid={REMOTE_CONTROL_PANEL_FAILURE_TEST_ID}
        data-remote-control-failure={view.branch}
        className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-base text-destructive"
      >
        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{t(view.adviceMessageId)}</span>
      </div>
    );
  }
  if (!view.showConnection) return null;

  const lan = view.emphasizeLanExposure;
  const alternatives = lan ? connection?.alternatives : undefined;
  const selected = alternatives?.find((item) => item.url === selectedUrl) ?? connection;
  const showQr = shouldRenderQrCode(view, selected);
  const hasLink = lan ? showQr : hasUsableRemoteControlLink(selected, "loopback");
  return (
    <section
      data-testid={REMOTE_CONTROL_PANEL_CONNECTION_TEST_ID}
      aria-busy={refreshing}
      className={cn("flex flex-col gap-2", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-base font-medium text-foreground">
          {t("remotePanel.connection.title")}
        </span>
        <span className="text-ui-caption text-foreground-subtle">
          {t(lan ? "remotePanel.connection.audience" : "remotePanel.connection.localOnly")}
        </span>
      </div>
      {refreshing ? (
        <p role="status" className="text-ui-base text-foreground-subtle">
          {t("remotePanel.connection.linkPending")}
        </p>
      ) : hasLink && selected && connection ? (
        <div className="flex flex-wrap items-center gap-3">
          {showQr ? (
            <RemoteControlQrCode value={selected.linkWithToken} alt={t("remotePanel.qr.alt")} />
          ) : null}
          <div className="flex min-w-0 flex-1 basis-52 flex-col items-start gap-2">
            {alternatives?.length ? (
              <Select value={selected.url} onValueChange={setSelectedUrl}>
                <SelectTrigger
                  aria-label={t("remotePanel.connection.address")}
                  data-testid="remote-control-address"
                  className="w-full min-w-0 [@media(pointer:coarse)]:min-h-11"
                >
                  <SelectValue data-testid={REMOTE_CONTROL_PANEL_LINK_TEST_ID}>
                    {selected.url}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={connection.url}>{connection.url}</SelectItem>
                  {alternatives.map(({ url }) => (
                    <SelectItem key={url} value={url}>
                      {url}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <code
                data-testid={REMOTE_CONTROL_PANEL_LINK_TEST_ID}
                className="max-w-full break-all text-ui-base text-foreground"
              >
                {selected.url}
              </code>
            )}
            <CopyLink key={selected.url} connection={selected} />
            {showQr ? (
              <p className="text-ui-caption text-foreground-subtle">
                {t("remotePanel.qr.fallback")}
              </p>
            ) : null}
          </div>
        </div>
      ) : (
        <p role="status" className="text-ui-base text-foreground-subtle">
          {t(lan ? "remotePanel.connection.lanUnavailable" : "remotePanel.connection.unavailable")}
        </p>
      )}
    </section>
  );
}

function CopyLink({ connection }: { connection: RemoteControlConnectionInfo }) {
  const { intl } = useZCodeIntl();
  const [result, setResult] = useState<{
    source: RemoteControlConnectionInfo;
    state: "copied" | "copyFailed";
  }>();
  const action = result?.source === connection ? result.state : "copyLink";
  const copy = async () => {
    try {
      await writeTextToClipboard(connection.linkWithToken);
      setResult({ source: connection, state: "copied" });
    } catch {
      setResult({ source: connection, state: "copyFailed" });
    }
  };
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      data-testid={REMOTE_CONTROL_PANEL_COPY_TEST_ID}
      data-remote-control-copy-state={
        action === "copied" ? "copied" : action === "copyFailed" ? "failed" : "idle"
      }
      className="[@media(pointer:coarse)]:min-h-11"
      onClick={() => void copy()}
    >
      {action === "copied" ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      <span aria-live="polite">{intl.formatMessage({ id: `remotePanel.action.${action}` })}</span>
    </Button>
  );
}

function RemoteControlQrCode({ value, alt }: { value: string; alt: string }) {
  const { intl } = useZCodeIntl();
  const [image, setImage] = useState<{ value: string; svg: string | null }>();
  useEffect(() => {
    let disposed = false;
    QRCode.toString(value, { type: "svg", margin: 4, width: 160, errorCorrectionLevel: "M" }).then(
      (svg) => {
        if (!disposed) setImage({ value, svg });
      },
      () => {
        if (!disposed) setImage({ value, svg: null });
      },
    );
    return () => {
      disposed = true;
    };
  }, [value]);

  // 切换网卡或轮换后的首帧也不能短暂显示旧码，等待 effect 清理已经太迟。
  if (image?.value !== value) return null;
  if (!image.svg) {
    return (
      <p role="status" className="text-ui-caption text-foreground-subtle">
        {intl.formatMessage({ id: "remotePanel.qr.unavailable" })}
      </p>
    );
  }
  return (
    <div
      data-testid={REMOTE_CONTROL_PANEL_QR_TEST_ID}
      role="img"
      aria-label={alt}
      className="size-40 shrink-0 rounded-lg bg-white [&>svg]:size-full"
      dangerouslySetInnerHTML={{ __html: image.svg }}
    />
  );
}
