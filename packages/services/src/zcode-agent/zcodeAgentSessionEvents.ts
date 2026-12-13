// Modified by ZCode: 从 zcodeAgentService 提取会话事件顺序、订阅补洞和监听生命周期。
import { Emitter, type Event } from "@zcode/rpc";
import {
  resolveWorkspaceKey,
  zcodeProtocolMethods,
  zcodeSessionSubscribeResultSchema,
  type ZCodeSessionEvent,
  type ZCodeStateUpdatedNotification,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  ZCodeAgentServiceEvent,
  ZCodeAgentSessionSubscribeParams,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import { createBackgroundSessionEventCoalescer } from "./zcodeSessionEventCoalescer.js";

const logger = createServiceLogger("zcode-agent");
// Agent 冷启动时订阅可能短暂失败。任务投影和验证码界面会持有 Event，不会自行重建订阅。
const SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS = 500;
const SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS = 5_000;
const SESSION_SUBSCRIBE_MAX_ATTEMPTS = 8;
const MAX_TRACKED_SESSION_EVENT_IDS = 10_000;

export function sessionEventKey(workspace: ZCodeAgentWorkspaceTarget, sessionId: string): string {
  return `${resolveWorkspaceKey(workspace)}\u0000${sessionId}`;
}

export function sessionRequestKey(sessionKey: string, requestId: string): string {
  return `${sessionKey}\u0000${requestId}`;
}

// 拿到 Event 并不代表已订阅。末次退订也不能销毁 emitter，调用方可复用同一个 Event。
export class SessionEmitter<T> extends Emitter<T> {
  private listening = false;

  constructor(onEmpty?: () => void) {
    super({
      onWillAddFirstListener: () => {
        this.listening = true;
      },
      onDidRemoveLastListener: () => {
        this.listening = false;
        onEmpty?.();
      },
    });
  }

  get hasListeners(): boolean {
    return this.listening;
  }
}

// 高频事件按首次出现顺序淘汰。固定窗口满后复用槽位，不移动整段数组。
class RecentEventIds {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];
  private next = 0;

  remember(id: string): boolean {
    if (this.ids.has(id)) return false;
    const oldest = this.order[this.next];
    if (oldest !== undefined) this.ids.delete(oldest);
    this.order[this.next] = id;
    this.next = (this.next + 1) % MAX_TRACKED_SESSION_EVENT_IDS;
    this.ids.add(id);
    return true;
  }
}

class SessionSequence {
  private lastAssignedSeq = 0;
  private readonly assignedSeqByEventId = new Map<string, number>();
  readonly liveEventIds = new RecentEventIds();

  normalize(event: ZCodeSessionEvent): ZCodeSessionEvent {
    if (event.seq > 0) {
      this.lastAssignedSeq = Math.max(this.lastAssignedSeq, event.seq);
      return event;
    }
    // 旧 Agent 的 live sink 可能先发 seq=0；补号不能覆盖 event store 的正序号。
    let seq = this.assignedSeqByEventId.get(event.eventId);
    if (seq === undefined) {
      seq = ++this.lastAssignedSeq;
      this.assignedSeqByEventId.set(event.eventId, seq);
      if (this.assignedSeqByEventId.size > MAX_TRACKED_SESSION_EVENT_IDS) {
        const oldest = this.assignedSeqByEventId.keys().next().value;
        if (oldest !== undefined) this.assignedSeqByEventId.delete(oldest);
      }
    }
    return { ...event, seq };
  }
}

export interface ZCodeAgentSessionEvents {
  acceptLive(workspace: ZCodeAgentWorkspaceTarget, event: ZCodeSessionEvent): void;
  acceptState(
    workspace: ZCodeAgentWorkspaceTarget,
    notification: ZCodeStateUpdatedNotification,
  ): void;
  emit(key: string, event: ZCodeAgentServiceEvent): void;
  hasSubscriber(key: string): boolean;
  subscribe(params: ZCodeAgentSessionSubscribeParams): Event<ZCodeAgentServiceEvent>;
  readonly emitterCount: number;
  readonly sequenceCount: number;
  dispose(): void;
}

