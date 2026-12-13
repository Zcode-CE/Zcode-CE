/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离会话恢复、Claude 历史修复和任务元数据投影。 */
import {
  createSessionTraceId,
  decodeCustomModelValue,
  deriveZCodeTaskStatusFromSessionSnapshot,
  generateTraceId,
  parseModelPickerValue as parseSharedModelSelection,
  resolveZCodeVisibleSessionTitle,
  ZCODE_AGENT_PROVIDER,
  type ModelSelection,
  type ZCodeAgentMcpServer,
  type ZCodeSessionStateSnapshot,
  type ZCodeTaskMeta,
} from "@zcode/shared";
import type { CuaProductMcpServerResolver } from "#src/cua-permission-broker/index.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  readLegacyImportedClaudeHistory,
  repairImportedClaudeSessionSnapshot,
} from "#src/session/claude-native/importedClaudeHistoryRepair.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import type { IZCodeAgentService } from "./zcodeAgent.js";
import { formatTaskMetaModelSelectionFromSnapshot } from "./zcodeConfigOptions.js";
import { taskKey, type TaskTarget } from "./zcodeTaskProjectionValues.js";
import { fromZCodeGoal } from "./zcodeTaskStateProjection.js";

const logger = createServiceLogger("zcode-task-service");

interface TaskOverlay {
  title?: string;
  unreadAt?: number;
}

interface ResumeTarget extends TaskTarget {
  model?: string;
  thoughtLevel?: string;
  mcpServers?: ZCodeAgentMcpServer[];
  toolDenylist?: string[];
}

type ResumeHintSource = "replayable_snapshot" | "resume_task";

export function isSessionMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bSession (not found|is not active):/i.test(message);
}

export function parseModelPickerValue(value: string): ModelSelection {
  // UI 的 custom:provider:model 是展示值；传给 CLI 前必须拆出 provider 和完整模型名。
  const custom = decodeCustomModelValue(value);
  return custom?.providerId && custom.modelName
    ? { providerId: custom.providerId, modelId: custom.modelName }
    : parseSharedModelSelection(value);
}

