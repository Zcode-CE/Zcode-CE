import type { IZCodeAgentService } from "#src/zcode-agent/zcodeAgent.js";
import type { ZCodeTaskIndexSyncer } from "#src/zcode-agent/zcodeTaskIndexSyncer.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  createSessionTraceId,
  resolveWorkspaceKey,
  type ZCodeSessionApiRetryStatus,
  type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import type {
  IZCodeSessionService,
  ZCodeSessionCreateParams,
  ZCodeSessionReadParams,
  ZCodeSessionResumeParams,
  ZCodeSessionWorkspaceTarget,
} from "#src/zcode-session/zcodeSession.js";
import { formatModelPickerValue } from "#src/zcode-agent/zcodeConfigOptions.js";
import { appendWorkspaceToFilesystemMcpServers } from "#src/session/mcpWorkspaceScope.js";
import { repairEmptyImportedClaudeSessionSnapshot } from "#src/zcode-session/importedClaudeSessionRepair.js";
import type { CuaProductMcpServerResolver } from "#src/cua-permission-broker/index.js";

const logger = createServiceLogger("zcode-session-service");

interface CreateZCodeSessionServiceOptions {
  agentService: IZCodeAgentService;
  taskIndexSyncer?: ZCodeTaskIndexSyncer;
  cuaProductMcpServerResolver?: CuaProductMcpServerResolver;
}

function sessionKey(workspace: ZCodeSessionWorkspaceTarget, sessionId: string): string {
  return `${resolveWorkspaceKey(workspace)}\0${sessionId}`;
}

function thoughtLevelValues(options: readonly unknown[] | undefined): string[] {
  // 旧快照只存名称，新快照存带 value 的选项。
  const values: string[] = [];
  for (const option of options ?? []) {
    const value = typeof option === "object" && option && "value" in option ? option.value : option;
    if (typeof value !== "string") continue;
    const name = value.trim();
    if (name) values.push(name);
  }
  return values;
}

function snapshotDiagnostics({ session, runtime, messages }: ZCodeSessionStateSnapshot) {
  return {
    activeTurnId: runtime.activeTurnId ?? null,
    eventSeq: runtime.eventSeq,
    messageCount: messages?.length ?? 0,
    pendingRequestCount: runtime.pendingRequestIds?.length ?? 0,
    sessionStatus: session.status,
    stateRevision: runtime.stateRevision,
  };
}

