import type {
  ListSessionsInput,
  SessionDeletionState,
  SessionId,
  SessionInfo,
  SessionStorePort,
  WorkspaceId,
} from "@zcode/contracts";
import { repairPersistedRemoteSessionPaths } from "@zcode/core";
import {
  parseRemoteWorkspaceIdentity,
  ZCODE_WORKSPACE_IDENTITY_ENV,
  ZCODE_WORKSPACE_PATH_ENV,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import { buildWorkspaceRef } from "../zcode-protocol/workspace.js";
import { managedSessionProject, managedSessionRoot } from "./session-worktree.js";

type Binding = Pick<SessionInfo, "workspaceID" | "directory" | "ownerProjectPath">;
type SessionReader = Pick<SessionStorePort, "getSession" | "getSessionDeletionState">;

/** 缺少请求工作区时只能信任进程启动参数，绝不能拿目标行自身的身份作凭据。 */
export function processSessionWorkspace(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): ZCodeWorkspaceRef {
  return buildWorkspaceRef({
    workspacePath: cwd,
    workspaceIdentity: env[ZCODE_WORKSPACE_IDENTITY_ENV],
  });
}

export async function resolveSessionProject(
  workspace: ZCodeWorkspaceRef,
  env?: NodeJS.ProcessEnv,
): Promise<ZCodeWorkspaceRef> {
  const { workspaceKey, workspacePath } = workspace;
  const identity = workspace.workspaceIdentity?.trim() || undefined;
  if (
    !workspacePath ||
    workspaceKey !== (identity ?? workspacePath) ||
    workspacePath.startsWith("remote:")
  ) {
    throw new Error("Invalid session workspace");
  }
  const project =
    (await managedSessionProject(workspacePath, managedSessionRoot(env))) ?? workspacePath;
  if (
    identity?.startsWith("remote:") &&
    parseRemoteWorkspaceIdentity(identity)?.workspacePath !== project
  ) {
    throw new Error("Session workspace identity does not match project");
  }
  if (project === workspacePath && identity === workspace.workspaceIdentity) return workspace;
  return {
    ...workspace,
    ...buildWorkspaceRef({ workspaceIdentity: identity, workspacePath: project }),
  };
}

/** Host 按工作区启动常驻进程；自定义命令的实际 cwd 可能只是启动器所在目录。 */
export function protocolWorkspace(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ZCodeWorkspaceRef {
  const identity = env[ZCODE_WORKSPACE_IDENTITY_ENV]?.trim();
  const remotePath = identity && parseRemoteWorkspaceIdentity(identity)?.workspacePath;
  return processSessionWorkspace(env[ZCODE_WORKSPACE_PATH_ENV] || remotePath || cwd, env);
}

export async function protocolSessionProject(
  workspace: ZCodeWorkspaceRef | undefined,
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ZCodeWorkspaceRef | null> {
  const bound = protocolWorkspace(cwd, env);
  if (!workspace) return resolveSessionProject(bound, env);
  const requested = await resolveSessionProject(workspace, env);
  // 旧本地嵌入端未声明专属工作区时，只信显式引用或启动 cwd；声明后不能串工作区。
  if (!env[ZCODE_WORKSPACE_PATH_ENV] && !bound.workspaceIdentity) return requested;
  if (sameProject(requested, bound)) return requested;
  return sameProject(requested, await resolveSessionProject(bound, env)) ? requested : null;
}

export function sameProject(left: ZCodeWorkspaceRef, right: ZCodeWorkspaceRef): boolean {
  return (
    left.workspaceKey === right.workspaceKey &&
    left.workspacePath === right.workspacePath &&
    left.workspaceKey === (left.workspaceIdentity?.trim() || left.workspacePath) &&
    right.workspaceKey === (right.workspaceIdentity?.trim() || right.workspacePath)
  );
}

export function matchesSessionIdentity(binding: Binding, project: ZCodeWorkspaceRef): boolean {
  return (
    (binding.workspaceID?.trim() || project.workspacePath) === project.workspaceKey &&
    (binding.ownerProjectPath === undefined || binding.ownerProjectPath === project.workspacePath)
  );
}

/** 归属已持久化时允许列出失联的历史；运行/删除和旧 NULL 行仍需当前工作树证明。 */
export async function matchesSessionProject(
  binding: Binding,
  project: ZCodeWorkspaceRef,
  env?: NodeJS.ProcessEnv,
  historyOnly = false,
): Promise<boolean> {
  if (!matchesSessionIdentity(binding, project)) return false;
  if (
    binding.directory === project.workspacePath ||
    (historyOnly && binding.ownerProjectPath !== undefined)
  ) {
    return true;
  }
  return (
    (await managedSessionProject(binding.directory, managedSessionRoot(env))) ===
    project.workspacePath
  );
}

/** 目录候选只取同一身份下的无归属旧行；先核实关联再交给 SQL，避免截断后漏掉历史。 */
export async function listProjectSessions(
  store: Pick<SessionStorePort, "listSessions" | "listLegacySessionDirectories">,
  project: ZCodeWorkspaceRef,
  env: NodeJS.ProcessEnv | undefined,
  options: Pick<ListSessionsInput, "limit" | "roots" | "taskTypes" | "includeArchived">,
): Promise<SessionInfo[]> {
  const ownerProjectPath = project.workspacePath;
  const workspaceID =
    project.workspaceKey === ownerProjectPath ? undefined : (project.workspaceKey as WorkspaceId);
  const candidates = await store.listLegacySessionDirectories?.(workspaceID, ownerProjectPath);
  const legacyDirectories: string[] = [];
  if (candidates?.length) {
    const root = managedSessionRoot(env);
    for (const directory of candidates) {
      if (
        directory !== ownerProjectPath &&
        (await managedSessionProject(directory, root)) === ownerProjectPath
      ) {
        legacyDirectories.push(directory);
      }
    }
  }
  const rows = await store.listSessions({
    ...options,
    workspaceID,
    ownerProjectPath,
    legacyDirectories,
  });
  // 旧嵌入端可能忽略新过滤参数，不能把它的未过滤结果直接发到客户端。
  return rows.filter(
    (session) =>
      matchesSessionIdentity(session, project) &&
      (session.ownerProjectPath !== undefined ||
        session.directory === ownerProjectPath ||
        legacyDirectories.includes(session.directory)),
  );
}

export function sameSessionBinding(state: SessionDeletionState, session: SessionInfo): boolean {
  return (
    state.status === "present" &&
    state.directory === session.directory &&
    state.workspaceID === session.workspaceID &&
    state.ownerProjectPath === session.ownerProjectPath
  );
}

/** 修复只发生在恢复入口。先核对原始元数据，修复后复核 CAS 的实际结果，再允许读取正文。 */
export async function readSessionForActivation(
  store: SessionStorePort,
  sessionId: SessionId,
  project: ZCodeWorkspaceRef,
  env: NodeJS.ProcessEnv | undefined,
  onPersistenceFailure: (error: unknown) => void,
  repairLegacy?: (stored: SessionInfo) => Promise<SessionInfo>,
): Promise<SessionInfo | null> {
  let session = await store.getSession(sessionId);
  if (!session) return null;
  const deny = () => new Error("Session workspace or execution directory is unavailable");
  if (store.getSessionDeletionState) {
    const state = await store.getSessionDeletionState(sessionId, { skipActivity: true });
    if (!state || !sameSessionBinding(state, session)) throw deny();
  }
  if (!session.workspaceID && !session.ownerProjectPath && repairLegacy) {
    session = await repairLegacy(session);
  }
  if (!matchesSessionIdentity(session, project)) throw deny();
  session = await repairPersistedRemoteSessionPaths(store, session, { onPersistenceFailure });
  if (session.id !== sessionId || !(await matchesSessionProject(session, project, env)))
    throw deny();
  return session;
}

/** 普通历史读取只依赖元数据；不修复身份，不激活 runtime，删除凭据优先于仍在库中的行。 */
export async function readProjectSession(
  store: SessionReader,
  sessionId: string,
  project: ZCodeWorkspaceRef,
  env?: NodeJS.ProcessEnv,
): Promise<SessionInfo | null> {
  const session = await store.getSession(sessionId as SessionId);
  if (
    !session ||
    session.id !== sessionId ||
    !(await matchesSessionProject(session, project, env, true))
  )
    return null;
  if (store.getSessionDeletionState) {
    const state = await store.getSessionDeletionState(session.id, { skipActivity: true });
    if (!state || !sameSessionBinding(state, session)) return null;
  }
  return session;
}
