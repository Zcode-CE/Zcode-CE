import type { V4ConnectionFlowState } from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentAttachmentBeginParams,
  ZCodeAgentConnectionFlowParams,
} from "./zcodeAgent.js";
import {
  connectionRoute,
  flowRouteKey,
  withTrustedConnection,
  type ConnectionRoute,
  type ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionRoutes.js";
import type { AgentTopicSubscriptions } from "./zcodeAgentTopicSubscriptions.js";

/** 传输流控只读订阅归属。附件没有订阅，触及的路由要单独保留到端口关闭。 */
export class AgentConnectionFlow {
  private readonly attachments = new Map<string, ConnectionRoute>();
  private readonly forwarded = new Map<string, V4ConnectionFlowState>();
  private current: V4ConnectionFlowState = "drained";
  private updates = Promise.resolve();

  constructor(
    private readonly base: IZCodeAgentService,
    private readonly subscriptions: AgentTopicSubscriptions,
  ) {}

  private owns(key: string): boolean {
    if (this.attachments.has(key)) return true;
    for (const route of this.subscriptions.routes()) {
      if (route.key === key) return true;
    }
    return false;
  }

  relay(params: ZCodeAgentConnectionFlowParams, connection: ZCodeAgentV4ConnectionContext) {
    if (!this.owns(flowRouteKey(params, connection.connectionId))) {
      throw new Error("fault.subscription.notOwned");
    }
    return this.base.setConnectionFlowStateV4(withTrustedConnection(params, connection));
  }

  private async forward(route: ConnectionRoute, state: V4ConnectionFlowState): Promise<void> {
    if (this.forwarded.get(route.key) === state) return;
    await this.base.setConnectionFlowStateV4(
      withTrustedConnection({ ...route.target, state }, route.connection),
    );
    this.forwarded.set(route.key, state);
  }

  private async apply(state: V4ConnectionFlowState): Promise<void> {
    if (this.current === "closed" && state !== "closed") return;
    this.current = state;
    // 固定本轮接收者和次序；同一路由上的多个 topic 只转发一次。
    const routes = new Map(this.attachments);
    for (const route of this.subscriptions.routes()) routes.set(route.key, route);
    for (const route of routes.values()) await this.forward(route, state);
  }

  enqueue(state: V4ConnectionFlowState): Promise<void> {
    if (this.current === "closed" && state !== "closed") return Promise.resolve();
    const update = this.updates.then(() => this.apply(state));
    // SAT、DRN、close 按提交顺序执行；一次失败只拒绝对应的调用，不能打断后续清理。
    this.updates = update.catch(() => {});
    return update;
  }

  async sync(route: ConnectionRoute): Promise<void> {
    // ACK 才确认新路由。若 transport 已在高水位，不能等下一个边沿才补发。
    if (this.current === "saturated") await this.forward(route, "saturated");
  }

  async closeUnused(route: ConnectionRoute): Promise<void> {
    if (this.owns(route.key) || !this.forwarded.has(route.key)) return;
    await this.forward(route, "closed");
    this.forwarded.delete(route.key);
  }

  async beginAttachment(
    params: ZCodeAgentAttachmentBeginParams,
    connection: ZCodeAgentV4ConnectionContext,
  ) {
    const result = await this.base.attachmentBeginV4(withTrustedConnection(params, connection));
    if (result.state !== "staging") return result;
    // ACK 晚于 close 时，本轮 closed 已经错过此路由，必须用原身份撤销暂存。
    if (this.current === "closed") {
      await this.base.attachmentAbortV4(withTrustedConnection(params, connection)).catch(() => {});
      throw new Error("fault.connection.closed");
    }
    const route = connectionRoute(params, connection);
    this.attachments.set(route.key, route);
    if (this.current === "saturated") {
      try {
        await this.forward(route, "saturated");
      } catch (error) {
        this.attachments.delete(route.key);
        await this.base
          .attachmentAbortV4(withTrustedConnection(params, connection))
          .catch(() => {});
        throw error;
      }
    }
    return result;
  }

  invalidate(workspaceKey: string): void {
    const prefix = `${workspaceKey}\0`;
    for (const key of this.forwarded.keys()) {
      if (key.startsWith(prefix)) this.forwarded.delete(key);
    }
  }

  dispose(): void {
    this.attachments.clear();
    this.forwarded.clear();
  }
}