export function createZCodeSessionService({
  agentService,
  taskIndexSyncer,
  cuaProductMcpServerResolver,
}: CreateZCodeSessionServiceOptions): IZCodeSessionService {
  const deferredDrafts = new Set<string>();
  const lastRetry = new Map<string, ZCodeSessionApiRetryStatus | null>();

  // 状态来自协议快照。缺省延用最近一次明确值，显式 null 与终态均清除重试提示。
  function withApiRetryRuntime(snapshot: ZCodeSessionStateSnapshot): ZCodeSessionStateSnapshot {
    const { session, runtime } = snapshot;
    if (!session?.sessionId || !session.workspace?.workspacePath) return snapshot;
    const key = sessionKey(session.workspace, session.sessionId);
    if (runtime?.apiRetry !== undefined) {
      lastRetry.set(key, runtime.apiRetry);
      return snapshot;
    }
    if (session.status === "completed" || session.status === "error") lastRetry.set(key, null);
    const apiRetry = lastRetry.get(key);
    return apiRetry === undefined ? snapshot : { ...snapshot, runtime: { ...runtime, apiRetry } };
  }

  async function broadcastSnapshot(
    snapshot: ZCodeSessionStateSnapshot,
    tag: string,
    options: Parameters<ZCodeTaskIndexSyncer["syncSnapshotAndBroadcast"]>[1],
  ): Promise<void> {
    if (!taskIndexSyncer) return;
    try {
      logger.debug(
        undefined,
        `[list-refresh-trace] broadcastSnapshot tag=${tag} taskId=${snapshot.session.sessionId}`,
      );
      await taskIndexSyncer.syncSnapshotAndBroadcast(snapshot, options);
    } catch (error) {
      logger.warn(
        undefined,
        `[zcode-session-service] ${tag} syncSnapshotAndBroadcast 失败 taskId=${snapshot.session.sessionId}`,
        error,
      );
    }
  }

  async function repairEmptyImportedClaudeSession(
    snapshot: ZCodeSessionStateSnapshot,
    params: ZCodeSessionResumeParams | ZCodeSessionReadParams,
  ): Promise<ZCodeSessionStateSnapshot> {
    return withApiRetryRuntime(
      await repairEmptyImportedClaudeSessionSnapshot({
        agentService,
        snapshot,
        target: params,
      }),
    );
  }

  async function withResolvedMcpServers<
    T extends ZCodeSessionCreateParams | ZCodeSessionResumeParams,
  >(params: T): Promise<T> {
    const mcpServers = appendWorkspaceToFilesystemMcpServers(
      params.mcpServers,
      params.workspacePath,
    );
    const resolvedMcpServers = cuaProductMcpServerResolver
      ? await cuaProductMcpServerResolver.resolveMcpServers(mcpServers, {
          workspacePath: params.workspacePath,
        })
      : mcpServers;
    if (resolvedMcpServers === params.mcpServers) {
      return params;
    }
    // 工作目录授权和 CUA 连接信息只传给本次运行，不回写跨工作区的 MCP 设置。
    return { ...params, mcpServers: resolvedMcpServers };
  }

  return {
    async initializeWorkspace(params) {
      const result = await agentService.initialize(params);
      // v4 命令可绕过会话服务创建任务，预热成功后就要开始摄入索引。
      if (result.available) taskIndexSyncer?.ensureWorkspaceSubscription(params);
      return result;
    },

    getWorkspaceRuntimeIdentity(params) {
      return agentService.getWorkspaceRuntimeIdentity(params);
    },

    readWorkspacePresentation(params) {
      return agentService.readWorkspacePresentation(params);
    },

    async createSession(params) {
      const startedAt = Date.now();
      const sessionTraceId = params.sessionTraceId ?? createSessionTraceId();
      const agentParams = await withResolvedMcpServers({ ...params, sessionTraceId });
      logger.info(sessionTraceId, "[zcode-session-service] createSession 分配 session trace", {
        persistence: agentParams.persistence,
        workspaceIdentity: agentParams.workspaceIdentity,
        workspacePath: agentParams.workspacePath,
      });
      const snapshot = await agentService.createSession(agentParams);
      logger.info(sessionTraceId, "[zcode-session-service] createSession agent 返回", {
        durationMs: Date.now() - startedAt,
        mcpServerCount: agentParams.mcpServers?.length ?? 0,
        persistence: agentParams.persistence,
        snapshotTraceId: snapshot.session.traceId ?? null,
        sessionId: snapshot.session.sessionId,
        workspaceIdentity: agentParams.workspaceIdentity,
        workspacePath: agentParams.workspacePath,
      });
      const { workspace, sessionId } = snapshot.session;
      if (agentParams.persistence === "deferred") {
        // 未首发的草稿只存在于 runtime；包括后续切模型都不能在任务列表创建空行。
        const workspaceIdentity = workspace.workspaceIdentity ?? agentParams.workspaceIdentity;
        deferredDrafts.add(
          sessionKey({ workspacePath: workspace.workspacePath, workspaceIdentity }, sessionId),
        );
        return snapshot;
      }
      if (sessionId) taskIndexSyncer?.ensureWorkspaceSubscription(workspace);
      const snapshotWithRuntime = withApiRetryRuntime(snapshot);
      const broadcastStartedAt = Date.now();
      await broadcastSnapshot(snapshotWithRuntime, "createSession", {
        moveGroupedTaskToTop: true,
        broadcastReason: "task_meta_changed",
      });
      logger.info(sessionTraceId, "[zcode-session-service] createSession task index 同步完成", {
        broadcastDurationMs: Date.now() - broadcastStartedAt,
        durationMs: Date.now() - startedAt,
        sessionId: snapshot.session.sessionId,
        workspaceIdentity: params.workspaceIdentity,
        workspacePath: params.workspacePath,
      });
      return snapshotWithRuntime;
    },

    async resumeSession(params) {
      const startedAt = Date.now();
      const { broadcastSnapshot: shouldBroadcastSnapshot = true, ...resumeParams } = params;
      const agentParams = await withResolvedMcpServers(resumeParams);
      let snapshot = await repairEmptyImportedClaudeSession(
        withApiRetryRuntime(await agentService.resumeSession(agentParams)),
        agentParams,
      );
      const { workspacePath, workspaceIdentity, sessionId } = agentParams;
      const target = { workspacePath, workspaceIdentity, sessionId };
      let thoughtLevelOverride = agentParams.thoughtLevel?.trim();
      if (thoughtLevelOverride && snapshot.settings.thoughtLevel.current !== thoughtLevelOverride) {
        const level = snapshot.settings.thoughtLevel;
        // 旧任务可能来自另一模型。禁用或明确不支持的值不可重放；未列出选项时允许重放。
        const values = level.enabled ? thoughtLevelValues(level.available) : [];
        const trace = {
          ...target,
          workspaceIdentity: workspaceIdentity ?? null,
          snapshotThoughtLevel: level.current ?? null,
          requestedThoughtLevel: thoughtLevelOverride,
        };
        if (!level.enabled || (values.length > 0 && !values.includes(thoughtLevelOverride))) {
          logger.warn(
            undefined,
            "[zcode-session-service] resumeSession 跳过不支持的 task 思考强度",
            {
              ...trace,
              availableThoughtLevels: values,
            },
          );
          thoughtLevelOverride = undefined;
        } else {
          logger.info(undefined, "[zcode-session-service] resumeSession 重放 task 思考强度", trace);
          snapshot = await repairEmptyImportedClaudeSession(
            withApiRetryRuntime(
              await agentService.setThoughtLevel({ ...target, thoughtLevel: thoughtLevelOverride }),
            ),
            agentParams,
          );
        }
      }
      const agentDurationMs = Date.now() - startedAt;
      if (sessionId) taskIndexSyncer?.ensureWorkspaceSubscription(agentParams);
      const broadcastStartedAt = Date.now();
      const modelOverride = agentParams.model
        ? formatModelPickerValue(agentParams.model)
        : undefined;
      if (shouldBroadcastSnapshot) {
        // 恢复不改变分组和归档归属，只通知状态变化。
        await broadcastSnapshot(snapshot, "resumeSession", {
          ...(modelOverride ? { modelOverride } : {}),
          ...(thoughtLevelOverride ? { thoughtLevelOverride } : {}),
          broadcastReason: "task_status_changed",
        });
      } else if (modelOverride) {
        await taskIndexSyncer?.syncTaskModel(target, modelOverride);
      }
      logger.info(undefined, "[zcode-session-service] resumeSession 历史恢复完成", {
        agentDurationMs,
        broadcastDurationMs: shouldBroadcastSnapshot ? Date.now() - broadcastStartedAt : 0,
        broadcastSnapshot: shouldBroadcastSnapshot,
        durationMs: Date.now() - startedAt,
        mcpServerCount: agentParams.mcpServers?.length ?? 0,
        sessionId: agentParams.sessionId,
        snapshot: snapshotDiagnostics(snapshot),
        workspaceIdentity: agentParams.workspaceIdentity ?? null,
        workspacePath: agentParams.workspacePath,
      });
      return snapshot;
    },

    listSessions(params) {
      return agentService.listSessions(params);
    },

    async readSession(params) {
      const startedAt = Date.now();
      const snapshot = await repairEmptyImportedClaudeSession(
        withApiRetryRuntime(await agentService.readSession(params)),
        params,
      );
      logger.info(undefined, "[zcode-session-service] readSession 历史快照读取完成", {
        deliveryKind: params.deliveryKind,
        durationMs: Date.now() - startedAt,
        messageLimit: params.messageLimit ?? null,
        sessionId: params.sessionId,
        snapshot: snapshotDiagnostics(snapshot),
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
      return snapshot;
    },

    readSessionMessages(params) {
      return agentService.readSessionMessages(params);
    },

    readSessionEvents(params) {
      return agentService.readSessionEvents(params);
    },

    async promoteDeferredDraftSession(params) {
      if (!deferredDrafts.delete(sessionKey(params, params.sessionId))) return;
      if (params.sessionId) taskIndexSyncer?.ensureWorkspaceSubscription(params);
      logger.info(undefined, "[zcode-session-service] deferred draft session 已提升为 task", {
        sessionId: params.sessionId,
        workspaceIdentity: params.workspaceIdentity ?? null,
        workspacePath: params.workspacePath,
      });
    },

    closeSession(params) {
      deferredDrafts.delete(sessionKey(params, params.sessionId));
      return agentService.closeSession(params).then(() => undefined);
    },

    async closeDeferredDraftSession(params) {
      try {
        const closed = await agentService.closeSession({
          ...params,
          expectedPersistence: "deferred",
        });
        if (closed) {
          deferredDrafts.delete(sessionKey(params, params.sessionId));
        }
        return closed;
      } catch (error) {
        // 旧 Agent 会拒绝 expectedPersistence。安全降级是保留旧 session 并创建新草稿，
        // 不能回退到无条件 close，否则可能关闭刚被其他客户端提升的 active task。
        logger.warn(
          undefined,
          "[zcode-session-service] 条件关闭 deferred draft 失败，保留旧 session",
          {
            error: error instanceof Error ? error.message : String(error),
            sessionId: params.sessionId,
            workspaceIdentity: params.workspaceIdentity ?? null,
            workspacePath: params.workspacePath,
          },
        );
        return false;
      }
    },

    async setModel(params) {
      const isDraft = deferredDrafts.has(sessionKey(params, params.sessionId));
      if (!isDraft && params.sessionId) taskIndexSyncer?.ensureWorkspaceSubscription(params);
      const snapshot = withApiRetryRuntime(await agentService.setModel(params));
      if (isDraft) return snapshot;
      await broadcastSnapshot(snapshot, "setModel", {
        modelOverride: formatModelPickerValue(params.model),
        broadcastReason: "task_model_changed",
      });
      return snapshot;
    },

    async setThoughtLevel(params) {
      return withApiRetryRuntime(await agentService.setThoughtLevel(params));
    },

    async setMode(params) {
      return withApiRetryRuntime(await agentService.setMode(params));
    },
  };
}
