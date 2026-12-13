import type { WebServiceConnectionInfoPayload } from "@zcode/shared";

/**
 * 远程控制面板的纯模型（ce.3 · 切片 3）。
 *
 * 这里只做两件事，都不碰 React、不碰服务、不碰令牌：
 * 1. props 形状：镜像后端契约（`.local/reports/remote/remote-control-ui/WEB-SERVICE-CONTRACT.md` §5）的
 *    `WebServiceStatus`。UI 侧自己声明这份形状而不是从 `packages/desktop` 导入 ——
 *    契约 §5 明确「`packages/ui` 只依赖这五条通道」，导入 desktop 主进程模块会把 Electron 拖进 UI 包。
 * 2. 分支解析：把状态折叠成「面板该显示哪一档 + 用户此刻能做什么」。
 *    契约 §4 的五条失败分支在这里各有一条可操作出口（不是只显示错误码）。
 */

/**
 * 契约 §5 的 `WebServiceState`（镜像主进程 `packages/desktop/src/main/web-service/service.ts`）。
 *
 * 只有真正会被产出的四个取值（task-83 穷尽核对 `statusFromProbe` 与 `start/stop` 的
 * 所有 return 点）：`start`/`stop` 是同步等到最终态才返回的，IPC 也只在动作之后广播一次，
 * 所以 `starting`/`stopping` 没有任何出口 —— 声明它们就会在每个 `switch` 里留下死分支。
 * 那 15 秒的在途反馈由 {@link RemoteControlPanelInFlight} 在渲染进程本地承载。
 */
export type RemoteControlServiceState = "stopped" | "running" | "running-untrusted" | "failed";

/**
 * 契约 §4 的 `stale` 细分原因。
 *
 * 已由后端如实上抛（task-83 落定）：`service.ts` 的 `statusFromProbe` 把探活判出的
 * `stale` 折叠成 `state:"stopped" + staleReason`，不再是"丢掉 reason"。
 * 折叠的依据：`stopped` 是"服务没在跑"的唯一取值，`staleReason` 只回答"为什么没在跑"。
 *
 * 两种 `stopped` 因此可区分：`staleReason === undefined` = 从未开启；
 * 有值 = 上一次的服务已不在（状态文件还留着，重新开启会覆盖它）。
 * 区分能力由 `packages/desktop/test/webServiceAdoption.test.ts` 的真实子进程用例钉住。
 */
export type RemoteControlStaleReason = "pid-dead" | "port-closed" | "probe-timeout";

/** 契约 §5 的 `error.code`。 */
export type RemoteControlErrorCode =
  | "spawn-failed"
  | "port-taken"
  | "probe-timeout"
  | "token-unreadable"
  | "non-loopback-without-token";

/** 契约 §5 `WebServiceStatus`（**不含令牌**）。 */
export interface RemoteControlPanelStatus {
  state: RemoteControlServiceState;
  /** true = 接管了已在跑的服务（不是我们起的）。 */
  adopted: boolean;
  /** false ⇒ 面板必须显示「同网段可尝试连接」的安全提示。 */
  loopback: boolean;
  host?: string;
  port?: number;
  url?: string;
  startedAt?: number;
  error?: { code: RemoteControlErrorCode; message: string };
  /**
   * 见 {@link RemoteControlStaleReason}：仅在 `state === "stopped"` 且是陈旧条目时出现。
   * 缺省（undefined）= 从未开启过 —— 面板据此区分"未开启"与"上一次的服务已不在"。
   */
  staleReason?: RemoteControlStaleReason;
}

/**
 * 契约 §5 `webService:connectionInfo` 的返回。
 * 带令牌的链接只从 props 来 —— 面板不拼令牌、不读服务、不碰令牌文件。
 */
export type RemoteControlConnectionInfo = WebServiceConnectionInfoPayload;

/* ────────────────────────────────────────────────────────────────────────────
 * ce.4 连接面（spec §3.4 / §6.4）：谁连着、断开、轮换令牌。
 *
 * 与上面那份 RemoteControlConnectionInfo（那是「别的设备怎么连进来」的凭据）
 * 是两件事：这里回答「现在有哪些设备连着」，且载荷里绝不能有令牌。
 * ──────────────────────────────────────────────────────────────────────────── */

