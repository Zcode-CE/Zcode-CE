// Modified by ZCode: 由同一管理器按工作区接纳启动、发布运行代并回收在管进程。
import { Emitter } from "@zcode/rpc";
import { resolveWorkspaceKey } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ZCodeAgentStorageStartupSnapshot } from "./zcodeAgent.js";
import {
  type AgentWorkspace,
  type ZCodeAgentProcessManagerOptions,
  prepareAgentCommand,
  resolveAgentCommand,
} from "./zcodeAgentProcessCommand.js";
import {
  type AgentProcessCleanupReason,
  type AgentRuntimeIdentity,
  type ManagedAgentProcess,
  cleanupAgentProcess,
  spawnAgentProcess,
} from "./zcodeAgentProcessRuntime.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";

export {
  type ZCodeAgentCommand,
  type ZCodeAgentCommandResolverContext,
  type ZCodeAgentCommandResolver,
  type ZCodeAgentProcessManagerOptions,
  resolveDefaultZCodeAgentCommand,
} from "./zcodeAgentProcessCommand.js";

const logger = createServiceLogger("zcode-agent");

interface AgentStart {
  controller: AbortController;
  promise: Promise<ZCodeProtocolClient>;
}

interface ZCodeAgentRuntimeRestartedEvent {
  workspaceKey: string;
  runtimeIdentity: AgentRuntimeIdentity;
}

export interface ZCodeAgentRuntimeLifecycleEvent
  extends AgentWorkspace, ZCodeAgentRuntimeRestartedEvent {
  state: "available" | "unavailable";
}

interface ManagedProcessInfo extends AgentWorkspace {
  pid: number;
  lane?: string;
  client: ZCodeProtocolClient;
}

function storageSnapshot(managed: ManagedAgentProcess): ZCodeAgentStorageStartupSnapshot {
  return {
    generation: managed.runtimeIdentity.generation,
    state: managed.client.storageStartup.snapshot ?? null,
  };
}

export class ZCodeAgentProcessManager {
  private readonly options: ZCodeAgentProcessManagerOptions;
  private readonly starting = new Map<string, AgentStart>();
  private readonly generations = new Map<string, number>();
  private readonly active = new Map<string, ManagedAgentProcess>();
  // 旧代从 active 撤销后可能还有 MCP 后代。进程树回收成功才释放同一对象的所有权。
  private readonly owned = new Set<ManagedAgentProcess>();
  private disposed = false;

  private readonly storageStartupEmitter = new Emitter<{
    workspaceKey: string;
    snapshot: ZCodeAgentStorageStartupSnapshot;
  }>();
  private readonly runtimeRestartedEmitter = new Emitter<ZCodeAgentRuntimeRestartedEvent>();
  private readonly runtimeLifecycleEmitter = new Emitter<ZCodeAgentRuntimeLifecycleEvent>();
  readonly onStorageStartupChanged = this.storageStartupEmitter.event;
  /** v4 订阅活在 CLI 进程内存中；进程换代后必须重新订阅。 */
  readonly onRuntimeRestarted = this.runtimeRestartedEmitter.event;
  /** 真实 spawn 后 available，该代被撤销后 unavailable。 */
  readonly onRuntimeLifecycle = this.runtimeLifecycleEmitter.event;

  constructor(options: ZCodeAgentProcessManagerOptions = {}) {
    this.options = {
      commandResolver: options.commandResolver,
      presentationSurface: options.presentationSurface,
      requestTimeoutMs: options.requestTimeoutMs,
      processLifecycleReporter: options.processLifecycleReporter,
      resolveSpawnEnv: options.resolveSpawnEnv,
      waitForSpawnAdmission: options.waitForSpawnAdmission,
      spawnFallbackCwd: options.spawnFallbackCwd,
      lane: options.lane?.trim() || undefined,
      idleTimeoutMs:
        options.idleTimeoutMs && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : undefined,
    };
  }

  private current(workspaceKey: string): ManagedAgentProcess | undefined {
    if (this.disposed) return;
    const managed = this.active.get(workspaceKey);
    if (!managed || managed.client.isDisposed) return;
    const { child } = managed;
    if (child.killed || child.pid == null || child.exitCode !== null || child.signalCode !== null)
      return;
    return managed;
  }

  /** 被动观察和身份查询只看已登记实例，既不等待启动也不发起启动。 */
  getExistingClient(params: AgentWorkspace): ZCodeProtocolClient | undefined {
    return this.current(resolveWorkspaceKey(params))?.client;
  }

  async getRuntimeIdentity(params: AgentWorkspace): Promise<AgentRuntimeIdentity> {
    const managed = this.current(resolveWorkspaceKey(params));
    if (!managed) throw new Error("ZCode agent runtime identity is unavailable.");
    return managed.runtimeIdentity;
  }

  getStorageStartupState(params: AgentWorkspace): ZCodeAgentStorageStartupSnapshot | null {
    const managed = this.current(resolveWorkspaceKey(params));
    return managed ? storageSnapshot(managed) : null;
  }

