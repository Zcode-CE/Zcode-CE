import { useEffect, useEffectEvent, useState } from "react";
import type { IBotsService } from "@zcode/services";
import type { BotServiceStatus } from "@zcode/shared";
import { useOptionalServices } from "@/hooks/useServices.js";
import type { RemoteControlImBotChannel } from "@/remoteControlPanelModel.js";
import { logger } from "@/logger.js";

/** 每次请求结束后再计时，避免慢连接积压。关闭后在途结果不能回写。 */
export function useBotStatusPolling(
  service: IBotsService | undefined,
  onStatus: (status: BotServiceStatus) => void,
) {
  const publish = useEffectEvent(onStatus);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const status = await service.getStatus();
        if (!disposed) publish(status);
      } catch (error) {
        if (!disposed) logger.warn("[remoteControl] 读取 Bot 状态失败", error);
      } finally {
        if (!disposed) timer = setTimeout(() => void refresh(), 2000);
      }
    };
    void refresh();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [service]);
}

interface UseImBotChannelResult {
  imBot: RemoteControlImBotChannel | null;
  botsDialogOpen: boolean;
  setBotsDialogOpen: (open: boolean) => void;
}

export function useImBotChannel(options?: { active?: boolean }): UseImBotChannelResult {
  const services = useOptionalServices();
  const botsService = services?.botsService;
  const active = options?.active ?? false;

  const [botsDialogOpen, setBotsDialogOpen] = useState(false);
  const [botEnabled, setBotEnabled] = useState(false);

  // 管理窗口自己读取运行状态，关闭后立即刷新面板徽标。
  useBotStatusPolling(active && !botsDialogOpen ? botsService : undefined, (status) => {
    setBotEnabled(status.enabledBotsCount > 0);
  });

  const imBot: RemoteControlImBotChannel | null = botsService
    ? {
        status: botEnabled ? "enabled" : "disabled",
        managementOpen: botsDialogOpen,
        onOpenManagement: () => setBotsDialogOpen(true),
      }
    : null;

  return { imBot, botsDialogOpen, setBotsDialogOpen };
}
