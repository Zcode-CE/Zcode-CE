import { useEffect, useState } from "react";
import { buildUnauthorizedMessage } from "./authProbe.js";

import type { ConnectionPhase } from "./connectionRecovery.js";

export type ConnectionOverlayPhase = ConnectionPhase | "unauthorized";

export function ConnectionStatusOverlay({
  phase,
  attempt,
  onRetry,
}: {
  phase: ConnectionOverlayPhase;
  attempt: number;
  onRetry: () => void;
}) {
  const [isChinese, setIsChinese] = useState(false);
  useEffect(() => {
    setIsChinese(/^zh\b/i.test(globalThis.navigator?.language ?? ""));
  }, []);

  if (phase === "connected") {
    return null;
  }

  const unauthorized = phase === "unauthorized";
  const failed = phase === "failed";
  const disconnected = phase === "disconnected";
  const title = unauthorized
    ? isChinese
      ? "未授权：这台服务器需要访问令牌"
      : "Unauthorized: this server requires an access token"
    : disconnected
      ? isChinese
        ? "远控面板已断开此连接"
        : "Disconnected by the remote control panel"
      : failed
        ? isChinese
          ? "无法连接服务器"
          : "Cannot reach the server"
        : isChinese
          ? "连接已中断，正在重连"
          : "Connection lost, reconnecting";
  const detail = unauthorized
    ? buildUnauthorizedMessage(isChinese, globalThis.location?.origin ?? "")
    : disconnected
      ? isChinese
        ? "自动重连已停止。"
        : "Automatic reconnection has stopped."
      : failed
        ? isChinese
          ? "自动重连已停止。请确认服务仍在运行，然后重试。"
          : "Automatic reconnection stopped. Check that the server is still running, then retry."
        : isChinese
          ? "正在尝试第 " + (attempt + 1) + " 次。恢复后本页会自动继续，无需刷新。"
          : "Attempt " +
            (attempt + 1) +
            " in progress. This page resumes automatically once the connection is back.";

  return (
    // 断线时覆盖整个视口，避免用户操作仍在屏幕上的失效工作台。
    <div
      data-testid="web-connection-overlay"
      data-connection-phase={phase}
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 2147483000,
        background: "rgb(0 0 0 / 0.35)",
      }}
    >
      <div
        style={{
          display: "flex",
          // 窄屏（390）下标题与详情必须能换行：并排时标题被挤成两行、详情只剩一条缝。
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "center",
          columnGap: "0.75rem",
          rowGap: "0.35rem",
          padding: "0.6rem 1rem",
          background: unauthorized
            ? "rgb(120 53 15 / 0.95)"
            : failed
              ? "rgb(127 29 29 / 0.95)"
              : "rgb(23 23 23 / 0.92)",
          color: "#fafafa",
          fontSize: "13px",
          lineHeight: 1.4,
          boxShadow: "0 1px 0 rgb(255 255 255 / 0.08)",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: "0.5rem",
            height: "0.5rem",
            borderRadius: "9999px",
            background: unauthorized ? "#fcd34d" : failed ? "#fca5a5" : "#fbbf24",
          }}
        />
        <span style={{ fontWeight: 500 }}>{title}</span>
        <span style={{ opacity: 0.85 }}>{detail}</span>
        {unauthorized || failed || disconnected ? (
          <button
            type="button"
            data-testid="web-connection-retry"
            onClick={onRetry}
            style={{
              marginLeft: "0.25rem",
              border: "1px solid rgb(255 255 255 / 0.35)",
              borderRadius: "0.375rem",
              background: "transparent",
              color: "inherit",
              fontSize: "12px",
              padding: "0.2rem 0.6rem",
              cursor: "pointer",
            }}
          >
            {disconnected ? (isChinese ? "重新连接" : "Reconnect") : isChinese ? "重试" : "Retry"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