/** spec §6.4：role 取值只有 terminal-client 与 trusted-host。 */
export type RemoteControlConnectionRole = "terminal-client" | "trusted-host";

/** 契约 §6.4 的单条连接。字段与形状逐字对齐，UI 不自己加字段。 */
export interface RemoteControlConnection {
  /** 服务端生成、不可猜，用于撤销。 */
  id: string;
  address: string;
  role: RemoteControlConnectionRole;
  userAgent: string;
  /** epoch 毫秒（与 WebServiceStatus.startedAt 同一口径）；显示格式化是 UI 的事。 */
  connectedAt: number;
  workspace?: string;
}

/**
 * 契约 §6.4 的读面快照。
 *
 * 「空数组」与「读不到」是两个不同的事实，绝不可混用：
 * - 空数组 + revision = 确定当前没有设备连着 ⇒ 入口可以显示「等待连接」；
 * - null（见 {@link RemoteControlConnectionsSnapshotOrUnknown}）= 不知道
 *   （服务没在跑 / HTTP 读失败 / 载荷畸形）⇒ 不宣称任何结论。
 *
 * 混用的后果是实测过的形态：把两者都当「0 台」，入口就会在一个根本没起来的服务上
 * 显示「等待连接」；反过来都当「不知道」，waiting 就永远不可达（死分支，
 * CE3-CHECKLIST §16 规矩 A 明令禁止）。
 */
export interface RemoteControlConnectionsSnapshot {
  connections: RemoteControlConnection[];
  /** 单调递增，供去重/轮询。UI 目前只当「同一份快照的版本号」原样带着。 */
  revision: number;
}

/**
 * null = 读不到（不知道）。刻意用哨兵而不是「空数组 + 一个 unknown 标志位」：
 * 两个字段能组合出「unknown 但又有 3 条连接」这种自相矛盾的状态。
 */
export type RemoteControlConnectionsSnapshotOrUnknown = RemoteControlConnectionsSnapshot | null;

const CONNECTION_ROLES: readonly RemoteControlConnectionRole[] = [
  "terminal-client",
  "trusted-host",
];

/**
 * 运行时校验读面载荷。fail-closed：形状不对一律当「不知道」，不抛错、不半信半疑。
 *
 * 为什么必须校验（与 parseRemoteControlConnectionInfo 同一理由）：这是跨进程数据。
 * 不校验时读 connections.length 会在畸形载荷上抛异常，或把 undefined 当 0 台 ——
 * 后者正是「读不到被当成确实没人连」那个会造假状态的形态。
 */
export function parseRemoteControlConnections(
  payload: unknown,
): RemoteControlConnectionsSnapshotOrUnknown {
  if (!payload || typeof payload !== "object") return null;
  const candidate = payload as { connections?: unknown; revision?: unknown };
  if (!Array.isArray(candidate.connections)) return null;
  if (typeof candidate.revision !== "number" || !Number.isFinite(candidate.revision)) return null;

  const connections: RemoteControlConnection[] = [];
  for (const entry of candidate.connections) {
    if (!entry || typeof entry !== "object") return null;
    const row = entry as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.trim() === "") return null;
    if (typeof row.address !== "string") return null;
    if (typeof row.userAgent !== "string") return null;
    // 超出 ECMAScript Date 范围的有限数也会使 Intl.DateTimeFormat 抛错。
    if (
      typeof row.connectedAt !== "number" ||
      !(Math.abs(row.connectedAt) <= 8_640_000_000_000_000)
    )
      return null;
    if (typeof row.role !== "string" || !CONNECTION_ROLES.includes(row.role as never)) return null;
    connections.push({
      id: row.id,
      address: row.address,
      role: row.role as RemoteControlConnectionRole,
      userAgent: row.userAgent,
      connectedAt: row.connectedAt,
      ...(typeof row.workspace === "string" ? { workspace: row.workspace } : {}),
    });
  }
  return { connections, revision: candidate.revision };
}

