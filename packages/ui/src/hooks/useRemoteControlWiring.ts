import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { buildRemoteControlWiring, type RemoteControlWiringResult } from "@/remoteControlWiring.js";
import {
  resolveRemoteControlConnectionsSource,
  type RemoteControlConnectionsSource,
} from "@/remoteControlConnectionsSource.js";
import type { RemoteControlEntryStatus } from "@/RemoteControlEntryButton.js";
import type {
  RemoteControlImBotChannel,
  RemoteControlPanelStatus,
} from "@/remoteControlPanelModel.js";
import { useImBotChannel } from "@/hooks/useImBotChannel.js";
import { logger } from "@/logger.js";

/**
 * 远程控制的接线 hook（ce.3 · 切片 4）。
 *
 * 职责边界（刻意的）：
 * - 只做订阅与映射：状态来自 `webService:changed` 广播（契约 §5：入口据此回显，
 *   不轮询），带令牌链接来自 `webService:connectionInfo`（唯一携带令牌的通道）。
 * - 能力缺失 ⇒ 不渲染：平台没提供这套可选方法（Web 客户端）⇒ `renderable: false`，
 *   调用方据此整块不渲染入口与面板。
 * - 仅打开面板时取带令牌的链接。异常对象可能包含请求地址，不记入日志。
 *
 * 为什么在 mount 时读一次 status：广播只在结论变化时推（见 ipc.ts 的指纹判定），
 * 所以打开窗口时若服务已在跑，不主动读一次就会一直显示"未开启"。
 */

const FALLBACK_STATUS: RemoteControlPanelStatus = {
  state: "stopped",
  adopted: false,
  loopback: true,
};

export interface RemoteControlWiring {
  /** false ⇒ 入口与面板都必须整块不渲染。 */
  renderable: boolean;
  /** 入口状态由接线层解析（含 ce.4 的 waiting）；这里不重复声明取值集合。 */
  entryStatus: RemoteControlEntryStatus;
  panel: RemoteControlWiringResult["panel"];
  refreshing: boolean;
  statusReadFailed: boolean;
  actions: {
    start: (options: { scope: "loopback" | "lan"; port?: number }) => Promise<void>;
    stop: () => Promise<void>;
    refresh: () => Promise<void>;
  };
  /**
   * 连接面的三个动作（ce.4）。各自可能缺省 —— 缺省即"该能力不存在"，
   * 对应区块整块不渲染（不是渲染成禁用）。见 remoteControlConnectionsSource.ts。
   */
  connections: RemoteControlConnectionsSource;
  lanExposureConfirmed: boolean;
  confirmLanExposure: () => void;
  imBot: RemoteControlImBotChannel | null;
  /** 管理窗口由宿主持有，切换远控标签时不卸载。 */
  botsDialogOpen: boolean;
  setBotsDialogOpen: (open: boolean) => void;
}

interface ConnectionRead {
  connectionInfo: unknown;
  connections: unknown;
  refreshing: boolean;
  statusReadFailed: boolean;
}

const UNAVAILABLE: ConnectionRead = {
  connectionInfo: null,
  connections: null,
  refreshing: false,
  statusReadFailed: false,
};

