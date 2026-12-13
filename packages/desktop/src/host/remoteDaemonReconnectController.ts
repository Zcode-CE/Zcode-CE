/** 只恢复同一常驻进程的连接。身份变化要求重建；断线重试不启动新服务，也不切回 stdio。 */

// 权威定义在 @zcode/shared：host 产生、main 转发、renderer 展示共用同一结构。
import type { RemoteDaemonIdentity, RemoteDaemonReconnectState } from "@zcode/shared";
export type { RemoteDaemonIdentity, RemoteDaemonReconnectState };

/** 一次重连尝试的结果。success 时带回新的 daemon 身份，用于判断「同一 daemon」还是「重启过」。 */
export type DaemonReconnectAttempt =
  | {
      ok: true;
      identity: RemoteDaemonIdentity;
      /** 还未交给 registry 时，取消、换代或身份不符都要释放候选。 */
      discard?: () => void;
    }
  | {
      ok: false;
      /** 与 daemon 传输的不可用分类对齐；not-installed/unsupported/incompatible 不重试。 */
      kind: "not-installed" | "unsupported" | "incompatible" | "start-failed" | "unusable";
      reason: string;
      coreLogPath?: string;
    };

export interface RemoteDaemonReconnectDeps<
  Result extends DaemonReconnectAttempt = DaemonReconnectAttempt,
> {
  /** 执行一次完整重连（probe → admission → ticket → ws）。失败要返回分类而不是抛错。 */
  reconnect: () => Promise<Result>;
  /**
   * 把重连后的新连接挂回窗口（registry 换 handle + renderer 端口换代）。
   * 成功才算 recovered；失败必须降级为 needs-rebuild（不谎报）。未提供视为不支持 re-attach。
   */
  reattach?: (
    candidate: Result & { ok: true },
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  onStateChange?: (state: RemoteDaemonReconnectState) => void;
  /** 重试上限，默认 4。 */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 注入以便测试不真等。 */
  sleep?: (ms: number) => Promise<void>;
}

export interface RemoteDaemonReconnectController {
  /** 触发一轮重连；previous 是断线前那条连接的身份。 */
  start(previous: RemoteDaemonIdentity, triggerReason: string): Promise<RemoteDaemonReconnectState>;
  /** 取消进行中的重连（窗口关闭/用户切换工作区时调用）。 */
  cancel(): void;
  /** 当前状态（测试与 UI 快照用）。 */
  current(): RemoteDaemonReconnectState | null;
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 8_000;

/** 这些失败重试也没有意义：不是瞬断，而是 daemon 不在/不兼容/起不来。 */
const NON_RETRYABLE: ReadonlySet<string> = new Set([
  "not-installed",
  "unsupported",
  "incompatible",
  "start-failed",
]);

function isReconnectCandidate(
  result: DaemonReconnectAttempt,
): result is Extract<DaemonReconnectAttempt, { ok: true }> {
  return result.ok;
}

function sameIdentity(previous: RemoteDaemonIdentity, next: RemoteDaemonIdentity): boolean {
  // Supervisor 重启后 generation 可重新从 1 开始；只比较代号会把新进程的空会话当成旧会话。
  if (previous.serverId !== next.serverId) return false;
  const hasGeneration = previous.generation !== undefined && next.generation !== undefined;
  const hasPid = previous.pid !== undefined && next.pid !== undefined;
  return (
    (hasGeneration || hasPid) &&
    (!hasGeneration || previous.generation === next.generation) &&
    (!hasPid || previous.pid === next.pid)
  );
}

function processIdentity({ generation, pid }: RemoteDaemonIdentity) {
  return {
    ...(generation !== undefined ? { generation } : {}),
    ...(pid !== undefined ? { pid } : {}),
  };
}

/** 指数退避：base, base*2, base*4 … 截断到 maxDelayMs。 */
export function reconnectDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const raw = baseDelayMs * 2 ** Math.max(attempt - 1, 0);
  return Math.min(raw, maxDelayMs);
}

export function createRemoteDaemonReconnectController<Result extends DaemonReconnectAttempt>(
  deps: RemoteDaemonReconnectDeps<Result>,
): RemoteDaemonReconnectController {
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(1, deps.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // 单个布尔值会被下一次 start 重置，旧连接/旧端口的迟到结果就能覆盖新一轮。
  let round = 0;
  const cancelled = { kind: "disconnected", reason: "重连已取消" } as const;
  let state: RemoteDaemonReconnectState | null = null;

  const emit = (next: RemoteDaemonReconnectState): RemoteDaemonReconnectState => {
    state = next;
    deps.onStateChange?.(next);
    return next;
  };

  return {
    async start(previous, triggerReason) {
      const current = ++round;
      let lastReason = triggerReason;
      let lastCoreLogPath: string | undefined = previous.coreLogPath;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        // 第一次立即尝试（断线瞬间隧道抖动通常直接成功），之后按指数退避。
        // nextDelayMs 报的是「本次尝试之前等了多久」，UI 直接展示即可。
        const nextDelayMs =
          attempt === 1 ? 0 : reconnectDelayMs(attempt - 1, baseDelayMs, maxDelayMs);
        emit({
          kind: "reconnecting",
          attempt,
          maxAttempts,
          nextDelayMs,
          reason: lastReason,
        });
        if (nextDelayMs > 0) await sleep(nextDelayMs);
        if (current !== round) return cancelled;
        const result = await deps.reconnect();
        if (current !== round) {
          if (result.ok) result.discard?.();
          return cancelled;
        }
        if (isReconnectCandidate(result)) {
          const identity = result.identity;
          const coreLogPath = identity.coreLogPath ?? previous.coreLogPath;
          let reason: string | undefined;
          if (!sameIdentity(previous, identity)) {
            result.discard?.();
            reason = "无法确认仍是同一 daemon 进程，请重新加载工作区";
          } else if (deps.reattach) {
            emit({ kind: "reattaching", reason: "re-attaching new connection to window" });
            if (current !== round) {
              result.discard?.();
              return cancelled;
            }
            // 自此候选的释放责任交给接管方。旧 ACK 不得再关闭下一轮已经换上的连接。
            const reattached = await deps.reattach(result);
            if (current !== round) return cancelled;
            if (!reattached.ok) reason = "重连成功但无法接回窗口：" + reattached.reason;
          }
          if (reason) {
            return emit({
              kind: "needs-rebuild",
              reason,
              previous: processIdentity(previous),
              current: processIdentity(identity),
              identity,
              ...(coreLogPath ? { coreLogPath } : {}),
            });
          }
          return emit({
            kind: "recovered",
            identity: coreLogPath ? { ...identity, coreLogPath } : identity,
          });
        }
        lastReason = result.reason;
        lastCoreLogPath = result.coreLogPath ?? lastCoreLogPath;
        if (NON_RETRYABLE.has(result.kind)) {
          return emit({
            kind: "disconnected",
            reason: result.reason,
            ...(lastCoreLogPath ? { coreLogPath: lastCoreLogPath } : {}),
          });
        }
      }
      return emit({
        kind: "disconnected",
        reason: lastReason,
        ...(lastCoreLogPath ? { coreLogPath: lastCoreLogPath } : {}),
      });
    },
    cancel() {
      round++;
      if (state?.kind === "reconnecting" || state?.kind === "reattaching") state = cancelled;
    },
    current() {
      return state;
    },
  };
}