export function createTaskReplaySnapshots(
  agent: IZCodeAgentService,
  taskIndexRepo: TaskIndexRepo,
  mcpResolver: CuaProductMcpServerResolver | undefined,
) {
  const targets = new Map<string, TaskTarget>();
  const overlays = new Map<string, TaskOverlay>();

  function rememberTaskTarget(target: TaskTarget): void {
    // 订阅与恢复可以不带归属；只有索引能明确清除 cronAutomationId。它不决定当前轮工具权限。
    targets.set(target.taskId, {
      ...target,
      cronAutomationId: target.cronAutomationId ?? targets.get(target.taskId)?.cronAutomationId,
    });
  }

  function getTaskTarget(taskId: string): TaskTarget {
    const target = targets.get(taskId);
    if (!target) {
      throw Object.assign(new Error(`ZCode session target is not loaded: ${taskId}`), {
        code: "ZCODE_SESSION_TARGET_NOT_FOUND",
      });
    }
    return target;
  }

  function rememberIndexedTaskMeta(meta: ZCodeTaskMeta): ZCodeTaskMeta {
    targets.set(meta.taskId, {
      ...targets.get(meta.taskId),
      taskId: meta.taskId,
      workspacePath: meta.workspacePath,
      workspaceIdentity: meta.workspaceIdentity,
      cronAutomationId: meta.cronAutomationId,
    });
    return meta;
  }

  function snapshotToMeta(snapshot: ZCodeSessionStateSnapshot): ZCodeTaskMeta {
    const { session, projection } = snapshot;
    const { workspacePath, workspaceIdentity } = session.workspace;
    const target = { taskId: session.sessionId, workspacePath, workspaceIdentity };
    rememberTaskTarget(target);
    const overlay = overlays.get(taskKey(target));
    const { lastError } = projection;
    return {
      taskId: session.sessionId,
      traceId: session.traceId ?? generateTraceId(session.sessionId),
      title:
        overlay?.title ??
        resolveZCodeVisibleSessionTitle({
          title: session.title,
          messages: snapshot.messages,
          target: projection.target,
        }),
      workspacePath,
      workspaceIdentity,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      mode: session.mode,
      model: formatTaskMetaModelSelectionFromSnapshot(snapshot),
      thoughtLevel: snapshot.settings.thoughtLevel.current,
      provider: ZCODE_AGENT_PROVIDER,
      status: deriveZCodeTaskStatusFromSessionSnapshot(snapshot),
      lastError: lastError
        ? {
            code: lastError.code ?? lastError.type,
            ...(lastError.detail ? { detail: lastError.detail } : {}),
            ...(lastError.attribution ? { attribution: lastError.attribution } : {}),
            message: lastError.message,
          }
        : undefined,
      target: projection.target ? fromZCodeGoal(projection.target) : projection.target,
      unreadAt: overlay?.unreadAt,
    };
  }

  async function syncTaskIndexMeta(meta: ZCodeTaskMeta): Promise<ZCodeTaskMeta> {
    return rememberIndexedTaskMeta(await taskIndexRepo.syncTaskMeta({ meta }));
  }

  async function syncTaskIndexSnapshot(
    snapshot: ZCodeSessionStateSnapshot,
  ): Promise<ZCodeTaskMeta> {
    const meta = snapshotToMeta(snapshot);
    // 显式恢复只读 child 时不把它写进主任务索引。
    if (snapshot.session.sessionKind === "subagent_child") return meta;
    return syncTaskIndexMeta(meta);
  }

  function syncImportedSnapshot(snapshot: ZCodeSessionStateSnapshot): Promise<ZCodeTaskMeta> {
    return syncTaskIndexMeta({ ...snapshotToMeta(snapshot), migrationSource: "claudeCode" });
  }

  async function resolveProductMcpServers(servers: ZCodeAgentMcpServer[] | undefined) {
    if (!servers?.length) return undefined;
    return mcpResolver ? mcpResolver.resolveMcpServers(servers) : servers;
  }

  async function resumeSnapshot(target: ResumeTarget): Promise<ZCodeSessionStateSnapshot> {
    rememberTaskTarget(target);
    const thoughtLevel = target.thoughtLevel?.trim();
    const mcpServers = await resolveProductMcpServers(target.mcpServers);
    return agent.resumeSession({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      sessionId: target.taskId,
      model: target.model ? parseModelPickerValue(target.model) : undefined,
      ...(thoughtLevel ? { thoughtLevel } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(target.toolDenylist ? { toolDenylist: target.toolDenylist } : {}),
    });
  }

  async function readResumeHints(target: TaskTarget, reason: ResumeHintSource) {
    const meta = await taskIndexRepo.getTaskMeta(target).catch((error) => {
      logger.warn(undefined, "读取 task index resume hint 失败，继续不带历史配置恢复", {
        error: error instanceof Error ? error.message : String(error),
        reason,
        taskId: target.taskId,
        workspaceIdentity: target.workspaceIdentity ?? null,
        workspacePath: target.workspacePath,
      });
      return null;
    });
    const model = meta?.model?.trim() || undefined;
    const thoughtLevel = meta?.thoughtLevel?.trim() || undefined;
    if (model || thoughtLevel) {
      logger.info(undefined, "从 task index 回填 ZCode session resume 配置", {
        model: model ?? null,
        thoughtLevel: thoughtLevel ?? null,
        reason,
        taskId: target.taskId,
        workspaceIdentity: target.workspaceIdentity ?? null,
        workspacePath: target.workspacePath,
      });
    }
    return { model, thoughtLevel };
  }

  async function restoreMissingSession(target: ResumeTarget, error: unknown) {
    if (!isSessionMissingError(error)) throw error;
    // 仅有明确 Claude 导入来源的历史可升级为真实会话；其他缺失沿用 owner 的原始错误。
    const history = await readLegacyImportedClaudeHistory(target);
    if (!history) throw error;
    const mcpServers = await resolveProductMcpServers(target.mcpServers);
    return agent.createSession({
      workspacePath: target.workspacePath,
      workspaceIdentity: target.workspaceIdentity,
      sessionId: target.taskId,
      sessionTraceId: history.traceId ?? createSessionTraceId(),
      persistence: "immediate",
      model: target.model ? parseModelPickerValue(target.model) : undefined,
      ...(mcpServers ? { mcpServers } : {}),
      ...(target.toolDenylist ? { toolDenylist: target.toolDenylist } : {}),
      importedHistory: {
        source: "claudeCode",
        title: history.title,
        createdAt: history.createdAt,
        updatedAt: history.updatedAt,
        messages: history.messages,
      },
    });
  }

  async function resumeTaskSnapshot(
    params: ResumeTarget,
    hintSource?: ResumeHintSource,
  ): Promise<{ snapshot: ZCodeSessionStateSnapshot; restoredMeta?: ZCodeTaskMeta }> {
    // 手机首屏可能先于 resumeTask，模型与思考强度分别回填，不能被 workspace 草稿覆盖。
    const model = params.model?.trim();
    const thoughtLevel = params.thoughtLevel?.trim();
    const hints =
      hintSource && (!model || !thoughtLevel)
        ? await readResumeHints(params, hintSource)
        : undefined;
    const target = {
      taskId: params.taskId,
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity,
      model: model || hints?.model,
      thoughtLevel: thoughtLevel || hints?.thoughtLevel,
      ...(hintSource === "resume_task" ? { mcpServers: params.mcpServers } : {}),
    };
    let snapshot: ZCodeSessionStateSnapshot;
    try {
      snapshot = await resumeSnapshot(target);
    } catch (error) {
      return indexRestoredSession(await restoreMissingSession(target, error));
    }
    const repaired = await repairImportedClaudeSessionSnapshot({
      snapshot,
      target,
      createSession: (input) => agent.createSession(input),
      onRepair: (history) => {
        logger.warn(
          undefined,
          `Claude 导入 protocol session 历史异常，按 ${history.source} 回填 taskId=${target.taskId}`,
        );
      },
    });
    return repaired ? indexRestoredSession(repaired) : { snapshot };
  }

  async function indexRestoredSession(snapshot: ZCodeSessionStateSnapshot) {
    return { snapshot, restoredMeta: await syncImportedSnapshot(snapshot) };
  }

  return {
    rememberTaskTarget,
    findTaskTarget: (taskId: string) => targets.get(taskId),
    getTaskTarget,
    rememberIndexedTaskMeta,
    setOverlay(target: TaskTarget, patch: TaskOverlay) {
      const key = taskKey(target);
      overlays.set(key, { ...overlays.get(key), ...patch });
    },
    clearOverlay: (key: string) => overlays.delete(key),
    get overlayCount() {
      return overlays.size;
    },
    snapshotToMeta,
    syncTaskIndexMeta,
    syncTaskIndexSnapshot,
    syncImportedSnapshot,
    resolveProductMcpServers,
    resumeSnapshot,
    resumeTaskSnapshot,
  };
}
