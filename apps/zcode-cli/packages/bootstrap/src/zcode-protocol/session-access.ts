import type { SessionId, SessionInfo } from "@zcode/contracts";
import { zcodeProtocolErrorCodes, type ZCodeWorkspaceRef } from "@zcode/shared";
import {
  matchesSessionProject,
  protocolSessionProject,
  readProjectSession,
  sameProject,
} from "../app/session-ownership.js";
import {
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext as Context,
  type ZCodeProtocolSessionRecord as Record,
} from "./server-types.js";

export function sessionUnavailable(): ProtocolRequestError {
  return new ProtocolRequestError(
    zcodeProtocolErrorCodes.sessionUnavailable,
    "Session workspace is unavailable",
  );
}

export async function requestProject(
  context: Context,
  workspace?: ZCodeWorkspaceRef,
): Promise<ZCodeWorkspaceRef> {
  const project = await protocolSessionProject(workspace, context.deps.cwd, context.deps.env);
  if (!project) throw sessionUnavailable();
  return project;
}

/** 暖实例与 detached child 不能靠 ID 绕过冷恢复的归属校验。 */
export async function assertSessionAccess(
  context: Context,
  sessionId: string,
  workspace?: ZCodeWorkspaceRef,
): Promise<void> {
  const record = context.sessions.get(sessionId);
  const project = await requestProject(context, workspace);
  if (record && !sameProject(record.workspace, project)) throw sessionUnavailable();
  const store = context.deps.sessionStore;
  if (record && !record.app.runtime.isSessionPersisted()) {
    // 首发前的草稿没有行；删除凭据或同 ID 的旧行不能被内存实例遮住。
    if (await store?.getSessionDeletionState?.(sessionId as SessionId, { skipActivity: true })) {
      throw sessionUnavailable();
    }
  } else {
    const session =
      store && (await readProjectSession(store, sessionId, project, context.deps.env));
    if (!session || !(await matchesSessionProject(session, project, context.deps.env)))
      throw sessionUnavailable();
    if (record) {
      if ((record.executionDirectory ?? record.workspace.workspacePath) !== session.directory)
        throw sessionUnavailable();
    } else {
      const parent = session.parentID && context.sessions.get(session.parentID);
      if (!parent || !sameProject(parent.workspace, project)) throw sessionUnavailable();
    }
  }
  if (context.sessions.get(sessionId) !== record) throw sessionUnavailable();
}

/** 轮次、待处理交互、已接纳命令和协议收尾各有自己的 owner，不能只看 activeAbortController。 */
export function hasSessionActivity(
  context: Context,
  sessionId: string,
  commandId?: string,
): boolean {
  const record = context.sessions.get(sessionId);
  return Boolean(
    context.sessionTransitions?.has(sessionId) ||
    context.v4Gateway?.hasResidencyBlockingCommands(sessionId, commandId) ||
    context.v4Interactions.hasPendingForSession(sessionId) ||
    record?.activeAbortController ||
    (record?.residencyFinalizationCount ?? 0) > 0 ||
    record?.app.runtime.hasResidencyBlockingWork(),
  );
}

/** 读库、Git 核实或命令排队期间换代的实例不能沿用旧许可。 */
export function captureSessionGeneration(context: Context, sessionId: string): () => boolean {
  const observed = context.sessions.get(sessionId);
  const revision = observed?.stateRevision;
  const persistence = observed?.persistence;
  return () =>
    context.sessions.get(sessionId) === observed &&
    observed?.stateRevision === revision &&
    observed?.persistence === persistence;
}

export function deletionPreflight(context: Context, sessionId: string) {
  const unchanged = captureSessionGeneration(context, sessionId);
  return (project: ZCodeWorkspaceRef, session: SessionInfo): boolean => {
    if (!unchanged() || hasSessionActivity(context, sessionId)) return false;
    const live = context.sessions.get(sessionId);
    return (
      !live ||
      (sameProject(live.workspace, project) &&
        (live.executionDirectory ?? live.workspace.workspacePath) === session.directory &&
        live.persistence === "immediate" &&
        live.app.runtime.isSessionPersisted())
    );
  };
}

/** 预检不颁发租约。执行面必须在最后一次 await 之后同步核对记录、版本与活动，再摘除实例。 */
export async function closeOwnedSession(
  context: Context,
  record: Record,
  workspace?: ZCodeWorkspaceRef,
  commandId?: string,
): Promise<void> {
  const { sessionId } = record.app;
  const unchanged = captureSessionGeneration(context, sessionId);
  const project = await requestProject(context, workspace);
  if (!sameProject(record.workspace, project)) throw sessionUnavailable();
  const directory = record.executionDirectory ?? project.workspacePath;
  const store = context.deps.sessionStore;
  const state = await store?.getSessionDeletionState?.(sessionId);
  if (state) {
    if (
      state.status !== "present" ||
      state.busy !== false ||
      state.directory !== directory ||
      record.persistence !== "immediate" ||
      !record.app.runtime.isSessionPersisted() ||
      !(await matchesSessionProject(state, project, context.deps.env))
    ) {
      throw sessionUnavailable();
    }
    if (directory !== project.workspacePath) {
      // 工作树证明涉及异步 Git IO；返回后再核对持久状态，期间可能已经软删或变更。
      const fresh = await store?.getSessionDeletionState?.(sessionId);
      if (
        !fresh ||
        fresh.status !== "present" ||
        fresh.busy !== false ||
        fresh.updatedAt !== state.updatedAt ||
        fresh.directory !== directory ||
        fresh.workspaceID !== state.workspaceID ||
        fresh.ownerProjectPath !== state.ownerProjectPath
      )
        throw sessionUnavailable();
    }
  } else if (record.app.runtime.isSessionPersisted() || (store && !store.getSessionDeletionState)) {
    throw sessionUnavailable();
  }
  if (
    !unchanged() ||
    context.sessions.get(sessionId) !== record ||
    !sameProject(record.workspace, project) ||
    hasSessionActivity(context, sessionId, commandId)
  ) {
    throw new ProtocolRequestError(-32009, "Session changed or is busy");
  }
  // 先登记关闭，移除 publisher 时仍需要借 record 定位列表 topic；摘除后新请求只能等待关闭完成。
  const transitions = (context.sessionTransitions ??= new Map());
  const closing = Promise.withResolvers<void>();
  transitions.set(sessionId, closing.promise);
  try {
    record.unsubscribe?.();
    context.v4Gateway?.disposeSession(sessionId);
    context.sessions.delete(sessionId);
    await record.app.close?.();
    await record.eventStore.deleteSession(sessionId);
  } finally {
    transitions.delete(sessionId);
    closing.resolve();
  }
}
