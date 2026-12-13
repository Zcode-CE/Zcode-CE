import { CoreErrorType, createCoreError, type SessionInfo } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { repairPersistedRemoteSessionPaths } from "./persisted-remote-session-path-repair.js";

/** 首次启动的目录不会跟着 Bash cd 漂移。协议原始路径还保留本地 key 的末尾斜杠。 */
export function sessionDirectory(runtime: AgentRuntimeInternal): string {
  return runtime.config.workspacePath ?? runtime.config.workingDirectory ?? runtime.workspaceRoot;
}

export function sessionProject(runtime: AgentRuntimeInternal): string {
  return runtime.config.ownerProjectPath ?? sessionDirectory(runtime);
}

/** 子运行时和独立 CLI 也会直接恢复/分叉；不能只依赖协议层的检查。 */
export async function readRuntimeSession(
  runtime: AgentRuntimeInternal,
  onRepairFailure?: (error: unknown) => void,
): Promise<SessionInfo | null> {
  const store = runtime.sessionStore;
  if (!store) return null;
  const { sessionId, config } = runtime;
  const project = sessionProject(runtime);
  const identity =
    (config.workspaceIdentity ?? config.memory?.workspaceIdentity)?.trim() || project;
  const deny = () =>
    createCoreError(CoreErrorType.SessionCorrupted, "Session workspace is unavailable", {
      context: { sessionId },
      recoverable: true,
    });
  const inProject = (session: SessionInfo) =>
    session.id === sessionId &&
    (session.workspaceID?.trim() || project) === identity &&
    (session.ownerProjectPath === undefined || session.ownerProjectPath === project);
  const stored = await store.getSession(sessionId);
  if (store.getSessionDeletionState) {
    const state = await store.getSessionDeletionState(sessionId, { skipActivity: true });
    // 删除凭据不是「会话被清理」：workflow actor 不得按 SessionNotFound 新建同 ID。
    if (
      state
        ? state.status !== "present" ||
          !stored ||
          state.directory !== stored.directory ||
          state.workspaceID !== stored.workspaceID ||
          state.ownerProjectPath !== stored.ownerProjectPath
        : stored !== null
    )
      throw deny();
  }
  if (!stored) return null;
  if (!inProject(stored)) throw deny();
  const session = onRepairFailure
    ? await repairPersistedRemoteSessionPaths(store, stored, {
        onPersistenceFailure: onRepairFailure,
      })
    : stored;
  if (
    !inProject(session) ||
    session.directory !== sessionDirectory(runtime) ||
    (session.directory !== project &&
      !(await config.verifySessionDirectory?.(session.directory, project)))
  )
    throw deny();
  return session;
}