/**
 * 能力面（规则②「能力缺失 ⇒ 不渲染，不是渲染成禁用」）。
 *
 * `servicePlane` = 宿主是否提供 `webService:start|stop` 这条服务面通道。
 * 桌面端主进程提供（切片 4 接线）；web 客户端不提供 ⇒ 入口与面板都不渲染
 * （spec §3.8 已撤回 web 变体：web 端本身就是网页，不需要面板把远控派发给自己）。
 */
export interface RemoteControlPanelCapability {
  servicePlane: boolean;
}

/** 契约 §5 `webService:start` 的 `scope` 参数。 */
export type RemoteControlStartScope = "loopback" | "lan";

/**
 * 端口输入的唯一解析点（spec §3.3：留空 = 自动选空闲端口）。
 *
 * 返回 `undefined` = 不传 `port`（交给服务端挑空闲端口）。
 * 三种输入都被判成"自动"，这是刻意的：
 * - 空串 / 纯空白：用户没填；
 * - 非法值（非数字、越界 1-65535、带小数点）：不能把它当自动 —— 那会静默忽略用户的输入，
 *   用户以为指定了 8080 而实际起了别的端口，复制出去的链接与他预期不符。
 *   所以非法值返回 `null`，由调用方显示错误并拒绝启动（fail-closed）。
 */
export function parseRemoteControlPort(raw: string): number | undefined | null {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65535) return null;
  return value;
}

/**
 * 决策①：默认对本机所在的局域网开放（并在首次启动前显式确认）。
 *
 * 面板不自己选监听地址/端口 —— 契约 §7 明确「端口与监听范围选择 UI」不在本切片，
 * 这里只把「点开启 = 请求哪种 scope」这件事固定成可断言的常量。
 */
export const DEFAULT_REMOTE_CONTROL_START_SCOPE: RemoteControlStartScope = "lan";

export const REMOTE_CONTROL_PANEL_TEST_ID = "remote-control-panel";
export const REMOTE_CONTROL_PANEL_BADGE_TEST_ID = "remote-control-badge";
export const REMOTE_CONTROL_PANEL_SERVICE_PLANE_TEST_ID = "remote-control-service-plane";
export const REMOTE_CONTROL_PANEL_CONNECTION_TEST_ID = "remote-control-connection";
export const REMOTE_CONTROL_PANEL_LINK_TEST_ID = "remote-control-link";
export const REMOTE_CONTROL_PANEL_QR_TEST_ID = "remote-control-qr";
export const REMOTE_CONTROL_PANEL_COPY_TEST_ID = "remote-control-copy-link";
export const REMOTE_CONTROL_PANEL_SAFETY_TEST_ID = "remote-control-safety";
export const REMOTE_CONTROL_PANEL_START_TEST_ID = "remote-control-start";
export const REMOTE_CONTROL_PANEL_STOP_TEST_ID = "remote-control-stop";
export const REMOTE_CONTROL_PANEL_FAILURE_TEST_ID = "remote-control-failure";
export const REMOTE_CONTROL_FIRST_RUN_CONFIRM_TEST_ID = "remote-control-first-run-confirm";
/* ce.4 连接面的 testid。命名与既有 remote-control-* 一族一致。 */
export const REMOTE_CONTROL_DEVICES_TEST_ID = "remote-control-devices";
export const REMOTE_CONTROL_DEVICE_ROW_TEST_ID = "remote-control-device-row";
export const REMOTE_CONTROL_DEVICE_REVOKE_ONE_TEST_ID = "remote-control-device-revoke-one";
export const REMOTE_CONTROL_DEVICE_REVOKE_ALL_TEST_ID = "remote-control-device-revoke-all";
export const REMOTE_CONTROL_ROTATE_TOKEN_TEST_ID = "remote-control-rotate-token";
export const REMOTE_CONTROL_LISTEN_SCOPE_TEST_ID = "remote-control-listen-scope";
export const REMOTE_CONTROL_PORT_INPUT_TEST_ID = "remote-control-port";
export const REMOTE_CONTROL_PORT_INVALID_TEST_ID = "remote-control-port-invalid";

