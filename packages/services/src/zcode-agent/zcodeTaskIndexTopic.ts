// Modified by ZCode: 合并任务索引两路 V4 订阅的接入、补帧和回收，每个运行时、每个 topic 独立持有状态。
import { ZCODE_AGENT_PROVIDER_NOT_READY_CODE } from "@zcode/shared";
import {
  PROTOCOL_V4_LIMITS,
  type SessionsIndexTopicFrame,
  type SubscribeAck,
  type TopicFrameDeliveryKind,
  type TopicWireAssemblyFault,
  type TopicWireFrameAssembler,
  type TopicWireFrameCandidate,
  type WorkspaceConfigTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import type { Event } from "@zcode/rpc";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
  type IZCodeAgentService,
  type ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";

const logger = createServiceLogger("zcode-task-index-syncer");
const MAX_PENDING_FRAMES = 1_024;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const PROVIDER_NOT_READY_RETRY_MS = 5_000;
const SUBSCRIBE_WARN_INTERVAL_MS = 60_000;
const FRAME_TIMEOUT_MS = PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs;

type IndexFrame = SessionsIndexTopicFrame | WorkspaceConfigTopicFrame;

export interface TaskIndexSubscription {
  readonly seq: number | null;
  isCurrent(): boolean;
}

export interface TaskIndexTopic {
  start(): void;
  stop(reason: "expired" | "closed"): Promise<unknown> | undefined;
}

interface ActiveSubscription extends TaskIndexSubscription {
  id: string;
  epoch: string;
  seq: number | null;
}

interface TopicOptions<F extends IndexFrame> {
  target: ZCodeAgentWorkspaceTarget;
  topic: string;
  frames: Event<TopicWireFrameCandidate>;
  assembler: TopicWireFrameAssembler<F>;
  subscribe: IZCodeAgentService["subscribeSessionsIndexV4"];
  resync: IZCodeAgentService["resyncSessionsIndexV4"];
  unsubscribe: IZCodeAgentService["unsubscribeSessionsIndexV4"];
  apply(frame: F, subscription: TaskIndexSubscription): void;
}

interface Pending {
  frames: TopicWireFrameCandidate[];
  bytes: number;
  overflow: boolean;
  request?: Promise<{ ack: SubscribeAck }>;
}

interface Recovery {
  forceSnapshot: boolean;
  ackReceived: boolean;
  frameApplied: boolean;
  upgradeToSnapshot: boolean;
  followup: boolean;
  deadline?: ReturnType<typeof setTimeout>;
}

/** 一个实例只服务一代运行时。换代销毁本地所有权，绝不把旧订阅 ID 交给新进程。 */
export function createTaskIndexTopic<F extends IndexFrame>(
  options: TopicOptions<F>,
): TaskIndexTopic {
  const { topic, assembler } = options;
  const target = { ...options.target, runtimePolicy: "existing-only" as const };
  let stopped: "expired" | "closed" | undefined;
  let active: ActiveSubscription | undefined;
  let pending: Pending | undefined;
  let recovery: Recovery | undefined;
  let assemblyTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let lastWarnAt: number | undefined;

  function discardRecovery() {
    clearTimeout(recovery?.deadline);
    recovery = undefined;
  }

  function release() {
    const id = active?.id;
    active = undefined;
    discardRecovery();
    clearTimeout(assemblyTimer);
    assembler.clear();
    return id;
  }

  async function unsubscribe(subscriptionId: string) {
    try {
      await options.unsubscribe({ ...target, subscriptionId });
    } catch (error) {
      logger.warn(undefined, `清理 task index 订阅失败 topic=${topic}`, error);
    }
  }

  function retry(reason: string, error: unknown) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    // 单路返回 unavailable 不能改写工作区代际，否则另一路会错过真正的失效通知。
    if (code === ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE) return;
    const waiting = code === ZCODE_AGENT_PROVIDER_NOT_READY_CODE;
    const message = `task index 订阅失败 reason=${reason} topic=${topic}`;
    const now = Date.now();
    if (!waiting && (lastWarnAt === undefined || now - lastWarnAt >= SUBSCRIBE_WARN_INTERVAL_MS)) {
      lastWarnAt = now;
      logger.warn(undefined, message, error);
    } else {
      logger.debug(undefined, message, error);
    }
    const delay = waiting
      ? PROVIDER_NOT_READY_RETRY_MS
      : Math.min(1_000, 25 * 2 ** Math.min(retryAttempt, 5));
    retryAttempt++;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void subscribe(waiting ? "provider-not-ready-wait" : "retry");
    }, delay);
    retryTimer.unref?.();
  }

  async function subscribe(reason: string) {
    if (stopped) return;
    const previous = release();
    if (previous) {
      await unsubscribe(previous);
      if (stopped) return;
    }
    // 同一次 stdio read 可在 ACK 的 await 续体前同步派发 initial；先暂存，ACK 后按 ID 归属。
    const batch: Pending = { frames: [], bytes: 0, overflow: false };
    pending = batch;
    let ack: SubscribeAck;
    try {
      batch.request = options.subscribe({
        ...target,
        visibility: "background",
        subscriberScope: "task-index",
      });
      ({ ack } = await batch.request);
    } catch (error) {
      if (!stopped) retry(reason, error);
      return;
    } finally {
      pending = undefined;
    }
    if (stopped) {
      if (stopped === "closed") void unsubscribe(ack.subscriptionId);
      return;
    }
    if (batch.overflow) {
      await unsubscribe(ack.subscriptionId);
      void subscribe("pre-ack-overflow");
      return;
    }
    // ACK 只证明接纳。必须等完整快照落入投影后才有可续传的水位（包括合法的 seq=0）。
    const subscription: ActiveSubscription = {
      id: ack.subscriptionId,
      epoch: ack.logEpoch,
      seq: null,
      isCurrent: (): boolean => active === subscription,
    };
    active = subscription;
    retryAttempt = 0;
    lastWarnAt = undefined;
    for (const wire of batch.frames) {
      if (active !== subscription) break;
      accept(wire);
    }
  }

  function settle(flight: Recovery) {
    if (recovery !== flight || !flight.ackReceived) return;
    if (flight.upgradeToSnapshot) {
      discardRecovery();
      if (flight.forceSnapshot) void subscribe("snapshot-recovery-gap");
      else void recover(true);
    } else if (flight.frameApplied) {
      discardRecovery();
      if (flight.followup) void recover();
    } else if (!flight.deadline) {
      flight.deadline = setTimeout(() => {
        if (recovery !== flight) return;
        discardRecovery();
        if (flight.forceSnapshot) void subscribe("recovery-frame-timeout");
        else void recover(true);
      }, FRAME_TIMEOUT_MS);
      flight.deadline.unref?.();
    }
  }

  async function recover(forceSnapshot = false) {
    if (!active || recovery) return;
    const { id: subscriptionId, seq, epoch: logEpoch } = active;
    const base = forceSnapshot || seq === null ? null : { logEpoch, seq };
    const flight: Recovery = {
      forceSnapshot: !base,
      ackReceived: false,
      frameApplied: false,
      upgradeToSnapshot: false,
      followup: false,
    };
    recovery = flight;
    try {
      const { ack } = await options.resync({
        ...target,
        subscriptionId,
        base,
        ...(!base ? { forceSnapshot: true } : {}),
      });
      if (recovery !== flight) return;
      if (ack.subscriptionId !== subscriptionId) {
        void subscribe("resync-ack-mismatch");
        return;
      }
      flight.ackReceived = true;
      flight.forceSnapshot ||= ack.mode === "snapshot";
      settle(flight);
    } catch (error) {
      if (recovery !== flight) return;
      logger.warn(undefined, `task index 补帧失败，重新订阅 topic=${topic}`, error);
      void subscribe("resync-failed");
    }
  }

  function gap(kind: TopicFrameDeliveryKind) {
    if (kind !== "recovery") {
      void recover();
    } else if (recovery?.forceSnapshot) {
      // same-sub 强制快照仍断档，不能继续拼接，改为这一侧的新订阅。
      void subscribe("force-recovery-gap");
    } else if (recovery) {
      recovery.upgradeToSnapshot = true;
      settle(recovery);
    }
  }

  function apply(frame: F, kind: TopicFrameDeliveryKind) {
    const subscription = active;
    if (!subscription) return;
    const { seq } = subscription;
    const flight = recovery;
    if (frame.payload.kind === "snapshot") {
      const epoch = frame.payload.snapshot.logEpoch;
      if (kind === "initial" && epoch !== subscription.epoch) {
        // 新旧进程可能复用 ID。旧快照不能抢占首帧 ordinal，否则低序号的新首帧也会被丢弃。
        assembler.clear();
        return;
      }
      if (kind === "online" && seq !== null && frame.toSeq <= seq) return;
      subscription.epoch = epoch;
    } else {
      if (kind === "online" && flight) {
        if (flight.frameApplied && frame.toSeq > (seq ?? 0)) flight.followup = true;
        return;
      }
      if (seq === null) return gap(kind);
      if (frame.toSeq <= seq) {
        // 更晚的快照已覆盖这批恢复增量，仍需结束本次恢复；普通重复帧直接忽略。
        if (kind === "recovery" && flight) {
          flight.frameApplied = true;
          settle(flight);
        }
        return;
      }
      if (frame.fromSeq !== seq) return gap(kind);
    }
    subscription.seq = frame.toSeq;
    options.apply(frame, subscription);
    if (kind === "recovery" && flight) {
      flight.frameApplied = true;
      settle(flight);
    }
  }

  function assemblyFault(fault: TopicWireAssemblyFault) {
    logger.warn(undefined, `task index 组帧失败 reason=${fault.reasonCode} topic=${topic}`);
    if (fault.deliveryKind === "online" && recovery) {
      recovery.followup ||= recovery.frameApplied;
      return;
    }
    // 坏 deliveryKind 不能把已有恢复卡在等待帧的状态。
    gap(fault.deliveryKind ?? (recovery ? "recovery" : "online"));
  }

  function scheduleExpiry() {
    clearTimeout(assemblyTimer);
    const expiry = assembler.nextExpiryAt;
    if (expiry === null) return;
    assemblyTimer = setTimeout(
      () => {
        for (const event of assembler.expire(Date.now())) {
          if (event.kind === "fault") assemblyFault(event.fault);
        }
        scheduleExpiry();
      },
      Math.max(0, expiry - Date.now()),
    );
    assemblyTimer.unref?.();
  }

  function accept(wire: TopicWireFrameCandidate) {
    if (wire.topic !== topic || stopped) return;
    if (wire.deliveryKind === "recovery" && !recovery) return;
    if (pending) {
      if (pending.overflow) return;
      pending.bytes += Buffer.byteLength(JSON.stringify(wire));
      if (pending.frames.length >= MAX_PENDING_FRAMES || pending.bytes > MAX_PENDING_BYTES) {
        pending.overflow = true;
        pending.frames.length = 0;
        logger.warn(undefined, `task index ACK 暂存超限，等待重订阅 topic=${topic}`);
      } else {
        pending.frames.push(wire);
      }
      return;
    }
    // 先检查所有权再组装：过期回复不能占用新 route 的分片预算或推进 ordinal。
    if (!active || wire.subscriptionId !== active.id) return;
    if (wire.deliveryKind === "initial" && active.seq !== null) return;
    const events = assembler.accept(wire);
    const fault = events.find((event) => event.kind === "fault");
    if (fault) {
      assembler.abort(topic, wire.subscriptionId);
      assemblyFault(fault.fault);
    } else {
      for (const event of events) {
        if (event.kind === "complete") apply(event.frame, event.deliveryKind);
      }
    }
    scheduleExpiry();
  }

  const listener = options.frames(accept);
  return {
    start() {
      void subscribe("initial");
    },
    stop(reason: "expired" | "closed") {
      if (stopped) {
        // 服务关闭后还在等 ACK，此间若收到换代通知便撤销同代清理资格。
        if (reason === "expired") stopped = reason;
        return;
      }
      stopped = reason;
      try {
        listener.dispose();
      } catch (error) {
        logger.warn(undefined, `释放 task index 监听失败 topic=${topic}`, error);
      }
      clearTimeout(retryTimer);
      if (pending) pending.frames.length = 0;
      const id = release();
      if (reason === "closed" && id) void unsubscribe(id);
      return pending?.request;
    },
  };
}
