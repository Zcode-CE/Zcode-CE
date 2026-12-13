import { randomUUID } from "node:crypto";
import type {
  Logger,
  McpCallToolOptions,
  McpCallToolRequest,
  McpConnectOptions,
  McpConnectionSnapshot,
  McpPort,
  McpServerConfig,
  McpServerStatus,
  McpToolCallResult,
  McpToolDescriptor,
} from "@zcode/contracts";
import type { McpTelemetryTracker } from "./telemetry.js";
import { waitForMcpConnection } from "./timeout.js";

const DEFAULT_IDLE_GRACE_MS = 30_000;

interface CreateMcpAdapterForPoolInput {
  connectionContext: McpConnectionContext;
  config: McpServerConfig;
  serverName: string;
  workingDirectory?: string;
}

export interface McpConnectionContext {
  mcpConnectionId: string;
  mcpIsolation: "session" | "workspace";
  sessionId?: string;
  workspaceKey?: string;
}

export interface McpConnectionPoolOptions {
  createAdapter(input: CreateMcpAdapterForPoolInput): McpPort;
  idleGraceMs?: number;
  logger?: Logger;
  telemetry?: McpTelemetryTracker;
}

export interface McpConnectionPool {
  acquireLease(options?: { leaseId?: string; sessionId?: string }): McpPort;
  close(): Promise<void>;
  stats(): { activeConnections: number; pendingCloseConnections: number };
}

interface PoolEntry {
  adapter: McpPort;
  closeTimer?: ReturnType<typeof setTimeout>;
  connectionContext: McpConnectionContext;
  connecting?: Promise<McpServerStatus>;
  controller: AbortController;
  key: string;
  refs: number;
  serverName: string;
}

interface LeaseBinding {
  entry: PoolEntry;
  controller: AbortController;
  signal: AbortSignal;
}