/**
 * 面板对外的一档显示形态（= 契约 §4 的失败分支）。
 *
 * 不含 `starting`/`stopping`：这两个取值在实现里从未被产出（task-83 穷尽核对：
 * `service.ts` 的所有 return 点只产出 stopped/running/running-untrusted/failed），
 * 因此为它们写分支就是"永不触发的分支"。
 *
 * 那"点了开启之后那 15 秒"的用户反馈怎么办：由 {@link RemoteControlPanelView.inFlight}
 * 承载 —— 它是渲染进程自己的在途标记（点下去到 promise 结算之间），
 * 不是主进程伪造的状态。这样过渡反馈依然存在，而协议里不留死取值。
 */
export type RemoteControlPanelBranch = "stopped" | "stale" | "running" | "untrusted" | "failed";

export type RemoteControlPanelPrimaryAction = "start" | "stop" | "retry" | "none";

/** 在途动作（渲染进程本地状态，不是协议状态）。 */
export type RemoteControlPanelInFlight = "starting" | "stopping" | null;

export interface RemoteControlPanelView {
  branch: RemoteControlPanelBranch;
  /** 状态徽标文案（短语式）。 */
  badgeMessageId: string;
  /** 「用户此刻能做什么」的那一行 —— 每个分支都必须有，不允许只剩错误码。 */
  adviceMessageId: string;
  primaryAction: RemoteControlPanelPrimaryAction;
  primaryActionMessageId: string;
  /** 是否展示连接面（地址 / 链接 / 二维码）。 */
  showConnection: boolean;
  /** 非回环运行 ⇒ 安全提示里额外点明「同网段可尝试连接」。 */
  emphasizeLanExposure: boolean;
  /** 在途动作；由调用方（面板组件）用本地状态传入，缺省 = 空闲。 */
  inFlight: RemoteControlPanelInFlight;
}

const BADGE_BY_BRANCH: Record<RemoteControlPanelBranch, string> = {
  stopped: "remotePanel.badge.stopped",
  stale: "remotePanel.badge.stale",
  running: "remotePanel.badge.running",
  untrusted: "remotePanel.badge.untrusted",
  failed: "remotePanel.badge.failed",
};

/**
 * 在途时徽标改用哪个文案。
 *
 * 这是在渲染进程里把"点了开启、还没回来"表达出来（start 最长可等 15s），
 * 而不是让主进程伪造一个 `starting` 状态 —— 后者会成为永不触发的死取值。
 */
const IN_FLIGHT_BADGE: Record<Exclude<RemoteControlPanelInFlight, null>, string> = {
  starting: "remotePanel.badge.starting",
  stopping: "remotePanel.badge.stopping",
};

/** `failed` 分支按 `error.code` 给**可操作**的原因，而不是把错误码丢给用户。 */
const FAILED_ADVICE_BY_CODE: Record<RemoteControlErrorCode, string> = {
  "port-taken": "remotePanel.advice.failed.portTaken",
  "spawn-failed": "remotePanel.advice.failed.spawnFailed",
  "probe-timeout": "remotePanel.advice.failed.probeTimeout",
  "token-unreadable": "remotePanel.advice.failed.tokenUnreadable",
  "non-loopback-without-token": "remotePanel.advice.failed.nonLoopbackWithoutToken",
};

/** `stale` 分支按契约 §4 的 reason 给不同的下一步。 */
const STALE_ADVICE_BY_REASON: Record<RemoteControlStaleReason, string> = {
  "pid-dead": "remotePanel.advice.stale.pidDead",
  "port-closed": "remotePanel.advice.stale.portClosed",
  "probe-timeout": "remotePanel.advice.stale.probeTimeout",
};

/**
 * 在途动作叠加到已解析的视图上（唯一的叠加点）。
 *
 * 面板组件不再自己写"如果在途就换文案"的分支：那样文案与判据会分家。
 * `inFlight` 只影响徽标与主操作可用性，不改分支（连接面/二维码仍由真实状态决定）。
 */
export function withRemoteControlInFlight(
  view: RemoteControlPanelView,
  inFlight: RemoteControlPanelInFlight,
): RemoteControlPanelView {
  if (!inFlight) return view;
  return {
    ...view,
    inFlight,
    badgeMessageId: IN_FLIGHT_BADGE[inFlight],
    // 在途期间不给可点的主操作：避免连点造成第二次 start/stop（阶段一不做取消）。
    primaryAction: "none",
    primaryActionMessageId: "remotePanel.action.none",
  };
}

