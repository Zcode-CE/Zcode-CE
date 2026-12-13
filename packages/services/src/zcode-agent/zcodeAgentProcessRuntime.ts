// Modified by ZCode: 从进程管理器提取单个子进程的 stdio、进程树回收和退出诊断。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { ZCODE_AGENT_PROVIDER } from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { shouldSpawnInDetachedProcessGroup } from "../process/processTreeTerminator.js";
import type { RuntimeProcessLifecycleReporter } from "../process/runtimeProcessLifecycle.js";
import { createAgentStderrTail } from "./agentStderrCollector.js";
import type { ZCodeAgentWorkspaceRuntimeIdentity } from "./zcodeAgent.js";
import type {
  AgentWorkspace,
  ZCodeAgentProcessManagerOptions,
  PreparedAgentCommand,
} from "./zcodeAgentProcessCommand.js";
import { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import { ZCodeStdioTransport } from "./zcodeStdioTransport.js";

const logger = createServiceLogger("zcode-agent");

export type AgentProcessCleanupReason =
  | "idle-timeout"
  | "manager-dispose"
  | "protocol-close"
  | "request-timeout"
  | "workspace-dispose";

export interface AgentRuntimeIdentity extends ZCodeAgentWorkspaceRuntimeIdentity {
  /** 进程泳道标识；chat 主泳道缺省为空。 */
  lane?: string;
}

/** 进程管理器按工作区查找和等待回收时引用同一个对象，旧代退出也只读取这个对象。 */
export interface ManagedAgentProcess {
  readonly client: ZCodeProtocolClient;
  readonly child: ChildProcessWithoutNullStreams;
  readonly runtimeIdentity: AgentRuntimeIdentity;
  readonly workspace: AgentWorkspace;
  available: boolean;
  firstCleanupReason?: AgentProcessCleanupReason;
  cleanupPromise?: Promise<void>;
  idleTimer?: NodeJS.Timeout;
}

function reportLifecycle(
  reporter: RuntimeProcessLifecycleReporter | undefined,
  callback: (reporter: RuntimeProcessLifecycleReporter) => void,
): void {
  if (!reporter) return;
  try {
    callback(reporter);
  } catch (error) {
    // 进程登记是旁路观测，临时失败不得阻断启动或回收。
    logger.warn(undefined, "ZCode agent process lifecycle reporter failed", error);
  }
}

export function spawnAgentProcess(params: {
  command: PreparedAgentCommand;
  options: ZCodeAgentProcessManagerOptions;
  workspace: AgentWorkspace;
  workspaceKey: string;
  generation: number;
  startStartedAt: number;
  onSpawn: (managed: ManagedAgentProcess) => void;
}): ManagedAgentProcess {
  const { command, workspace, workspaceKey, generation, startStartedAt, onSpawn } = params;
  const { lane, requestTimeoutMs, processLifecycleReporter } = params.options;
  const spawnRequestedAt = Date.now();
  const child = spawn(command.command, command.args, {
    cwd: command.cwd,
    env: command.env,
    // POSIX 独立进程组覆盖 wrapper 及 MCP 后代；Windows 保持非 detached，交给 taskkill /T。
    detached: shouldSpawnInDetachedProcessGroup(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const startedAt = Date.now();
  const { pid } = child;
  const stderrTail = createAgentStderrTail((line) => logger.debug(undefined, line));
  const transport = new ZCodeStdioTransport(child, {
    onStderrLine: stderrTail.append,
    // 树快照依靠创建时间排除复用 PID。异常 root exit 后仍按本次 spawn 拥有的 PGID 回收同组后代。
    ownedProcessStartedAtMs: spawnRequestedAt,
    ...(process.platform !== "win32" && pid ? { ownedProcessGroupId: pid } : {}),
  });
  const client = new ZCodeProtocolClient(transport, {
    requireStorageStartup: command.supportsStorageStartup,
    requestTimeoutMs,
  });
  const identity = `${workspaceKey}:${generation}:${pid ?? "unknown"}${lane ? `:${lane}` : ""}`;
  const managed: ManagedAgentProcess = {
    child,
    client,
    workspace,
    available: false,
    runtimeIdentity: {
      generation,
      identity,
      workspaceKey,
      ...(typeof pid === "number" ? { processId: pid } : {}),
      ...(lane ? { lane } : {}),
    },
  };
  child.once("spawn", () => {
    onSpawn(managed);
    if (typeof pid === "number") {
      reportLifecycle(processLifecycleReporter, (reporter) =>
        reporter.onSpawn({
          pid,
          provider: ZCODE_AGENT_PROVIDER,
          workspacePath: workspace.workspacePath,
          startedAt,
        }),
      );
    }
    logger.info(undefined, "ZCode agent process started", {
      workspaceKey,
      command: command.command,
      cwd: command.cwd,
      pid,
      durationMs: Date.now() - startStartedAt,
    });
  });
  child.once("error", (error: NodeJS.ErrnoException) => {
    // spawn 失败的 error.stack 可能含命令参数；没有真实 exit 时也不伪造退出报告。
    logger.error(undefined, "ZCode agent process error", {
      workspaceKey,
      pid,
      runtimeIdentity: identity,
      errorName: error.name,
      errorCode: error.code,
    });
  });
  child.once("exit", async (code, signal) => {
    // 协议故障后 Host 也可能发 SIGTERM；不能把最终信号或后来 app quit 当成首次回收原因。
    const terminationReason = managed.firstCleanupReason;
    const terminationKind =
      !terminationReason || terminationReason === "protocol-close"
        ? "unexpected"
        : terminationReason === "request-timeout"
          ? "watchdog_recycle"
          : "expected";
    // 协议已立即失效，但 exit 先于 stderr EOF；只用旧代闭包收齐最后诊断。
    await transport.waitForStderrDrain();
    const exitContext = {
      workspaceKey,
      pid,
      runtimeIdentity: identity,
      code,
      signal,
      terminationKind,
      terminationReason,
    };
    if (terminationKind === "unexpected") {
      logger.error(undefined, "ZCode agent process exited unexpectedly", {
        ...exitContext,
        stderr: stderrTail.snapshot(),
      });
    } else {
      logger.info(undefined, "ZCode agent process exited", exitContext);
    }
    if (typeof pid === "number") {
      reportLifecycle(processLifecycleReporter, (reporter) => reporter.onExit({ pid }));
    }
  });
  return managed;
}

export async function cleanupAgentProcess(
  managed: ManagedAgentProcess,
  reason: AgentProcessCleanupReason,
): Promise<void> {
  const context = {
    workspaceKey: managed.runtimeIdentity.workspaceKey,
    pid: managed.child.pid,
    runtimeIdentity: managed.runtimeIdentity.identity,
  };
  let stage: string = reason;
  try {
    await managed.client.disposeAndWait();
  } catch (firstError) {
    // Windows 进程表或 exit 事件可能短暂落后。沿用 transport 的原快照重试一次，只有最终残留才报错。
    const retryScope = reason.replace("-", " ");
    const code = (firstError as NodeJS.ErrnoException)?.code;
    logger.warn(undefined, `ZCode agent process cleanup retrying during ${retryScope}`, {
      ...context,
      cleanupStage: reason,
      errorName: firstError instanceof Error ? firstError.name || "Error" : "UnknownError",
      ...(typeof code === "string" ? { errorCode: code } : {}),
      error: firstError,
    });
    if (reason !== "protocol-close" && reason !== "request-timeout") stage = `${reason}-retry`;
    try {
      await managed.client.disposeAndWait();
    } catch (error) {
      logger.error(undefined, "ZCode agent process cleanup failed", {
        ...context,
        reason: stage,
        retryScope,
        error,
      });
      throw error;
    }
  }
  logger.info(undefined, "ZCode agent process cleanup completed", { ...context, reason: stage });
}
