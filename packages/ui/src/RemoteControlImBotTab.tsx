import { useEffect, useRef, useState } from "react";
import { Bot as BotIcon, TriangleAlertIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  REMOTE_CONTROL_IM_BOT_BADGE_TEST_ID,
  REMOTE_CONTROL_IM_BOT_CONFIRM_TEST_ID,
  REMOTE_CONTROL_IM_BOT_ENABLE_TEST_ID,
  REMOTE_CONTROL_IM_BOT_NOTICE_TEST_ID,
  REMOTE_CONTROL_IM_BOT_REMINDER_MESSAGE_IDS,
  REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_MESSAGE_ID,
  REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_TEST_ID,
  REMOTE_CONTROL_IM_BOT_TEST_ID,
  type RemoteControlImBotChannel,
} from "@/remoteControlPanelModel.js";

export interface RemoteControlImBotTabProps {
  channel: RemoteControlImBotChannel;
  className?: string;
}

export function RemoteControlImBotTab({ channel, className }: RemoteControlImBotTabProps) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const enabled = channel.status === "enabled";
  // 打开管理窗口不等于启用机器人。已确认但尚未保存时也要保留重新进入的入口。
  const manage = enabled || confirmed;
  // 两个受控弹窗没有共同的 Radix Trigger，确认后转到管理窗口时不能抢回焦点。
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (confirmOpen || channel.managementOpen) return;
    opener.current?.focus({ preventScroll: true });
    opener.current = null;
  }, [confirmOpen, channel.managementOpen]);

  return (
    <div
      data-testid={REMOTE_CONTROL_IM_BOT_TEST_ID}
      data-remote-control-im-bot-state={channel.status}
      className={cn("flex min-h-0 flex-col gap-4", className)}
    >
      <section className="flex flex-wrap items-center gap-2">
        <Badge
          data-testid={REMOTE_CONTROL_IM_BOT_BADGE_TEST_ID}
          data-remote-control-im-bot-badge={channel.status}
          variant={enabled ? "secondary" : "outline"}
        >
          {t(enabled ? "remotePanel.imBot.badge.enabled" : "remotePanel.imBot.badge.disabled")}
        </Badge>
        <p className="min-w-0 flex-1 text-ui-base text-foreground-subtle">
          {t(
            confirmed && !enabled
              ? "remotePanel.imBot.state.requested"
              : "remotePanel.imBot.description",
          )}
        </p>
        <Button
          type="button"
          size="lg"
          data-testid={
            manage ? "remote-control-im-bot-manage" : REMOTE_CONTROL_IM_BOT_ENABLE_TEST_ID
          }
          className="[@media(pointer:coarse)]:min-h-11"
          onClick={(event) => {
            opener.current = event.currentTarget;
            if (manage) channel.onOpenManagement();
            else setConfirmOpen(true);
          }}
        >
          <BotIcon className="size-3.5" />
          {t(manage ? "remotePanel.imBot.action.manage" : "remotePanel.imBot.action.enable")}
        </Button>
      </section>

      <section
        data-testid={REMOTE_CONTROL_IM_BOT_NOTICE_TEST_ID}
        className="flex flex-col gap-1.5 rounded-lg border border-border bg-surface px-3 py-2"
      >
        <span className="flex items-center gap-1.5 text-ui-base font-medium text-foreground">
          <TriangleAlertIcon className="size-4 shrink-0 text-[var(--color-warning)]" />
          {t("remotePanel.imBot.reminder.title")}
        </span>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-ui-base text-foreground-subtle">
          {REMOTE_CONTROL_IM_BOT_REMINDER_MESSAGE_IDS.map((id) => (
            <li key={id}>{t(id)}</li>
          ))}
        </ul>
        <p
          data-testid={REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_TEST_ID}
          className="mt-1 border-t border-border pt-1.5 text-ui-base text-foreground-subtle"
        >
          {t(REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_MESSAGE_ID)}
        </p>
      </section>

      <ImBotEnableConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onConfirm={() => {
          setConfirmOpen(false);
          setConfirmed(true);
          channel.onOpenManagement();
        }}
      />
    </div>
  );
}

function ImBotEnableConfirmDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid={REMOTE_CONTROL_IM_BOT_CONFIRM_TEST_ID}
        showCloseButton={false}
        className="sm:max-w-md"
      >
        <DialogHeader className="gap-2">
          <DialogTitle className="text-ui-lg font-semibold text-foreground">
            {t("remotePanel.imBot.confirm.title")}
          </DialogTitle>
          <DialogDescription className="pt-0.5 text-ui-base leading-6 text-foreground-subtle">
            {t("remotePanel.imBot.confirm.body")}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-ui-base text-foreground-subtle">
          {REMOTE_CONTROL_IM_BOT_REMINDER_MESSAGE_IDS.map((id) => (
            <li key={id}>{t(id)}</li>
          ))}
        </ul>
        <DialogFooter className="gap-2 sm:justify-end">
          <Button type="button" variant="secondary" size="lg" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button type="button" size="lg" onClick={onConfirm}>
            {t("remotePanel.imBot.confirm.continue")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