export function createMcpConnectionPool(options: McpConnectionPoolOptions): McpConnectionPool {
  const entries = new Map<string, PoolEntry>();
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS;
  const logger = options.logger?.child({ module: "adapters.mcp.pool" });
  let closed = false;
  let leaseSequence = 0;

  const closing = new Set<Promise<void>>();
  const closeEntry = (entry: PoolEntry): Promise<void> => {
    clearTimeout(entry.closeTimer);
    entries.delete(entry.key);
    entry.controller.abort(new Error("MCP connection closed"));
    // 租约释放后 entry 已从池中移除；运行时退出仍要等待已经开始的实际回收。
    const cleanup = dispose(entry).finally(() => closing.delete(cleanup));
    closing.add(cleanup);
    return cleanup;
  };

  const dispose = async (entry: PoolEntry): Promise<void> => {
    const startedAt = Date.now();
    try {
      await entry.adapter.close();
      logger?.info("MCP pooled connection closed", {
        ...entry.connectionContext,
        durationMs: Date.now() - startedAt,
        event: "mcp.pool.connection.closed",
        mcpServerName: entry.serverName,
        status: "completed",
      });
    } catch (error) {
      logger?.warn("MCP pooled connection close failed", {
        ...entry.connectionContext,
        error: error instanceof Error ? error.message : String(error),
        event: "mcp.pool.connection.close.failed",
        mcpServerName: entry.serverName,
      });
    } finally {
      options.telemetry?.unregisterConnection({
        connectionId: entry.connectionContext.mcpConnectionId,
      });
    }
  };

  // 只合并进行中的握手和探测。已完成的 promise 不是连接状态：服务可能已退出，失败也可以重试。
  const connectEntry = async (
    entry: PoolEntry,
    config: McpServerConfig,
    options: McpConnectOptions,
    created: boolean,
  ): Promise<McpServerStatus> => {
    const { adapter, serverName, controller } = entry;
    if (!created) {
      const current = (await adapter.status())[serverName];
      if (current && current.status !== "failed" && current.status !== "disconnected") {
        if (current.status !== "connected" || !options.revalidate || !adapter.pingServer)
          return current;
        if (await adapter.pingServer(serverName)) return current;
      }
      // 探测返回时最后一个租约可能已释放。空闲宽限期只保留已有连接，不新建连接。
      controller.signal.throwIfAborted();
      if (!entry.refs) throw new Error("MCP connection released");
      logger?.warn("MCP pooled connection is stale; reconnecting", {
        ...entry.connectionContext,
        event: "mcp.pool.connection.stale",
        mcpConnectionState: current?.status ?? "unknown",
        mcpServerName: serverName,
        status: "started",
      });
    }
    // 实际连接由池控制，单个等待者取消或预算耗尽不能撤销其他会话的握手。
    return adapter.connectServer(serverName, config, {
      ...options,
      oauthAuthorizationTimeoutMs: undefined,
      signal: controller.signal,
    });
  };

  const acquireLease = (leaseOptions: { leaseId?: string; sessionId?: string } = {}): McpPort => {
    if (closed) throw new Error("MCP connection pool is closed");
    const leaseId = `${++leaseSequence}:${leaseOptions.leaseId ?? "lease"}`;
    const sessionId = leaseOptions.sessionId?.trim() || undefined;
    const leased = new Map<string, LeaseBinding>();
    const configuredServers = new Map<string, McpServerConfig>();
    let leaseClose: Promise<void> | undefined;
    let sessionStartupReported = false;

    const assertOpen = () => {
      if (closed || leaseClose) throw new Error("MCP session lease is closed");
    };

    const release = (serverName: string, allowGrace = false): Promise<void> | undefined => {
      const binding = leased.get(serverName);
      if (!binding) return;
      leased.delete(serverName);
      const { entry, controller } = binding;
      controller.abort(new Error("MCP lease released"));
      if (entry.controller.signal.aborted) return;
      entry.refs--;
      options.telemetry?.releaseOwner({
        connectionId: entry.connectionContext.mcpConnectionId,
        ownerId: leaseId,
      });
      logger?.info("MCP connection lease released", {
        ...entry.connectionContext,
        event: "mcp.pool.lease.released",
        mcpLeaseId: leaseId,
        mcpServerName: serverName,
        refCount: entry.refs,
        ...(sessionId ? { sessionId } : {}),
      });
      if (entry.refs) return;
      if (!allowGrace || idleGraceMs <= 0) return closeEntry(entry);
      entry.closeTimer = setTimeout(() => {
        if (!entry.refs) void closeEntry(entry);
      }, idleGraceMs);
      entry.closeTimer.unref?.();
    };

    const acquire = async (
      serverName: string,
      config: McpServerConfig,
      connectOptions: McpConnectOptions = {},
    ): Promise<McpServerStatus> => {
      assertOpen();
      connectOptions.signal?.throwIfAborted();
      const key = connectionKey({ config, connectOptions, leaseId, serverName });
      let binding = leased.get(serverName);
      let entry = entries.get(key);
      const created = !entry;
      if (!entry) {
        // 过去 pool、adapter 和 stdio PID 的日志彼此没有稳定关联键，无法从一个
        // session 追到实际 MCP 子进程。连接上下文在 entry 创建时固定，后续 lease 共用同一 ID。
        const connectionContext = createConnectionContext({
          config,
          connectOptions,
          sessionId,
        });
        options.telemetry?.registerConnection({
          connectionId: connectionContext.mcpConnectionId,
          isolation: connectionContext.mcpIsolation,
          serverName,
          // 遥测的连接来源只有 custom/plugin/builtin 三档；用户级与工作区声明都按 custom 上报。
          ...(config.source
            ? {
                source:
                  config.source.kind === "user" || config.source.kind === "workspace"
                    ? "custom"
                    : config.source.kind,
              }
            : {}),
        });
        const adapter = options.createAdapter({
          connectionContext,
          config,
          serverName,
          workingDirectory: connectOptions.workingDirectory,
        });
        entry = {
          adapter,
          connectionContext,
          controller: new AbortController(),
          key,
          refs: 0,
          serverName,
        };
        entries.set(key, entry);
        logger?.info("MCP pooled connection created", {
          ...connectionContext,
          event: "mcp.pool.connection.created",
          mcpServerName: serverName,
          transport: config.type,
        });
      }
      // 探测前提交双方的引用；否则关闭看不到尚未完成 revalidate 的租约，迟到结果又会把它挂回池中。
      if (binding?.entry !== entry) {
        if (binding) void release(serverName);
        clearTimeout(entry.closeTimer);
        entry.closeTimer = undefined;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, entry.controller.signal]);
        binding = { entry, controller, signal };
        leased.set(serverName, binding);
        entry.refs++;
        options.telemetry?.acquireOwner({
          connectionId: entry.connectionContext.mcpConnectionId,
          ownerId: leaseId,
          ...(sessionId ? { sessionId } : {}),
        });
        logger?.info("MCP connection lease acquired", {
          ...entry.connectionContext,
          event: "mcp.pool.lease.acquired",
          mcpLeaseId: leaseId,
          mcpServerName: serverName,
          refCount: entry.refs,
          ...(sessionId ? { sessionId } : {}),
        });
      }
      const signal = connectOptions.signal
        ? AbortSignal.any([binding.signal, connectOptions.signal])
        : binding.signal;
      entry.connecting ??= connectEntry(entry, config, connectOptions, created).finally(() => {
        entry.connecting = undefined;
      });
      return waitForMcpConnection(entry.connecting, { ...connectOptions, signal }, async () => {
        const status = (await entry.adapter.status())[serverName];
        if (!status) throw new Error("MCP connection released");
        return status;
      });
    };

    const snapshot = async (): Promise<McpConnectionSnapshot> => {
      const statuses: Record<string, McpServerStatus> = {};
      const tools: McpToolDescriptor[] = [];
      if (closed || leaseClose) return { statuses, tools };
      for (const [serverName, { entry, signal }] of leased) {
        const [live, descriptors] = await Promise.all([
          entry.adapter.status(),
          entry.adapter.listTools(),
        ]);
        if (signal.aborted) continue;
        const status = live[serverName];
        if (status) statuses[serverName] = status;
        tools.push(...descriptors);
      }
      if (sessionId && !sessionStartupReported) {
        sessionStartupReported = true;
        const enabledServers = [...configuredServers].filter(
          ([, config]) => config.enabled !== false,
        );
        const connectedCount = enabledServers.filter(
          ([serverName]) => statuses[serverName]?.status === "connected",
        ).length;
        options.telemetry?.recordSessionStartup({
          configuredCount: enabledServers.length,
          connectedCount,
          failedCount: enabledServers.length - connectedCount,
          processCount: enabledServers.filter(
            ([serverName, config]) =>
              config.type === "stdio" && statuses[serverName]?.status === "connected",
          ).length,
          sessionId,
        });
      }
      return { statuses, tools };
    };

    return {
      async callTool(
        request: McpCallToolRequest,
        callOptions?: McpCallToolOptions,
      ): Promise<McpToolCallResult> {
        assertOpen();
        const binding = leased.get(request.serverName);
        if (!binding)
          throw new Error(`MCP server is not leased by this session: ${request.serverName}`);
        const signal = callOptions?.signal
          ? AbortSignal.any([binding.signal, callOptions.signal])
          : binding.signal;
        return binding.entry.adapter.callTool(request, { ...callOptions, signal });
      },
      close(): Promise<void> {
        return (leaseClose ??= Promise.all(
          Array.from(leased, ([name, { entry }]) =>
            release(name, entry.connectionContext.mcpIsolation === "workspace"),
          ),
        ).then(() => undefined));
      },
      async connectConfiguredServers(
        servers: Record<string, McpServerConfig>,
        connectOptions: McpConnectOptions = {},
      ): Promise<McpConnectionSnapshot> {
        assertOpen();
        connectOptions.signal?.throwIfAborted();
        configuredServers.clear();
        for (const [serverName, config] of Object.entries(servers)) {
          configuredServers.set(serverName, config);
        }
        for (const serverName of leased.keys()) {
          // 工作区声明在普通服务器之后逐个重验，短暂离开清单时保留复用宽限期。
          if (!configuredServers.has(serverName)) void release(serverName, true);
        }
        await Promise.all(
          Object.entries(servers).map(([serverName, config]) =>
            acquire(serverName, config, connectOptions),
          ),
        );
        const result = await snapshot();
        assertOpen();
        connectOptions.signal?.throwIfAborted();
        return result;
      },
      async connectServer(
        serverName: string,
        config: McpServerConfig,
        connectOptions: McpConnectOptions = {},
      ): Promise<McpServerStatus> {
        return await acquire(serverName, config, connectOptions);
      },
      async disconnectServer(serverName: string): Promise<McpServerStatus | undefined> {
        const binding = leased.get(serverName);
        if (!binding || closed) return undefined;
        // 在首次 await 前解绑，否则状态读取完成后可能释放同名的新连接。
        const [statuses] = await Promise.all([binding.entry.adapter.status(), release(serverName)]);
        const status = statuses[serverName];
        return status
          ? {
              ...status,
              // 该租约已解绑，不能让设置页继续提供旧授权入口。
              authorization: undefined,
              status: "disconnected",
              toolCount: 0,
              updatedAt: new Date().toISOString(),
            }
          : undefined;
      },
      async listTools(): Promise<McpToolDescriptor[]> {
        return (await snapshot()).tools;
      },
      async pingServer(serverName: string, pingOptions?: { timeoutMs?: number }): Promise<boolean> {
        const binding = leased.get(serverName);
        if (!binding || binding.signal.aborted) return false;
        const alive = await binding.entry.adapter.pingServer?.(serverName, pingOptions);
        return !binding.signal.aborted && (alive ?? true);
      },
      async status(): Promise<Record<string, McpServerStatus>> {
        return (await snapshot()).statuses;
      },
    };
  };

  return {
    acquireLease,
    async close(): Promise<void> {
      closed = true;
      for (const entry of entries.values()) void closeEntry(entry);
      await Promise.all(closing);
    },
    stats() {
      return {
        activeConnections: entries.size,
        pendingCloseConnections: [...entries.values()].filter((entry) => !entry.refs).length,
      };
    },
  };
}

