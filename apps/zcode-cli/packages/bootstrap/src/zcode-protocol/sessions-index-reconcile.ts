// Modified by ZCode: 对齐 82a618d4 v4-bridge 的可选持久终态，保留 CE 的身份与删除边界。
// sessions-index reconcile 的持久事实查询（V4 只读查询，绝不创建或恢复运行实例）。
//
// 为什么单独成模块：v4-bridge 的 `reconcileSessions` 钩子只是转调，真正的
// "按 workspaceId + sessionIds 查 store" 语义必须能被单测直接钉住——它的三个判据
// （workspace 归属、标题来源归一、缺失即 exists:false）错一个都会让桌面索引
// 静默删错行或写回错误标题。查询面只读存储元数据与活动事实，不激活 runtime。
import type { SessionId, SessionInfo, SessionStorePort } from "@zcode/contracts";
import type { ZCodeWorkspaceRef } from "@zcode/shared";
import {
  matchesSessionProject,
  protocolSessionProject,
  sameSessionBinding,
} from "../app/session-ownership.js";
import { resolveWorkspaceRefFromId } from "./workspace.js";
import type { SessionSummary, SessionsIndexReconcileResult } from "@zcode/shared/zcode-protocol-v4";

/** 持久化的标题来源归一：旧记录可能缺列或写成未知值，一律按 generated 处理。 */
export function normalizeStoredTitleSource(
  source: string | undefined,
): NonNullable<SessionSummary["titleSource"]> {
  if (source === "custom") return "custom";
  if (source === "default") return "default";
  return "generated";
}

/**
 * 按明确 ID 查询持久事实。
 *
 * 语义约束：
 * - snapshot 缺席不是删除：调用方只能拿这里的结果裁定，不能从"列表里没有"推断不存在。
 * - 身份和项目必须同时匹配；已知项目可显示失联的历史，但不因此允许删除。
 * - 归档行仍可按 ID 命中；软删除或清除凭据不是本次删除成功的证明。
 */
export async function reconcileStoredSessions(params: {
  store: Pick<SessionStorePort, "getSession" | "getSessionDeletionState">;
  workspaceId: string;
  sessionIds: readonly string[];
  checkDeletion?: boolean;
  env?: NodeJS.ProcessEnv;
  deletionPreflight?: (
    sessionId: string,
  ) => (project: ZCodeWorkspaceRef, session: SessionInfo) => boolean;
}): Promise<SessionsIndexReconcileResult> {
  const scope = protocolSessionProject(
    resolveWorkspaceRefFromId(params.workspaceId),
    undefined,
    params.env,
  );
  const sessions = await Promise.all(
    [...new Set(params.sessionIds)].map(async (sessionId) => {
      const allowsDeletion = params.checkDeletion
        ? params.deletionPreflight?.(sessionId)
        : undefined;
      const missing = { sessionId, exists: false as const, deleted: false as const };
      const project = await scope;
      if (!project) return missing;
      const session = await params.store.getSession(sessionId as SessionId);
      if (
        !session ||
        session.id !== sessionId ||
        !(await matchesSessionProject(session, project, params.env, true))
      ) {
        return missing;
      }
      const verified =
        params.checkDeletion &&
        (session.ownerProjectPath === undefined ||
          (await matchesSessionProject(session, project, params.env)));
      const state = await params.store.getSessionDeletionState?.(session.id, {
        skipActivity: !params.checkDeletion,
      });
      if (params.store.getSessionDeletionState && (!state || !sameSessionBinding(state, session)))
        return missing;
      const canDelete =
        verified &&
        state?.busy === false &&
        state.updatedAt === session.time.updated &&
        allowsDeletion?.(project, session) === true;
      return {
        ...(params.checkDeletion ? { canDelete } : {}),
        sessionId,
        exists: true as const,
        deleted: false,
        title: session.title,
        titleSource: normalizeStoredTitleSource(session.titleSource),
        createdAt: session.time.created,
        updatedAt: session.time.updated,
        ...(session.lastOutcome ? { lastOutcome: session.lastOutcome } : {}),
      };
    }),
  );
  return { sessions };
}