  listManagedProcesses(): ManagedProcessInfo[] {
    const result: ManagedProcessInfo[] = [];
    for (const workspaceKey of this.active.keys()) {
      const managed = this.current(workspaceKey);
      if (!managed) continue;
      const {
        workspace,
        client,
        child,
        runtimeIdentity: { lane },
      } = managed;
      result.push({ ...workspace, pid: child.pid!, client, ...(lane ? { lane } : {}) });
    }
    return result;
  }

  async canStart(
    params: AgentWorkspace,
  ): Promise<{ available: boolean; workspaceKey: string; reason?: string }> {
    const workspaceKey = resolveWorkspaceKey(params);
    try {
      const command = await resolveAgentCommand(this.options, params, workspaceKey);
      return command
        ? { available: true, workspaceKey }
        : {
            available: false,
            workspaceKey,
            reason: "ZCODE_AGENT_SERVER_COMMAND is not configured",
          };
    } catch (error) {
      return {
        available: false,
        workspaceKey,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getClient(params: AgentWorkspace): Promise<ZCodeProtocolClient> {
    const workspaceKey = resolveWorkspaceKey(params);
    const existing = this.current(workspaceKey);
    if (existing) return existing.client;
    const stale = this.active.get(workspaceKey);
    if (stale && !this.disposed) this.retire(stale, "protocol-close");
    if (this.disposed) throw new Error("ZCode agent process manager is disposed.");

    const pending = this.starting.get(workspaceKey);
    if (pending) return pending.promise;

    // warmup 与首个 UI 请求共享一次启动。先占位再调用外部 resolver，防止同步重入重复生成进程。
    const workspace = {
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    };
    const controller = new AbortController();
    const promise = Promise.resolve().then(() =>
      this.startClient(workspace, workspaceKey, controller.signal),
    );
    this.starting.set(workspaceKey, { controller, promise });
    try {
      return await promise;
    } finally {
      // 已取消的 hook 可以晚于重开完成，不能摘掉后来那次启动。
      if (this.starting.get(workspaceKey)?.promise === promise) this.starting.delete(workspaceKey);
    }
  }

  private async startClient(
    workspace: AgentWorkspace,
    workspaceKey: string,
    signal: AbortSignal,
  ): Promise<ZCodeProtocolClient> {
    const startStartedAt = Date.now();
    const command = await prepareAgentCommand(this.options, workspace, workspaceKey, signal);
    // 最后一次异步边界之后再检查。此后直到登记进程都不再让出事件循环。
    signal.throwIfAborted();
    const generation = (this.generations.get(workspaceKey) ?? 0) + 1;
    const managed = spawnAgentProcess({
      command,
      workspace,
      workspaceKey,
      generation,
      options: this.options,
      startStartedAt,
      onSpawn: (process) => this.publishAvailable(process),
    });
    this.generations.set(workspaceKey, generation);
    this.owned.add(managed);
    this.active.set(workspaceKey, managed);
    this.watchClient(managed);
    // 初始 storage 通知是同步回调，监听者可能已关闭了工作区。
    signal.throwIfAborted();
    return managed.client;
  }

  private publishAvailable(managed: ManagedAgentProcess): void {
    // Node 在返回 ChildProcess 后才报告 ENOENT。仅真实 spawn 能触发重订，否则失败启动会反复自激。
    const { workspace, runtimeIdentity } = managed;
    const { workspaceKey, generation } = runtimeIdentity;
    if (this.current(workspaceKey) !== managed) return;
    if (generation > 1) {
      this.runtimeRestartedEmitter.fire({ workspaceKey, runtimeIdentity });
      if (this.current(workspaceKey) !== managed) return;
    }
    managed.available = true;
    this.runtimeLifecycleEmitter.fire({
      ...workspace,
      workspaceKey,
      runtimeIdentity,
      state: "available",
    });
  }

  private watchClient(managed: ManagedAgentProcess): void {
    const { child, client, runtimeIdentity } = managed;
    const { workspaceKey } = runtimeIdentity;
    const onClosed = () => {
      if (this.active.get(workspaceKey) !== managed) return;
      logger.info(undefined, "ZCode agent protocol client closed", {
        workspaceKey,
        pid: child.pid,
        runtimeIdentity: runtimeIdentity.identity,
      });
      this.retire(managed, "protocol-close");
    };
    client.onClose(onClosed);
    // 调用方直接 dispose client 会先解绑 transport 事件；此时根进程退出仍须清掉该代及其后代。
    child.once("exit", onClosed);
    client.onRequestTimeout(({ method, requestId, timeoutMs }) => {
      if (this.active.get(workspaceKey) !== managed) return;
      const context = { workspaceKey, method, requestId, timeoutMs, pid: child.pid };
      if (method === "workspace/cancelGenerateText") {
        logger.warn(
          undefined,
          "ZCode agent cancel notification timed out; keeping client (best-effort control plane)",
          context,
        );
        return;
      }
      logger.warn(
        undefined,
        "ZCode agent request timed out; disposing stale protocol client",
        context,
      );
      this.retire(managed, "request-timeout");
    });
    if (this.options.idleTimeoutMs) {
      client.onPendingRequestsDrained(() => this.scheduleIdleReclaim(managed));
    }
    const publishStorage = () => {
      if (this.active.get(workspaceKey) !== managed) return;
      if (client.storageStartup.isWaiting) this.clearIdleTimer(managed);
      else if (
        client.storageStartup.snapshot?.phase === "ready" &&
        client.pendingOperationRequestCount === 0
      ) {
        this.scheduleIdleReclaim(managed);
      }
      this.storageStartupEmitter.fire({ workspaceKey, snapshot: storageSnapshot(managed) });
    };
    client.storageStartup.onDidChange(publishStorage);
    publishStorage();
  }

  private clearIdleTimer(managed: ManagedAgentProcess): void {
    if (!managed.idleTimer) return;
    clearTimeout(managed.idleTimer);
    delete managed.idleTimer;
  }

  private scheduleIdleReclaim(managed: ManagedAgentProcess): void {
    const { idleTimeoutMs } = this.options;
    const { client, child, runtimeIdentity } = managed;
    const { workspaceKey } = runtimeIdentity;
    if (!idleTimeoutMs || this.current(workspaceKey) !== managed) return;
    this.clearIdleTimer(managed);
    managed.idleTimer = setTimeout(() => {
      delete managed.idleTimer;
      if (this.current(workspaceKey) !== managed) return;
      // 旧启动请求可能先结清，再继续数据库准备；无在飞业务 RPC 不代表迁移空闲。
      if (client.pendingOperationRequestCount > 0 || client.storageStartup.isWaiting) return;
      logger.info(undefined, "ZCode agent process idle timeout; reclaiming", {
        workspaceKey,
        pid: child.pid,
        runtimeIdentity: runtimeIdentity.identity,
        idleTimeoutMs,
      });
      this.retire(managed, "idle-timeout");
    }, idleTimeoutMs);
    managed.idleTimer.unref?.();
  }

  private retire(
    managed: ManagedAgentProcess,
    reason: AgentProcessCleanupReason,
    synchronous = false,
  ): Promise<void> | undefined {
    const { workspace, runtimeIdentity } = managed;
    const { workspaceKey } = runtimeIdentity;
    const current = this.active.get(workspaceKey) === managed;
    if (current) this.active.delete(workspaceKey);
    this.clearIdleTimer(managed);
    managed.firstCleanupReason ??= reason;
    if (synchronous || managed.child.pid == null) {
      managed.client.dispose();
      if (managed.child.pid == null) this.owned.delete(managed);
    } else if (!managed.cleanupPromise) {
      // 共享包括重试在内的完整回收；协议断开或根进程退出都不代表整棵树已经退出。
      managed.cleanupPromise = cleanupAgentProcess(managed, reason);
      void managed.cleanupPromise.then(
        () => this.owned.delete(managed),
        () => {
          delete managed.cleanupPromise;
        },
      );
    }
    // 先撤销复用并登记回收，再允许监听者同步重开或重入全局关闭。
    if (current && managed.available) {
      managed.available = false;
      this.runtimeLifecycleEmitter.fire({
        ...workspace,
        workspaceKey,
        runtimeIdentity,
        state: "unavailable",
      });
    }
    return managed.cleanupPromise;
  }

  async disposeWorkspace(params: AgentWorkspace): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(params);
    const pending = this.starting.get(workspaceKey);
    if (pending) {
      // 不响应取消的准入钩子不能挡住重开；旧轮次由专属 signal 拦在 spawn 前。
      this.starting.delete(workspaceKey);
      pending.controller.abort(new Error("ZCode agent process start was cancelled."));
    }
    const managed = this.active.get(workspaceKey);
    if (managed) await this.retire(managed, "workspace-dispose");
  }

  private beginShutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.storageStartupEmitter.dispose();
    for (const { controller } of this.starting.values()) {
      controller.abort(new Error("ZCode agent process manager is disposed."));
    }
    this.starting.clear();
  }

  disposeAll(): void {
    if (this.disposed) return;
    this.beginShutdown();
    // Host 的 process.exit 回调没有下一轮事件循环，必须直接发信号；等待式关闭仍能接管在管进程。
    for (const managed of this.owned) this.retire(managed, "manager-dispose", true);
  }

  async disposeAllAndWait(): Promise<void> {
    this.beginShutdown();
    // 某一棵树回收失败时仍须等其它树完成，不能让 Host 提前退出，丢掉尚未执行的强杀兜底。
    const results = await Promise.allSettled(
      Array.from(this.owned, (managed) => this.retire(managed, "manager-dispose")),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}