function createConnectionContext(input: {
  config: McpServerConfig;
  connectOptions: McpConnectOptions;
  sessionId?: string;
}): McpConnectionContext {
  const mcpIsolation = input.config.isolation === "workspace" ? "workspace" : "session";
  const workspaceKey = resolveWorkspaceKey(input.connectOptions);
  return {
    mcpConnectionId: randomUUID(),
    mcpIsolation,
    ...(workspaceKey ? { workspaceKey } : {}),
    ...(mcpIsolation === "session" && input.sessionId ? { sessionId: input.sessionId } : {}),
  };
}

function resolveWorkspaceKey(connectOptions: McpConnectOptions): string | undefined {
  return (
    connectOptions.workspaceIdentity?.trim() || connectOptions.workingDirectory?.trim() || undefined
  );
}

function connectionKey(input: {
  config: McpServerConfig;
  connectOptions: McpConnectOptions;
  leaseId: string;
  serverName: string;
}): string {
  // 默认 session isolation；只有明确声明 workspace 的无状态 server 才允许跨 session 复用。
  const scope =
    input.config.isolation === "workspace"
      ? (resolveWorkspaceKey(input.connectOptions) ?? "")
      : input.leaseId;
  return [input.serverName, scope, stableStringify(input.config)].join("\u0000");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .toSorted()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