export function useRemoteControlWiring(options?: { panelOpen?: boolean }): RemoteControlWiring {
  const platform = useOptionalPlatform();
  const panelOpen = options?.panelOpen ?? false;
  // imBot 通道与 BotsDialog 开闭在独立 hook 里：本 hook 的契约仍是「webService 状态靠
  // 广播，不轮询」；bot 状态无广播面（IBotsService 只有 getStatus 拉取），轮询落在 useImBotChannel。
  const { imBot, botsDialogOpen, setBotsDialogOpen } = useImBotChannel({ active: panelOpen });
  // 连接面能力探测只做一次：与 servicePlane 同一纪律（入口、面板、区块共用同一个结论，
  // 各处各判一次会分家）。探测本身是纯函数，见 remoteControlConnectionsSource.ts。
  const connectionsSource = useMemo(
    () => resolveRemoteControlConnectionsSource(platform),
    [platform],
  );
  const servicePlane =
    typeof platform?.getWebServiceStatus === "function" &&
    typeof platform?.startWebService === "function" &&
    typeof platform?.stopWebService === "function";

  const [status, setStatus] = useState<RemoteControlPanelStatus>(FALLBACK_STATUS);
  const [read, setRead] = useState(UNAVAILABLE);
  const [lanExposureConfirmed, setLanExposureConfirmed] = useState(false);
  const open = useRef(panelOpen);
  const generation = useRef(0);

  // 同一服务轮换、断开后仍为 running，不能只依赖 status.state。每次失效都开启新一轮，
  // 旧探活、旧清单或旧链接不再有写入权；清单和链接各自失败，不能互相抹掉可用的结果。
  const refresh = useCallback(
    async (notification?: RemoteControlPanelStatus) => {
      if (!servicePlane || !platform?.getWebServiceStatus) return;
      const request = ++generation.current;
      setRead((previous) => ({
        ...UNAVAILABLE,
        refreshing: true,
        statusReadFailed: previous.statusReadFailed,
      }));
      const next = notification ?? (await platform.getWebServiceStatus().catch(() => null));
      if (generation.current !== request) return;
      if (!next) {
        setRead({ ...UNAVAILABLE, statusReadFailed: true });
        return;
      }
      setStatus(next);
      if (next.state !== "running") {
        setRead(UNAVAILABLE);
        return;
      }
      const [connectionInfo, connections] = await Promise.all([
        open.current ? platform.getWebServiceConnectionInfo?.().catch(() => null) : null,
        connectionsSource.read?.().catch(() => null),
      ]);
      if (generation.current !== request) return;
      setRead({
        ...UNAVAILABLE,
        connectionInfo: open.current ? connectionInfo : null,
        connections,
      });
    },
    [connectionsSource, platform, servicePlane],
  );

  useEffect(() => {
    if (!servicePlane || !platform) return;
    // 先订阅再探活，避免打开窗口时丢掉别处已完成的变更。
    const dispose = platform.onWebServiceChanged?.((next) => void refresh(next));
    void refresh();
    return () => {
      ++generation.current;
      dispose?.();
    };
  }, [platform, refresh, servicePlane]);

  useEffect(() => {
    if (open.current === panelOpen) return;
    open.current = panelOpen;
    if (panelOpen) void refresh();
    else setRead((previous) => ({ ...previous, connectionInfo: null }));
  }, [panelOpen, refresh]);

  // 桌面端先广播再返回。已收到广播时不重复请求；没有订阅能力时由本窗口主动失效。
  const runCommand = useCallback(
    async (command: () => Promise<RemoteControlPanelStatus | void>) => {
      const before = generation.current;
      let next;
      try {
        next = await command();
      } catch {
        if (generation.current === before) void refresh();
        throw new Error("Remote control command failed");
      }
      if (generation.current === before) void refresh(next || undefined);
    },
    [refresh],
  );

  const start = useCallback(
    async (options: { scope: "loopback" | "lan"; port?: number }) => {
      const action = platform?.startWebService;
      if (!action) return;
      try {
        await runCommand(() => action.call(platform, options));
      } catch {
        logger.warn("[remoteControl] 启动失败");
      }
    },
    [platform, runCommand],
  );

  const stop = useCallback(async () => {
    const action = platform?.stopWebService;
    if (!action) return;
    try {
      await runCommand(() => action.call(platform));
    } catch {
      logger.warn("[remoteControl] 停止失败");
    }
  }, [platform, runCommand]);

  const confirmLanExposure = useCallback(() => setLanExposureConfirmed(true), []);
  const { connectionInfo, connections, refreshing, statusReadFailed } = read;
  const { revoke, rotateToken } = connectionsSource;

  const wiring = useMemo(
    () =>
      buildRemoteControlWiring({
        status,
        connectionInfo,
        connections,
        servicePlane,
        lanExposureConfirmed,
      }),
    [connectionInfo, connections, lanExposureConfirmed, servicePlane, status],
  );

  return {
    renderable: wiring.renderable,
    entryStatus: wiring.entry?.status ?? "off",
    panel: wiring.panel,
    refreshing,
    statusReadFailed,
    actions: { start, stop, refresh },
    connections: {
      // 三个动作各自透传；缺省即"该能力不存在"（对应区块不渲染）。
      // 用条件展开而不是直接赋值 undefined：后者会让 key 仍然存在，
      // 消费侧若按 key 是否存在判定就会误判成"有能力"。
      ...(connectionsSource.read ? { read: connectionsSource.read } : {}),
      ...(revoke
        ? { revoke: (input: { id: string } | { all: true }) => runCommand(() => revoke(input)) }
        : {}),
      ...(rotateToken ? { rotateToken: () => runCommand(rotateToken) } : {}),
    },
    lanExposureConfirmed,
    confirmLanExposure,
    imBot,
    botsDialogOpen,
    setBotsDialogOpen,
  };
}