export function createZCodeAgentSessionEvents(
  getReadOnlyClient: (workspace: ZCodeAgentWorkspaceTarget) => Promise<ZCodeProtocolClient>,
): ZCodeAgentSessionEvents {
  const emitters = new Map<string, SessionEmitter<ZCodeAgentServiceEvent>>();
  const sequences = new Map<string, SessionSequence>();

  function sequenceFor(key: string): SessionSequence {
    let sequence = sequences.get(key);
    if (!sequence) {
      sequence = new SessionSequence();
      sequences.set(key, sequence);
    }
    return sequence;
  }

  function emit(key: string, event: ZCodeAgentServiceEvent): void {
    emitters.get(key)?.fire(event);
  }

  function acceptLive(workspace: ZCodeAgentWorkspaceTarget, event: ZCodeSessionEvent): void {
    const key = sessionEventKey(workspace, event.sessionId);
    const sequence = sequenceFor(key);
    const normalized = sequence.normalize(event);
    if (sequence.liveEventIds.remember(event.eventId)) {
      emit(key, { type: "session.event", event: normalized });
    }
  }

  function acceptState(
    workspace: ZCodeAgentWorkspaceTarget,
    notification: ZCodeStateUpdatedNotification,
  ): void {
    const event: ZCodeAgentServiceEvent = { type: "state.updated", notification };
    if (notification.sessionId) {
      emit(sessionEventKey(workspace, notification.sessionId), event);
      return;
    }
    const prefix = `${resolveWorkspaceKey(workspace)}\u0000`;
    for (const [key, emitter] of emitters) {
      if (key.startsWith(prefix)) emitter.fire(event);
    }
  }

  function subscribe(params: ZCodeAgentSessionSubscribeParams): Event<ZCodeAgentServiceEvent> {
    const key = sessionEventKey(params, params.sessionId);
    let emitter = emitters.get(key);
    if (!emitter) {
      emitter = new SessionEmitter();
      emitters.set(key, emitter);
    }
    const live = emitter.event;
    return (listener) => {
      // 订阅者各自补洞、去重和取消重试；只共享实时流和旧 Agent 的补号表。
      let cancelled = false;
      let retryTimer: NodeJS.Timeout | undefined;
      let buffered: ZCodeAgentServiceEvent[] | undefined = [];
      const deliveredIds = new RecentEventIds();
      const coalescer =
        params.eventCoalescing?.mode === "background-summary"
          ? createBackgroundSessionEventCoalescer({
              emit: listener,
              flushDelayMs: params.eventCoalescing.intervalMs,
            })
          : undefined;

      function deliver(event: ZCodeAgentServiceEvent): void {
        if (cancelled) return;
        if (event.type === "session.event" && !deliveredIds.remember(event.event.eventId)) return;
        if (coalescer) coalescer.accept(event);
        else listener(event);
      }

      function releaseLive(): void {
        if (!buffered) return;
        const events = buffered;
        buffered = undefined;
        for (const event of events) deliver(event);
      }

      const subscription = live((event) => {
        if (cancelled) return;
        if (buffered) buffered.push(event);
        else deliver(event);
      });

      async function establish(attempt: number): Promise<void> {
        if (cancelled) return;
        try {
          const client = await getReadOnlyClient(params);
          if (cancelled) return;
          const { events, snapshot } = await client.request(
            zcodeProtocolMethods.sessionSubscribe,
            {
              sessionId: params.sessionId,
              deliveryKind: params.deliveryKind,
              afterSeq: params.afterSeq,
              includeSnapshot: params.includeSnapshot ?? false,
            },
            zcodeSessionSubscribeResultSchema,
          );
          if (cancelled) return;
          // 该 RPC 的独立解析结果只补当前订阅者的缺口，不经共享 emitter 广播。
          let index = 0;
          for (const event of events) {
            events[index++] = sequenceFor(sessionEventKey(params, event.sessionId)).normalize(
              event,
            );
          }
          events.sort((left, right) => left.seq - right.seq || left.timestamp - right.timestamp);
          for (const event of events) deliver({ type: "session.event", event });
          if (snapshot) deliver({ type: "snapshot", snapshot });
          releaseLive();
        } catch (error) {
          if (cancelled) return;
          if (attempt >= SESSION_SUBSCRIBE_MAX_ATTEMPTS - 1) {
            logger.warn(undefined, "session 订阅建立失败，已达最大重试次数，放弃", {
              sessionId: params.sessionId,
              workspaceKey: resolveWorkspaceKey(params),
              attempts: attempt + 1,
              message: error instanceof Error ? error.message : String(error),
            });
            // 没有 replay 权威补洞时也不能无限压住 continuous 流。
            releaseLive();
            return;
          }
          const delay = Math.min(
            SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS * 2 ** attempt,
            SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS,
          );
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            void establish(attempt + 1);
          }, delay);
        }
      }

      void establish(0);
      return {
        dispose() {
          cancelled = true;
          clearTimeout(retryTimer);
          buffered = undefined;
          coalescer?.dispose();
          subscription.dispose();
        },
      };
    };
  }

  return {
    subscribe,
    emit,
    acceptLive,
    acceptState,
    hasSubscriber: (key: string) => emitters.get(key)?.hasListeners === true,
    get emitterCount() {
      return emitters.size;
    },
    get sequenceCount() {
      return sequences.size;
    },
    dispose() {
      for (const emitter of emitters.values()) emitter.dispose();
      emitters.clear();
      sequences.clear();
    },
  };
}
