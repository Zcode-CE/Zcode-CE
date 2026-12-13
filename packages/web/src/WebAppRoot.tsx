import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { connectViaWebSocket } from "@zcode/client";
import { AppErrorBoundary, Root, ZCodeIntlProvider } from "@zcode/ui";
import type { IPlatformService } from "@zcode/shared";
import { ConnectionStatusOverlay } from "./ConnectionStatusOverlay.js";
import { createConnectionSupervisor, type ConnectionPhase } from "./connectionRecovery.js";
import { createAuthorizationProbeController } from "./authorizationProbeController.js";
import { classifyServerInfoProbe } from "./authProbe.js";

const AUTHORIZATION_PROBE_TIMEOUT_MS = 5_000;

async function probeServerAuthorization(): Promise<"authorized" | "unauthorized" | "unreachable"> {
  try {
    const response = await fetch("/api/server-info", {
      cache: "no-store",
      signal: AbortSignal.timeout(AUTHORIZATION_PROBE_TIMEOUT_MS),
    });
    return classifyServerInfoProbe({ status: response.status });
  } catch {
    return "unreachable";
  }
}

/** 一次成功连接得到的服务集（由 client 包的连接函数决定，避免为取类型而多引一个包）。 */
type WebServices = Awaited<ReturnType<typeof connectViaWebSocket>>;

export interface WebAppRootBootstrap {
  wsUrl: string;
  initialWorkspaceAbsPath?: string;
  initialWorkspaceIdentity?: string;
  initialWorkspaceViewOnly?: boolean;
  workspaceSessionServerId?: string;
  initialTaskId?: string;
  restoreSession?: boolean;
  allowOpenWorkspace?: boolean;
}

/** 新连接重新挂载 Root，按 web-remote-replayable 语义拉取快照。 */
export function WebAppRoot({
  bootstrap,
  platform,
}: {
  bootstrap: WebAppRootBootstrap;
  platform: IPlatformService;
}) {
  const [session, setSession] = useState<{ services: WebServices; generation: number } | null>(
    null,
  );
  const [connection, setConnection] = useState<{ phase: ConnectionPhase; attempt: number }>({
    phase: "connecting",
    attempt: 0,
  });
  const generationRef = useRef(0);
  /** 授权问题（401/403）单独成一个状态：它既不是"断线"也不该被无限重试。 */
  const [unauthorized, setUnauthorized] = useState(false);
  const supervisor = useMemo(() => {
    const created = createConnectionSupervisor<WebServices>({
      connect: async () => {
        const services = await connectViaWebSocket(bootstrap.wsUrl, {
          onClose: ({ code }) => created.notifyClosed(code),
        });
        // SDK 为每个通道建代理，但 Web 服务不注册桌面窗口控制器。
        return { ...services, windowControllerService: undefined };
      },
      onSession: (services) => {
        generationRef.current += 1;
        setSession({ services, generation: generationRef.current });
      },
      onPhase: (phase, info) => {
        if (phase === "disconnected") setSession(null);
        setConnection({ phase, attempt: info.attempt });
      },
    });
    return created;
  }, [bootstrap.wsUrl]);

  useEffect(() => {
    supervisor.start();
    return () => supervisor.stop();
  }, [supervisor]);

  const authorizationProbe = useMemo(
    () =>
      createAuthorizationProbeController({
        probe: probeServerAuthorization,
        onUnauthorized: () => {
          supervisor.stop();
          setSession(null);
          setUnauthorized(true);
        },
      }),
    [supervisor],
  );

  useEffect(() => {
    authorizationProbe.notifyConnectionState(connection.phase, connection.attempt);
  }, [authorizationProbe, connection.attempt, connection.phase]);

  /** 用户点「重试」：先探一次授权；仍未授权就保持未授权态（不再无限重连），否则恢复连接。 */
  const retry = useCallback(() => {
    void (async () => {
      const outcome = await probeServerAuthorization();
      if (outcome === "unauthorized") {
        setSession(null);
        setUnauthorized(true);
        return;
      }
      setUnauthorized(false);
      // 重新开始授权判定：否则控制器仍处于「已定案」状态，后续断线会跳过探测。
      authorizationProbe.reset();
      supervisor.retryNow();
    })();
  }, [authorizationProbe, supervisor]);

  return (
    <>
      <ConnectionStatusOverlay
        phase={unauthorized ? "unauthorized" : connection.phase}
        attempt={connection.attempt}
        onRetry={retry}
      />
      {/* 未授权时不渲染任何应用内容（此时 session 可能是失效 cookie 留下的陈旧连接）：
          授权问题必须显式、且不得继续展示会话内容。见 docs/development/web-remote-control.md。 */}
      {session && !unauthorized ? (
        <AppErrorBoundary key={session.generation}>
          <ZCodeIntlProvider
            settingService={session.services.settingService}
            broadcastService={session.services.broadcastService}
          >
            <Root
              key={session.generation}
              services={session.services}
              platform={platform}
              initialWorkspaceAbsPath={bootstrap.initialWorkspaceAbsPath}
              initialWorkspaceIdentity={bootstrap.initialWorkspaceIdentity}
              initialWorkspaceViewOnly={bootstrap.initialWorkspaceViewOnly}
              workspaceSessionServerId={bootstrap.workspaceSessionServerId}
              initialTaskId={bootstrap.initialTaskId}
              restoreSession={bootstrap.restoreSession}
              allowOpenWorkspace={bootstrap.allowOpenWorkspace}
              preferDirectoryBrowser
              supportsEmbeddedBrowser={false}
              allowRemoteWorkspace={false}
            />
          </ZCodeIntlProvider>
        </AppErrorBoundary>
      ) : null}
    </>
  );
}