/**
 * 把后端状态折叠成面板的一档。分支判定的唯一所有者（面板组件不再自己 switch）。
 */
export function resolveRemoteControlPanelView(
  status: RemoteControlPanelStatus,
): RemoteControlPanelView {
  const base = (branch: RemoteControlPanelBranch): RemoteControlPanelView => ({
    branch,
    badgeMessageId: BADGE_BY_BRANCH[branch],
    adviceMessageId: "remotePanel.advice." + branch,
    primaryAction: "none",
    primaryActionMessageId: "remotePanel.action.none",
    showConnection: false,
    emphasizeLanExposure: false,
    inFlight: null,
  });

  switch (status.state) {
    case "stopped": {
      // 契约 §4：`stale`（pid 已死 / 端口已关 / 探活超时）由后端折叠成 stopped；
      // 拿到 reason 时按 stale 档显示，让用户知道「上一次的服务已不在」而不是「从未开过」。
      if (status.staleReason) {
        return {
          ...base("stale"),
          adviceMessageId: STALE_ADVICE_BY_REASON[status.staleReason],
          primaryAction: "start",
          primaryActionMessageId: "remotePanel.action.start",
        };
      }
      return {
        ...base("stopped"),
        primaryAction: "start",
        primaryActionMessageId: "remotePanel.action.start",
      };
    }
    case "running":
      return {
        ...base("running"),
        // 已接管（adopted）与"我们自己起的"都给出地址/链接/二维码；说明文案区分两者。
        adviceMessageId: status.adopted
          ? "remotePanel.advice.running.adopted"
          : "remotePanel.advice.running",
        primaryAction: "stop",
        primaryActionMessageId: "remotePanel.action.stop",
        showConnection: true,
        emphasizeLanExposure: status.loopback === false,
      };
    case "running-untrusted":
      // 契约 §4：端口上有别的服务 ⇒ 不自动换端口启动，交给用户判断。
      return {
        ...base("untrusted"),
        primaryAction: "start",
        primaryActionMessageId: "remotePanel.action.retryOtherPort",
        emphasizeLanExposure: status.loopback === false,
      };
    case "failed": {
      const code = status.error?.code;
      return {
        ...base("failed"),
        adviceMessageId: code ? FAILED_ADVICE_BY_CODE[code] : "remotePanel.advice.failed",
        primaryAction: "retry",
        primaryActionMessageId: "remotePanel.action.retry",
        emphasizeLanExposure: status.loopback === false,
      };
    }
  }
}

/**
 * 能力门（规则②）：能力缺失 ⇒ 不渲染。返回 false 时调用方必须整块不渲染
 * （不是渲染成禁用按钮 —— 禁用按钮会承诺一个不存在的动作）。
 */
export function canRenderRemoteControlPanel(capability: RemoteControlPanelCapability): boolean {
  return capability.servicePlane === true;
}

/** 没有管理通道时，标签和内容同时隐藏。 */
export function canRenderRemoteControlImBotTab(
  channel: RemoteControlImBotChannel | null | undefined,
): channel is RemoteControlImBotChannel {
  return channel != null;
}

/**
 * 决策①：首次对局域网开放前必须显式确认。
 *
 * 判据只看本次请求的 scope（不是当前 status）：回环启动不弹窗；
 * 局域网启动在用户确认过之前必须弹窗，确认过之后不再重复打扰。
 */
export function shouldConfirmBeforeStart(
  scope: RemoteControlStartScope,
  lanExposureConfirmed: boolean,
): boolean {
  return scope === "lan" && !lanExposureConfirmed;
}

/**
 * 跨 IPC 的地址必须与完整凭据链接一致。拒绝把通配地址、回环或公网地址当成局域网入口，
 * 也不能在显示地址、下拉选项中泄露查询串。只有主进程生成链接，组件不改写凭据。
 */
