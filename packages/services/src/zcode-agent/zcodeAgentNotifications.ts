// Modified by ZCode: 从 zcodeAgentService 提取进程通知校验与按工作区、操作 ID 分发的事件通道。
import { Emitter } from "@zcode/rpc";
import {
  isRemoteWorkspaceIdentity,
  localTtftFactsSchema,
  resolveWorkspaceKey,
  zcodeComputerUseOperationEventSchema,
  zcodeMcpResourceSamplesSchema,
  zcodeMcpTelemetryEventSchema,
  zcodePluginOperationProgressNotificationSchema,
  zcodeProcessResourceSampleSchema,
  zcodeProtocolMethods,
  zcodeProtocolNotifications,
  zcodeSessionEventSchema,
  zcodeStateUpdatedNotificationSchema,
  zcodeToolExecResourceSchema,
  type AgentLaneResourceSample,
  type LocalTtftFacts,
  type ProcessResourceCliLane,
  type ZCodeComputerUseOperationEvent,
  type ZCodeMcpResourceSample,
  type ZCodeMcpTelemetryEvent,
  type ZCodePluginOperationProgressNotification,
  type ZCodeProtocolNotification,
  type ZCodeToolExecResource,
} from "@zcode/shared";
import {
  conversationTelemetryFactSchema,
  conversationTopicWireCandidateSchema,
  cuaPermissionObservationSchema,
  sessionsIndexTopicWireCandidateSchema,
  V4_NOTIFICATIONS,
  workspaceConfigTopicWireCandidateSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { z } from "zod";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  ZCodeAgentCuaPermissionObservation,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import type { ZCodeAgentSessionEvents } from "./zcodeAgentSessionEvents.js";

function issueLocation(issue: z.core.$ZodIssue) {
  return { code: issue.code, path: issue.path.join(".") };
}

function issueDetails(error: z.ZodError) {
  return error.issues.map((issue) => ({
    code: issue.code,
    message: issue.message,
    path: issue.path.join("."),
  }));
}

function disposeEmitters<T>(emitters: Map<string, Emitter<T>>): void {
  for (const emitter of emitters.values()) emitter.dispose();
  emitters.clear();
}

export function createZCodeAgentNotifications(
  sessions: Pick<ZCodeAgentSessionEvents, "acceptLive" | "acceptState">,
  cuaTracker:
    | {
        accept(workspace: ZCodeAgentWorkspaceTarget, event: ZCodeComputerUseOperationEvent): void;
      }
    | undefined,
  logger: ServiceLogger,
) {
  const processResources = new Emitter<AgentLaneResourceSample>();
  const toolResources = new Emitter<ZCodeToolExecResource>();
  const mcpResources = new Emitter<ZCodeMcpResourceSample[]>();
  const mcpTelemetry = new Emitter<ZCodeMcpTelemetryEvent>();
  const pluginProgress = new Map<string, Emitter<ZCodePluginOperationProgressNotification>>();
  const localTtft = new Emitter<{ workspaceKey: string; facts: LocalTtftFacts }>();
  const cuaObservations = new Emitter<ZCodeAgentCuaPermissionObservation>();

  function onDynamicPluginOperationProgress(operationId: string) {
    const existing = pluginProgress.get(operationId);
    if (existing) return existing.event;
    const emitter = new Emitter<ZCodePluginOperationProgressNotification>({
      onDidRemoveLastListener: () => {
        if (pluginProgress.get(operationId) !== emitter) return;
        pluginProgress.delete(operationId);
        emitter.dispose();
      },
    });
    pluginProgress.set(operationId, emitter);
    return emitter.event;
  }

  function warnInvalid(workspace: ZCodeAgentWorkspaceTarget, message: string, error: z.ZodError) {
    logger.warn(undefined, message, {
      issues: issueDetails(error),
      workspaceKey: resolveWorkspaceKey(workspace),
    });
  }

  // 工作区事件监听跨进程换代存活；只在整个服务退出时释放，不持有 V4 路由或订阅状态。
  function workspaceChannel<T>(schema: z.ZodType<T>, warning: string) {
    const emitters = new Map<string, Emitter<T>>();
    function emitterFor(workspace: ZCodeAgentWorkspaceTarget) {
      const key = resolveWorkspaceKey(workspace);
      let emitter = emitters.get(key);
      if (!emitter) {
        emitter = new Emitter<T>();
        emitters.set(key, emitter);
      }
      return emitter;
    }
    return {
      event: (workspace: ZCodeAgentWorkspaceTarget) => emitterFor(workspace).event,
      accept(workspace: ZCodeAgentWorkspaceTarget, params: unknown) {
        const parsed = schema.safeParse(params);
        if (parsed.success) emitterFor(workspace).fire(parsed.data);
        else warnInvalid(workspace, warning, parsed.error);
      },
      dispose: () => disposeEmitters(emitters),
    };
  }

  const conversation = workspaceChannel(
    conversationTopicWireCandidateSchema,
    "丢弃无效 v4 conversation frame",
  );
  const sessionsIndex = workspaceChannel(
    sessionsIndexTopicWireCandidateSchema,
    "丢弃无效 v4 sessions-index frame",
  );
  const workspaceConfig = workspaceChannel(
    workspaceConfigTopicWireCandidateSchema,
    "丢弃无效 v4 workspace-config frame",
  );
  const telemetry = workspaceChannel(
    conversationTelemetryFactSchema,
    "丢弃无效 v4 conversation telemetry fact",
  );

  function accept(
    workspace: ZCodeAgentWorkspaceTarget,
    lane: ProcessResourceCliLane,
    { method, params }: ZCodeProtocolNotification,
  ): void {
    switch (method) {
      case zcodeProtocolNotifications.processResourceSample: {
        const parsed = zcodeProcessResourceSampleSchema.safeParse(params);
        // 同一 CLI 可由不同进程管理器拉起，泳道只认 wireClient 注册时的来源。
        if (parsed.success) processResources.fire({ ...parsed.data, lane });
        else {
          logger.debug(undefined, "丢弃无效 ZCode CLI 资源样本", {
            issues: parsed.error.issues.map(issueLocation),
          });
        }
        return;
      }
      case zcodeProtocolNotifications.toolExecResource: {
        const parsed = zcodeToolExecResourceSchema.safeParse(params);
        if (parsed.success) toolResources.fire(parsed.data);
        return;
      }
      case zcodeProtocolNotifications.mcpResourceSamples: {
        const parsed = zcodeMcpResourceSamplesSchema.safeParse(params);
        if (parsed.success) mcpResources.fire(parsed.data);
        else logger.debug(undefined, "丢弃无效 MCP 资源样本");
        return;
      }
      case zcodeProtocolNotifications.mcpTelemetry: {
        const parsed = zcodeMcpTelemetryEventSchema.safeParse(params);
        if (parsed.success) mcpTelemetry.fire(parsed.data);
        else {
          logger.debug(undefined, "丢弃无效 ZCode CLI MCP 遥测事件", {
            issues: parsed.error.issues.map(issueLocation),
          });
        }
        return;
      }
      case zcodeProtocolNotifications.pluginOperationProgress: {
        const parsed = zcodePluginOperationProgressNotificationSchema.safeParse(params);
        if (parsed.success) pluginProgress.get(parsed.data.operationId)?.fire(parsed.data);
        else {
          logger.warn(undefined, "丢弃无效 ZCode Protocol 插件操作进度", {
            issues: issueDetails(parsed.error),
          });
        }
        return;
      }
      case zcodeProtocolMethods.computerUseOperationEvent: {
        // CUA sideband 的 sequenceNumber 和旧 session/event 的 seq 不在同一顺序域。
        const parsed = zcodeComputerUseOperationEventSchema.safeParse(params);
        if (parsed.success) cuaTracker?.accept(workspace, parsed.data);
        else {
          warnInvalid(
            workspace,
            "丢弃无效 ZCode Protocol Computer Use operation event",
            parsed.error,
          );
        }
        return;
      }
      case "session/event": {
        const parsed = zcodeSessionEventSchema.safeParse(params);
        if (parsed.success) {
          sessions.acceptLive(workspace, parsed.data);
        } else {
          const raw = typeof params === "object" && params !== null ? params : {};
          logger.warn(
            "traceId" in raw && typeof raw.traceId === "string" ? raw.traceId : undefined,
            "丢弃无效 ZCode Protocol session event",
            {
              eventId: "eventId" in raw ? raw.eventId : undefined,
              issues: issueDetails(parsed.error),
              sessionId: "sessionId" in raw ? raw.sessionId : undefined,
              type: "type" in raw ? raw.type : undefined,
            },
          );
        }
        return;
      }
      case "state.updated": {
        const parsed = zcodeStateUpdatedNotificationSchema.safeParse(params);
        if (parsed.success) sessions.acceptState(workspace, parsed.data);
        return;
      }
      case V4_NOTIFICATIONS.localTtftFacts: {
        const parsed = localTtftFactsSchema.safeParse(params);
        if (parsed.success && !workspace.remoteSessionId && !workspace.workspaceIdentity?.trim()) {
          localTtft.fire({ workspaceKey: resolveWorkspaceKey(workspace), facts: parsed.data });
        }
        return;
      }
      case V4_NOTIFICATIONS.conversationTelemetryFact:
        return telemetry.accept(workspace, params);
      case V4_NOTIFICATIONS.cuaPermissionObservation: {
        const parsed = cuaPermissionObservationSchema.safeParse(params);
        if (!parsed.success) {
          warnInvalid(workspace, "丢弃无效 v4 CUA 权限观察", parsed.error);
        } else if (
          !workspace.remoteSessionId &&
          !(workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity))
        ) {
          cuaObservations.fire({
            ...parsed.data,
            workspacePath: workspace.workspacePath,
            ...(workspace.workspaceIdentity
              ? { workspaceIdentity: workspace.workspaceIdentity }
              : {}),
          });
        }
        return;
      }
      case V4_NOTIFICATIONS.conversationFrame: {
        // 三类 topic 共用一个通知，先按前缀分流，再用各自的严格 schema 校验。
        const topic =
          params && typeof params === "object" && "topic" in params ? params.topic : null;
        if (typeof topic === "string" && topic.startsWith("sessions-index/")) {
          return sessionsIndex.accept(workspace, params);
        }
        if (typeof topic === "string" && topic.startsWith("workspace-config/")) {
          return workspaceConfig.accept(workspace, params);
        }
        return conversation.accept(workspace, params);
      }
    }
  }

  return {
    accept,
    events: {
      onDynamicPluginOperationProgress,
      onDynamicConversationFrame: conversation.event,
      onDynamicSessionsIndexFrame: sessionsIndex.event,
      onDynamicWorkspaceConfigFrame: workspaceConfig.event,
      onDynamicConversationTelemetryFact: telemetry.event,
      onDynamicLocalTtftFacts(workspace: ZCodeAgentWorkspaceTarget) {
        return (listener: (facts: LocalTtftFacts) => void) =>
          localTtft.event((event) => {
            if (event.workspaceKey === resolveWorkspaceKey(workspace)) listener(event.facts);
          });
      },
      onDynamicCuaPermissionObservation: () => cuaObservations.event,
      onDynamicProcessResourceSample: () => processResources.event,
      onDynamicToolExecResource: () => toolResources.event,
      onDynamicMcpResourceSamples: () => mcpResources.event,
      onDynamicMcpTelemetry: () => mcpTelemetry.event,
    },
    dispose() {
      processResources.dispose();
      mcpTelemetry.dispose();
      toolResources.dispose();
      mcpResources.dispose();
      disposeEmitters(pluginProgress);
      conversation.dispose();
      telemetry.dispose();
      localTtft.dispose();
      cuaObservations.dispose();
      workspaceConfig.dispose();
      sessionsIndex.dispose();
    },
  };
}
