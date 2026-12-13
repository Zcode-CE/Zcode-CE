import { Emitter, Event, type IDisposable } from "@zcode/rpc";
import { resolveWorkspaceKey } from "@zcode/shared";
import type { RoutedTopicWireCandidate } from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentRuntimePolicy,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import {
  connectionRoute,
  withTrustedUnsubscribeRoute,
  type ConnectionRoute,
  type TrustedZCodeAgentV4UnsubscribeRoute,
  type ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionRoutes.js";

const methods = {
  conversation: {
    frames: "onDynamicConversationFrame",
    resync: "resyncConversationV4",
    unsubscribe: "unsubscribeConversationV4",
  },
  "sessions-index": {
    frames: "onDynamicSessionsIndexFrame",
    resync: "resyncSessionsIndexV4",
    unsubscribe: "unsubscribeSessionsIndexV4",
  },
  "workspace-config": {
    frames: "onDynamicWorkspaceConfigFrame",
    resync: "resyncWorkspaceConfigV4",
    unsubscribe: "unsubscribeWorkspaceConfigV4",
  },
} as const;

export type SubscriptionKind = keyof typeof methods;

export interface OwnedSubscription extends ConnectionRoute {
  kind: SubscriptionKind;
  ownerKey: string;
  subscriptionId: string;
  topic: string;
  workspaceKey: string;
}

export interface PendingOwnership {
  kind: SubscriptionKind;
  workspaceKey: string;
  topic: string;
  route: ConnectionRoute;
  frames: RoutedTopicWireCandidate[];
  stagedBytes: number;
  overflow: boolean;
  invalidated: boolean;
}

interface RoutedEvent {
  emitter: Emitter<RoutedTopicWireCandidate>;
  upstream: IDisposable;
}

// ACK 窗口只覆盖控制面竞态。超限必须整批失败，逐帧淘汰会使 logical frame 永久缺片。
const MAX_PENDING_FRAMES = 1_024;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;

function clearFrames(pending: PendingOwnership): void {
  pending.frames.length = 0;
  pending.stagedBytes = 0;
}

function subscriptionRoute(entry: OwnedSubscription): TrustedZCodeAgentV4UnsubscribeRoute {
  return { topic: entry.topic, connectionId: entry.connection.connectionId };
}

/** 单个 attachment 独占。订阅按连接替换；到达 ACK 前，帧上没有可用于分流的连接 ID。 */
export class AgentTopicSubscriptions {
  private readonly owned = new Map<string, OwnedSubscription>();
  private readonly pending = new Map<string, Set<PendingOwnership>>();
  private readonly events = new Map<string, RoutedEvent>();
  private closed = false;

  constructor(private readonly base: IZCodeAgentService) {}

  routes(): Iterable<ConnectionRoute> {
    return this.owned.values();
  }

  get disposed(): boolean {
    return this.closed;
  }

  get hasPending(): boolean {
    return this.pending.size !== 0;
  }

  begin(
    kind: SubscriptionKind,
    target: ZCodeAgentWorkspaceTarget,
    topic: string,
    connection: ZCodeAgentV4ConnectionContext,
  ): PendingOwnership {
    const workspaceKey = resolveWorkspaceKey(target);
    const pending: PendingOwnership = {
      kind,
      workspaceKey,
      topic,
      route: connectionRoute(target, connection),
      frames: [],
      stagedBytes: 0,
      overflow: false,
      invalidated: false,
    };
    const key = `${kind}\0${workspaceKey}\0${topic}`;
    let group = this.pending.get(key);
    if (!group) {
      group = new Set();
      this.pending.set(key, group);
    }
    group.add(pending);
    return pending;
  }

  detach(pending: PendingOwnership): void {
    const key = `${pending.kind}\0${pending.workspaceKey}\0${pending.topic}`;
    const group = this.pending.get(key);
    group?.delete(pending);
    if (group?.size === 0) this.pending.delete(key);
  }

  acknowledge(pending: PendingOwnership, subscriptionId: string): OwnedSubscription {
    // 换代直接标在该请求上。关闭连接不是换代，不能用已清空的代次表判定旧 ACK。
    if (pending.invalidated) throw new Error("fault.subscription.runtimeRestarted");
    const { kind, topic, workspaceKey, route } = pending;
    return {
      ...route,
      kind,
      topic,
      workspaceKey,
      subscriptionId,
      // 两类工作区 topic 已含 workspaceKey；会话 ID 则可能跨工作区重复。
      ownerKey:
        kind === "conversation"
          ? `${kind}\0${workspaceKey}\0${topic}\0${route.connection.connectionId}`
          : `${kind}\0${topic}\0${route.connection.connectionId}`,
    };
  }

  remember(entry: OwnedSubscription): void {
    // 替换也按新 ACK 次序参与流控和断线清理。
    this.owned.delete(entry.ownerKey);
    this.owned.set(entry.ownerKey, entry);
  }

  forget(entry: OwnedSubscription): void {
    if (this.owned.get(entry.ownerKey)?.subscriptionId === entry.subscriptionId) {
      this.owned.delete(entry.ownerKey);
    }
  }

  find(
    kind: SubscriptionKind,
    params: ZCodeAgentConversationUnsubscribeParams,
    expected: TrustedZCodeAgentV4UnsubscribeRoute | null,
  ): OwnedSubscription | undefined {
    const key = resolveWorkspaceKey(params);
    let match: OwnedSubscription | undefined;
    for (const entry of this.owned.values()) {
      if (
        entry.kind !== kind ||
        entry.subscriptionId !== params.subscriptionId ||
        entry.workspaceKey !== key ||
        (expected &&
          (entry.topic !== expected.topic ||
            entry.connection.connectionId !== expected.connectionId))
      ) {
        continue;
      }
      // 终端只有 subId，碰撞时不能猜测；可信 relay 还必须匹配下游 topic 和连接。
      if (match) return undefined;
      match = entry;
    }
    return match;
  }

  unsubscribe(entry: OwnedSubscription, runtimePolicy?: ZCodeAgentRuntimePolicy): Promise<void> {
    const params = {
      ...entry.target,
      subscriptionId: entry.subscriptionId,
      ...(runtimePolicy ? { runtimePolicy } : {}),
    };
    return this.base[methods[entry.kind].unsubscribe](
      withTrustedUnsubscribeRoute(params, subscriptionRoute(entry)),
    );
  }

  resync(entry: OwnedSubscription, params: ZCodeAgentConversationResyncParams) {
    return this.base[methods[entry.kind].resync](
      withTrustedUnsubscribeRoute(params, subscriptionRoute(entry)),
    );
  }

  private ownsFrame(kind: SubscriptionKind, workspaceKey: string, frame: RoutedTopicWireCandidate) {
    for (const entry of this.owned.values()) {
      if (
        entry.kind === kind &&
        entry.workspaceKey === workspaceKey &&
        entry.topic === frame.topic &&
        entry.subscriptionId === frame.subscriptionId
      ) {
        return true;
      }
    }
    return false;
  }

  event(
    kind: SubscriptionKind,
    target: ZCodeAgentWorkspaceTarget,
  ): Event<RoutedTopicWireCandidate> {
    if (this.closed) return Event.None;
    const source = this.base[methods[kind].frames](target);
    const workspaceKey = resolveWorkspaceKey(target);
    const key = `${kind}\0${workspaceKey}`;
    const existing = this.events.get(key);
    if (existing) return existing.emitter.event;
    const emitter = new Emitter<RoutedTopicWireCandidate>();
    const upstream = source((frame) => {
      if (this.closed) return;
      if (this.ownsFrame(kind, workspaceKey, frame)) {
        emitter.fire(frame);
        return;
      }
      const group = this.pending.get(`${key}\0${frame.topic}`);
      if (!group) return;
      let bytes: number | undefined;
      for (const pending of group) {
        if (pending.overflow || pending.invalidated) continue;
        bytes ??= Buffer.byteLength(JSON.stringify(frame));
        if (
          pending.frames.length >= MAX_PENDING_FRAMES ||
          pending.stagedBytes + bytes > MAX_PENDING_BYTES
        ) {
          clearFrames(pending);
          pending.overflow = true;
        } else {
          pending.frames.push(frame);
          pending.stagedBytes += bytes;
        }
      }
    });
    this.events.set(key, { emitter, upstream });
    return emitter.event;
  }

  releaseFrames(pending: PendingOwnership, entry: OwnedSubscription): void {
    const { kind, workspaceKey, subscriptionId } = entry;
    const route = this.events.get(`${kind}\0${workspaceKey}`);
    if (!route) return;
    // 同 topic 并发订阅只释放各自的早帧。监听器可同步退订，每帧都要复核归属。
    for (const frame of pending.frames) {
      if (frame.subscriptionId === subscriptionId && this.ownsFrame(kind, workspaceKey, frame)) {
        route.emitter.fire(frame);
      }
    }
    clearFrames(pending);
  }

  invalidate(workspaceKey: string): void {
    for (const entry of this.owned.values()) {
      if (entry.workspaceKey === workspaceKey) this.owned.delete(entry.ownerKey);
    }
    for (const group of this.pending.values()) {
      for (const pending of group) {
        if (pending.workspaceKey !== workspaceKey) continue;
        pending.invalidated = true;
        this.detach(pending);
        clearFrames(pending);
      }
    }
  }

  dispose(): OwnedSubscription[] {
    this.closed = true;
    const entries = Array.from(this.owned.values());
    this.owned.clear();
    // 即刻释放帧，但保留未决请求，直到 ACK / 拒绝 / 运行时失效三者之一到达。
    for (const group of this.pending.values()) {
      for (const pending of group) clearFrames(pending);
    }
    for (const route of this.events.values()) {
      route.upstream.dispose();
      route.emitter.dispose();
    }
    this.events.clear();
    return entries;
  }
}