export function hasUsableRemoteControlLink(
  connection: RemoteControlConnectionInfo | null | undefined,
  scope?: RemoteControlStartScope,
): connection is RemoteControlConnectionInfo {
  if (typeof connection?.url !== "string" || typeof connection.linkWithToken !== "string") {
    return false;
  }
  const { url, linkWithToken } = connection;
  if (!linkWithToken.startsWith(`${url}/?token=`) || /[?#@]/.test(url)) return false;
  const link = URL.parse(linkWithToken);
  if (
    !link ||
    link.protocol !== "http:" ||
    link.pathname !== "/" ||
    !link.searchParams.get("token")?.trim()
  ) {
    return false;
  }
  const host = link.hostname;
  const local = host === "[::1]" || host === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (local) return scope !== "lan";
  return (
    scope !== "loopback" && /^(10\.\d+|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/.test(host)
  );
}

/** 仅本机地址指向扫码设备自身，不能用作跨设备二维码。 */
export function shouldRenderQrCode(
  view: RemoteControlPanelView,
  connection: RemoteControlConnectionInfo | null | undefined,
): boolean {
  return (
    view.showConnection &&
    view.emphasizeLanExposure &&
    hasUsableRemoteControlLink(connection, "lan")
  );
}

/* ────────────────────────────────────────────────────────────────────────────
 * 标签页共存（task-93）：两条不同的远控路径，不合并、不互相替代。
 *
 * 为什么必须分开而不是二选一：两者的问题不同、可执行的层面也不同 ——
 *   · Web 控制：在这台机器上起一个服务，浏览器打开链接操作这台机器上的工作台
 *     （不需要外部账号、不经第三方）。默认路径。
 *   · IM 机器人：把聊天软件当工作区前端，机器人在 IM 里收发消息
 *     （需要外部账号、消息经第三方平台）。默认关闭，启用前必须提醒。
 *
 * 命名纪律（用户拍板，不得回退）：UI 里不出现「自托管」 —— 那是实现方式，
 * 不是用户能做的事。伞名（入口 tooltip / 弹窗标题）仍叫「远程控制」，
 * 两条路径各自叫「Web 控制」与「IM 机器人」。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 面板的两个标签页。 */
export type RemoteControlPanelTab = "web" | "imBot";

/**
 * 默认标签页 = Web 控制。
 *
 * 读法（与 Lead 对齐）：指默认选中该标签页，不是自动启动服务面 ——
 * 服务面仍要用户点「开启」并走决策①的首次确认。把"默认开启"实现成自动起服务
 * 会是行为变更（静默对局域网开放），本项目明确不做。
 */
export const REMOTE_CONTROL_DEFAULT_TAB: RemoteControlPanelTab = "web";

export const REMOTE_CONTROL_PANEL_TABS_TEST_ID = "remote-control-tabs";
export const REMOTE_CONTROL_PANEL_TAB_WEB_TEST_ID = "remote-control-tab-web";
export const REMOTE_CONTROL_PANEL_TAB_IM_BOT_TEST_ID = "remote-control-tab-im-bot";
export const REMOTE_CONTROL_IM_BOT_TEST_ID = "remote-control-im-bot";
export const REMOTE_CONTROL_IM_BOT_BADGE_TEST_ID = "remote-control-im-bot-badge";
export const REMOTE_CONTROL_IM_BOT_NOTICE_TEST_ID = "remote-control-im-bot-notice";
export const REMOTE_CONTROL_IM_BOT_ENABLE_TEST_ID = "remote-control-im-bot-enable";
export const REMOTE_CONTROL_IM_BOT_CONFIRM_TEST_ID = "remote-control-im-bot-enable-confirm";
export const REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_TEST_ID = "remote-control-im-bot-restart-notice";

export interface RemoteControlImBotChannel {
  status: "disabled" | "enabled";
  managementOpen: boolean;
  onOpenManagement: () => void;
}

export const REMOTE_CONTROL_IM_BOT_REMINDER_MESSAGE_IDS = [
  "remotePanel.imBot.reminder.account",
  "remotePanel.imBot.reminder.thirdParty",
  "remotePanel.imBot.reminder.platformRecords",
] as const;

/** Web 服务在启动时决定是否开放 Webhook 入口，之后逐请求校验机器人和密钥。 */
export const REMOTE_CONTROL_IM_BOT_RESTART_NOTICE_MESSAGE_ID = "remotePanel.imBot.restartNotice";
