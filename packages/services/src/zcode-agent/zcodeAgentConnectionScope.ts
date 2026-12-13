import { Event as RpcEvent, type IDisposable } from "@zcode/rpc";
import { resolveWorkspaceKey } from "@zcode/shared";
import {
  V4_WIRE_PROTOCOL_VERSION,
  clientHelloSchema,
  conversationTopic,
  sessionsIndexTopic,
  workspaceConfigTopic,
  type HelloMessage,
  type V4ConnectionFlowState,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationSubscribeParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentSessionsIndexSubscribeParams,
  ZCodeAgentWorkspaceConfigSubscribeParams,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { AgentConnectionFlow } from "./zcodeAgentConnectionFlow.js";
import {
  createConnectionRoutes,
  readTrustedZCodeAgentV4Connection,
  withTrustedConnection,
  workspaceTarget,
  type ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionRoutes.js";
import {
  AgentTopicSubscriptions,
  type PendingOwnership,
  type SubscriptionKind,
} from "./zcodeAgentTopicSubscriptions.js";

export {
  readTrustedZCodeAgentV4Connection,
  readTrustedZCodeAgentV4UnsubscribeRoute,
  type ZCodeAgentV4ClientMode,
  type ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionRoutes.js";

function createHello(context: ZCodeAgentV4ConnectionContext): HelloMessage {
  const continuous = context.clientMode === "desktop-continuous";
  return {
    kind: "hello",
    protocolVersion: V4_WIRE_PROTOCOL_VERSION,
    connectionId: context.connectionId,
    clientMode: context.clientMode,
    deliveryProfile: continuous ? "continuous" : "replayable",
    serverTime: Date.now(),
    capabilities: {
      nativeDialogs: continuous,
      localTerminal: continuous,
      binaryFrames: false,
      compression: "none",
      workspaceHookReview: true,
      independentPlanState: true,
    },
    auth: {},
  };
}

export interface ZCodeAgentConnectionScope {
  readonly service: IZCodeAgentService;
  /** MessagePort/transport sideband only；不是 UI-facing RPC。 */
  setTransportFlowState(state: V4ConnectionFlowState): Promise<void>;
  dispose(): Promise<void>;
}

/** 每个 host/server RPC attachment 独立持有订阅和流控，base service 只转发 CLI 事实。 */
export function createZCodeAgentConnectionScope(
  base: IZCodeAgentService,
  context: ZCodeAgentV4ConnectionContext,
): ZCodeAgentConnectionScope {
  const routes = createConnectionRoutes(context);
  const { role } = routes;
  const topics = new AgentTopicSubscriptions(base);
  const flow = new AgentConnectionFlow(base, topics);
  // trusted relay 在外层 transport 完成身份选择；终端必须走 hello → clientHello。
  let helloIssued = role === "trusted-host-relay";
  let boundClientId: string | null = null;
  let commandQueryWorkspaceKey: string | null = null;

  function assertOpen(): void {
    if (topics.disposed) throw new Error("fault.connection.closed");
  }

  function assertReady(): void {
    assertOpen();
    if (role !== "trusted-host-relay" && boundClientId === null) {
      throw new Error("fault.connection.handshakeRequired");
    }
  }

  function readyParams<T extends object>(params: T): T {
    assertReady();
    return withTrustedConnection(params, routes.connection(params));
  }

  // 关闭端口不能让在途订阅失去换代信号。只保留这一条监听，最后一个请求结算即释放。
  let runtimeObserver: IDisposable | undefined;
  function releaseObserverIfIdle(): void {
    if (!topics.disposed || topics.hasPending) return;
    runtimeObserver?.dispose();
    runtimeObserver = undefined;
  }

  function invalidate(workspaceKey: string): void {
    topics.invalidate(workspaceKey);
    flow.invalidate(workspaceKey);
    releaseObserverIfIdle();
  }

  runtimeObserver = base.onAgentRuntimeLifecycle
    ? base.onAgentRuntimeLifecycle((event) => {
        // 冷启动 available 可能早于触发启动的 subscribe ACK，不是换代边界。
        if (event.state === "unavailable") invalidate(event.workspaceKey);
      })
    : base.onAgentRuntimeRestarted?.((event) => invalidate(event.workspaceKey));

  async function accept(pending: PendingOwnership, subscriptionId: string): Promise<void> {
    const entry = topics.acknowledge(pending, subscriptionId);
    if (topics.disposed) {
      // 同代的迟到 ACK 仍持有 CLI 订阅。只向原路由反退订，不能为清理再启动进程。
      await topics.unsubscribe(entry, "existing-only").catch(() => {});
      throw new Error("fault.connection.closed");
    }
    if (pending.overflow) {
      await topics.unsubscribe(entry).catch(() => {});
      throw new Error("fault.subscription.initialFrameStagingOverflow");
    }
    topics.remember(entry);
    try {
      await flow.sync(entry);
    } catch (error) {
      topics.forget(entry);
      await topics.unsubscribe(entry).catch(() => {});
      throw error;
    }
    topics.releaseFrames(pending, entry);
  }

  function subscribe<
    P extends ZCodeAgentWorkspaceTarget,
    R extends { ack: { subscriptionId: string } },
  >(kind: SubscriptionKind, topicFor: (params: P) => string, send: (params: P) => Promise<R>) {
    return async (params: P): Promise<R> => {
      assertReady();
      const connection = routes.connection(params);
      const pending = topics.begin(kind, params, topicFor(params), connection);
      let result: R;
      try {
        result = await send(withTrustedConnection(params, connection));
      } finally {
        topics.detach(pending);
        releaseObserverIfIdle();
      }
      await accept(pending, result.ack.subscriptionId);
      return result;
    };
  }

  function unsubscribe(kind: SubscriptionKind) {
    return async (params: ZCodeAgentConversationUnsubscribeParams) => {
      const entry = topics.find(kind, params, routes.unsubscribe(params));
      if (!entry) return;
      topics.forget(entry);
      try {
        // relay 依赖上游 owner 校验流控，最后一个订阅必须先 closed 再 unsubscribe。
        await flow.closeUnused(entry);
      } finally {
        await topics.unsubscribe(entry, params.runtimePolicy);
      }
    };
  }

  function resync(kind: SubscriptionKind) {
    return async (params: ZCodeAgentConversationResyncParams) => {
      assertReady();
      const entry = topics.find(kind, params, routes.unsubscribe(params));
      if (!entry) throw new Error("fault.subscription.notOwned");
      return topics.resync(entry, params);
    };
  }

  const overrides: Partial<IZCodeAgentService> = {
    async helloConversationV4() {
      assertOpen();
      helloIssued = true;
      return createHello(context);
    },
    async initializeConversationV4(clientHello) {
      assertOpen();
      if (!helloIssued) throw new Error("fault.connection.helloRequired");
      const parsed = clientHelloSchema.parse(clientHello);
      if (boundClientId !== null && boundClientId !== parsed.clientId) {
        throw new Error("fault.connection.clientChanged");
      }
      boundClientId = parsed.clientId;
    },
    async setConnectionFlowStateV4(params) {
      assertOpen();
      if (role !== "trusted-host-relay") throw new Error("fault.connection.flowControlForbidden");
      if (!readTrustedZCodeAgentV4Connection(params)) {
        throw new Error("fault.connection.flowControlUntrusted");
      }
      await flow.relay(params, routes.connection(params));
    },
    async sendConversationCommandV4(params) {
      assertReady();
      // clientId 决定命令幂等归属，不得用可信连接的身份静默改写信封。
      if (role === "terminal-client" && params.envelope.clientId !== boundClientId) {
        throw new Error("fault.command.clientMismatch");
      }
      return base.sendConversationCommandV4(
        withTrustedConnection(params, routes.connection(params)),
      );
    },
    async queryConversationCommandsV4(params) {
      assertReady();
      // 时钟探测不占用业务查询的 workspace 绑定。
      if (!params.clock) {
        const key = resolveWorkspaceKey(params);
        if (commandQueryWorkspaceKey !== null && commandQueryWorkspaceKey !== key) {
          throw new Error("fault.command.queryForeignWorkspace");
        }
        commandQueryWorkspaceKey = key;
      }
      return base.queryConversationCommandsV4(
        withTrustedConnection(params, routes.connection(params)),
      );
    },
    async backgroundBashOutputV4(params) {
      return base.backgroundBashOutputV4(readyParams(params));
    },
    async conversationRowsRangeV4(params) {
      return base.conversationRowsRangeV4(readyParams(params));
    },
    async attachmentBeginV4(params) {
      assertReady();
      return flow.beginAttachment(params, routes.connection(params));
    },
    async attachmentReadV4(params) {
      return base.attachmentReadV4(readyParams(params));
    },
    async conversationAttachmentReadV4(params) {
      return base.conversationAttachmentReadV4(readyParams(params));
    },
    async conversationAttachmentStatV4(params) {
      return base.conversationAttachmentStatV4(readyParams(params));
    },
    async attachmentPreviewSourceV4(params) {
      return base.attachmentPreviewSourceV4(readyParams(params));
    },
    async attachmentChunkV4(params) {
      return base.attachmentChunkV4(readyParams(params));
    },
    async attachmentCommitV4(params) {
      return base.attachmentCommitV4(readyParams(params));
    },
    async attachmentAbortV4(params) {
      await base.attachmentAbortV4(readyParams(params));
    },
    subscribeConversationV4: subscribe(
      "conversation",
      (params: ZCodeAgentConversationSubscribeParams) => conversationTopic(params.sessionId),
      (params) => base.subscribeConversationV4(params),
    ),
    unsubscribeConversationV4: unsubscribe("conversation"),
    resyncConversationV4: resync("conversation"),
    onDynamicConversationFrame: (params) => topics.event("conversation", params),
    subscribeSessionsIndexV4: subscribe(
      "sessions-index",
      (params: ZCodeAgentSessionsIndexSubscribeParams) =>
        sessionsIndexTopic(resolveWorkspaceKey(params)),
      (params) => base.subscribeSessionsIndexV4(params),
    ),
    unsubscribeSessionsIndexV4: unsubscribe("sessions-index"),
    resyncSessionsIndexV4: resync("sessions-index"),
    onDynamicSessionsIndexFrame: (params) => topics.event("sessions-index", params),
    subscribeWorkspaceConfigV4: subscribe(
      "workspace-config",
      (params: ZCodeAgentWorkspaceConfigSubscribeParams) =>
        workspaceConfigTopic(resolveWorkspaceKey(params)),
      (params) => base.subscribeWorkspaceConfigV4(params),
    ),
    unsubscribeWorkspaceConfigV4: unsubscribe("workspace-config"),
    resyncWorkspaceConfigV4: resync("workspace-config"),
    onDynamicWorkspaceConfigFrame: (params) => topics.event("workspace-config", params),
    onDynamicLocalTtftFacts(params) {
      assertOpen();
      if (
        role !== "terminal-client" ||
        context.clientMode !== "desktop-continuous" ||
        params.workspaceIdentity?.trim() ||
        params.remoteSessionId
      ) {
        return RpcEvent.None;
      }
      return base.onDynamicLocalTtftFacts(workspaceTarget(params));
    },
    onDynamicConversationTelemetryFact(params) {
      assertOpen();
      // 桌面 supervisor 早于握手挂载；relay 必须另有可信的桌面下游才能接收遥测。
      const downstream = readTrustedZCodeAgentV4Connection(params);
      const relayDesktopDownstream =
        role === "trusted-host-relay" && downstream?.clientMode === "desktop-continuous";
      if (
        context.clientMode !== "desktop-continuous" ||
        (role !== "terminal-client" && !relayDesktopDownstream)
      ) {
        return RpcEvent.None;
      }
      return base.onDynamicConversationTelemetryFact(
        withTrustedConnection(workspaceTarget(params), routes.connection(params)),
      );
    },
    onDynamicCuaPermissionObservation() {
      assertOpen();
      if (role !== "terminal-client" || context.clientMode !== "desktop-continuous") {
        return RpcEvent.None;
      }
      return base.onDynamicCuaPermissionObservation();
    },
    onDynamicProcessResourceSample() {
      assertOpen();
      return role === "trusted-host-relay" ? base.onDynamicProcessResourceSample() : RpcEvent.None;
    },
    onDynamicToolExecResource() {
      if (topics.disposed || role !== "trusted-host-relay") return RpcEvent.None;
      return base.onDynamicToolExecResource();
    },
    onDynamicMcpResourceSamples() {
      if (topics.disposed || role !== "trusted-host-relay") return RpcEvent.None;
      return base.onDynamicMcpResourceSamples();
    },
    onDynamicMcpTelemetry() {
      assertOpen();
      return role === "trusted-host-relay" ? base.onDynamicMcpTelemetry() : RpcEvent.None;
    },
  };

  const service = new Proxy(base, {
    get(target, property, receiver) {
      const override = Reflect.get(overrides, property, receiver);
      if (override !== undefined) return override;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    service,
    setTransportFlowState(state) {
      return topics.disposed ? Promise.resolve() : flow.enqueue(state);
    },
    async dispose() {
      if (topics.disposed) return;
      // close 排在已入队 SAT/DRN 之后；控制 RPC 失败也要继续清理。
      await flow.enqueue("closed").catch(() => {});
      if (topics.disposed) return;
      const entries = topics.dispose();
      releaseObserverIfIdle();
      flow.dispose();
      await Promise.allSettled(entries.map((entry) => topics.unsubscribe(entry)));
    },
  };
}
