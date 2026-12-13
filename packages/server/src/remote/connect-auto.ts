import type { IRemoteBackend } from "./backend.js";
import { connectRemote, type ConnectOptions, type RemoteConnection } from "./connect.js";
import { SSHAuthenticationError } from "./sshAuth.js";
import {
  DaemonAdmissionError,
  connectDaemonRemote,
  type DaemonCloseEvent,
  type DaemonConnectOptions,
  type DaemonConnectResult,
} from "./daemon/index.js";

/**
 * 传输选择：有可用常驻 daemon 就用它，否则完全保持现有 stdio 链路。
 *
 * 分发策略（Lead 决策 #1）：远端若已装可用的 `zcode-server`（`ZCODE_SERVER_BIN` →
 * `~/.zcode/server/bin/zcode-server` → PATH），走 daemon；否则零变化地走 stdio，
 * 并把「装上 server 后可得常驻会话」的原因（`daemonFallbackReason`）交给上层做能力提示。
 */
export type RemoteTransportKind = "stdio" | "daemon";

export interface ConnectRemoteAutoOptions extends ConnectOptions, DaemonConnectOptions {
  /** 关闭 daemon 探测（回滚开关 / 测试）。默认 auto。 */
  daemonTransport?: "auto" | "disabled";
  /** 测试注入：daemon 连接实现。 */
  connectDaemon?: typeof connectDaemonRemote;
  /** 测试注入：stdio 实现。 */
  connectStdio?: typeof connectRemote;
}

export async function connectRemoteAuto(
  backend: IRemoteBackend,
  options: ConnectRemoteAutoOptions = {},
): Promise<RemoteConnection> {
  const connectStdio = options.connectStdio ?? connectRemote;
  const fallback = async (
    code: RemoteConnection["daemonFallbackCode"],
    reason: string,
  ): Promise<RemoteConnection> => {
    options.signal?.throwIfAborted();
    if (code !== "transport-unsupported" && code !== "daemon-disabled") {
      // 回退原因仅存在于返回对象时，Host 的连接日志无法展示，stdio 部署失败还会覆盖升级提示。
      console.warn(`[remote-daemon] ${code}，使用 stdio：${reason}`);
    }
    const connection = await connectStdio(backend, options);
    return {
      ...connection,
      transport: "stdio",
      daemonFallbackReason: reason,
      daemonFallbackCode: code,
    };
  };

  if (options.daemonTransport === "disabled") {
    return fallback("daemon-disabled", "daemon transport disabled by caller");
  }
  if (!backend.openTcpipChannel) {
    // WSL/Docker 没有 direct-tcpip：本片常驻会话只覆盖 SSH，其余保持 stdio。
    return fallback("transport-unsupported", "remote transport does not support direct-tcpip");
  }

  // 初次探测与建连共用一次状态读取，避免重复执行 status 时读到不同的安装或端口。
  const connectDaemon = options.connectDaemon ?? connectDaemonRemote;
  const signal = options.signal;
  const abort = () => backend.dispose();
  if (signal?.aborted) {
    abort();
    signal.throwIfAborted();
  }
  signal?.addEventListener("abort", abort, { once: true });
  let result: DaemonConnectResult;
  try {
    result = await connectDaemon(backend, options);
  } catch (error) {
    // 取消不是握手失败，不能借回退重新启动远端进程。
    signal?.throwIfAborted();
    // stdio 与 daemon 共用 SSH 认证。首次连接尚未交给窗口，不能把认证拒绝
    // 当成 daemon 不可用再登录一次，也不能把失败的 backend 留给调用方回收。
    if (error instanceof SSHAuthenticationError) {
      backend.dispose();
      throw error;
    }
    // 首次握手失败时可使用 stdio；连接日志保留常驻服务的具体故障。
    // 注意：连接建立之后的 daemon 中断不走这里（那时 stdio 会另起一个 server，语义混乱），
    // 由 daemon 重连状态机处理（remoteDaemonReconnectController）。
    if (error instanceof DaemonAdmissionError) {
      return fallback("daemon-incompatible", error.message);
    }
    return fallback(
      "daemon-connect-failed",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  if (signal?.aborted) {
    if (result.available) result.connection.dispose();
    signal.throwIfAborted();
  }
  if (!result.available) {
    const code =
      result.kind === "not-installed"
        ? "daemon-not-installed"
        : result.kind === "start-failed"
          ? "daemon-start-failed"
          : result.kind === "incompatible"
            ? "daemon-incompatible"
            : result.kind === "unsupported"
              ? "transport-unsupported"
              : "daemon-unusable";
    return fallback(code, result.reason);
  }
  return result.connection;
}

export type { DaemonCloseEvent };
