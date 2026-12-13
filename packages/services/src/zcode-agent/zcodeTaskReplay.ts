/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离任务订阅、运行代和工具回放生命周期。 */
import { Emitter, Event } from "@zcode/rpc";
import {
  createZCodeToolProjectionMemory,
  type InputId,
  type ZCodePersistedToolCall,
  type ZCodeSessionEvent,
  type ZCodeStreamEvent,
  type ZCodeToolProjectionMemory,
} from "@zcode/shared";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import type {
  IZCodeAgentService,
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentServiceEvent,
} from "./zcodeAgent.js";
import type { LiveToolProjection } from "./zcodeTaskMessageProjection.js";
import { asRecord, stringValue, taskKey, type TaskTarget } from "./zcodeTaskProjectionValues.js";

const MAX_LIVE_TOOL_PROJECTION_TASKS = 128;
const MAX_LIVE_TOOL_PROJECTION_TOOLS_PER_TASK = 2000;

type TaskSubscription = Parameters<IZCodeTaskService["onDynamicTaskEvent"]>[0];

interface TaskStreamSource {
  connect(): void;
  disconnect(): void;
}

/** 关联只属于本代订阅。排队 ACK 不改变正在投影的轮次。 */
export class TaskReplayTurns {
  private inputs?: Map<string, InputId>;
  private automations?: Map<InputId, string>;

  get active() {
    return !!this.inputs?.size;
  }

  inputFor(turnId: string | undefined) {
    return turnId ? this.inputs?.get(turnId) : undefined;
  }

  dispatch(inputId: InputId, automationId: string): void {
    (this.automations ??= new Map()).set(inputId, automationId);
  }

  forgetDispatch(inputId: InputId): void {
    this.automations?.delete(inputId);
  }

  start(turnId: string | undefined, inputId: InputId): string | undefined {
    if (turnId) (this.inputs ??= new Map()).set(turnId, inputId);
    // 旧端可能只回传 inputId。关联从实际派发保留到开始事件。
    const automationId = this.automations?.get(inputId);
    this.forgetDispatch(inputId);
    return automationId;
  }

  finish(turnId: string | undefined, inputId: InputId | undefined): void {
    if (inputId) this.forgetDispatch(inputId);
    if (turnId) this.inputs?.delete(turnId);
  }

  reset(): void {
    this.inputs?.clear();
    this.automations?.clear();
  }
}

interface TaskStream {
  emitter: Emitter<ZCodeStreamEvent>;
  turns?: TaskReplayTurns;
  sources?: Set<TaskStreamSource>;
  projectedEvents?: WeakSet<ZCodeAgentServiceEvent>;
}

export function createTaskReplay(
  agent: IZCodeAgentService,
  project: (
    target: TaskTarget,
    key: string,
    event: ZCodeAgentServiceEvent,
    turns: TaskReplayTurns,
  ) => void,
  isDisposed: () => boolean,
) {
  const streams = new Map<string, TaskStream>();
  const mirrors = new Map<string, TaskStream>();
  const generations = new Map<string, number>();
  const toolInputs = new Map<string, ZCodeToolProjectionMemory>();
  const liveTools = new Map<string, Map<string, LiveToolProjection>>();

  function getStream(registry: Map<string, TaskStream>, key: string): TaskStream {
    const existing = registry.get(key);
    if (existing) {
      // 多上游才需去重，保留到最后退订以覆盖订阅建立期间的缓冲。
      if (registry === streams) existing.projectedEvents ??= new WeakSet();
      return existing;
    }
    const stream: TaskStream = {
      emitter: new Emitter<ZCodeStreamEvent>({
        onDidRemoveLastListener() {
          // 退订只结束分发器，重连后仍需补全后台工具。
          if (registry.get(key) === stream) registry.delete(key);
        },
      }),
    };
    registry.set(key, stream);
    return stream;
  }

  function subscribe(
    target: TaskTarget,
    delivery: TaskSubscription["deliveryKind"],
  ): Event<ZCodeStreamEvent> {
    const key = taskKey(target);
    const replayable = delivery === "replayable";
    return (listener) => {
      if (isDisposed()) return Event.None(listener);
      const stream = getStream(streams, key);
      const local = stream.emitter.event(listener);
      const sources = (stream.sources ??= new Set());
      const turns = (stream.turns ??= new TaskReplayTurns());
      let disconnect: (() => void) | undefined;
      const source: TaskStreamSource = {
        connect() {
          if (disconnect) return;
          // 初次冷启动的 available 不重复订阅；换代后的旧回调不能借新订阅恢复写入。
          let active = true;
          const upstream = agent.onDynamicSessionEvent({
            workspacePath: target.workspacePath,
            workspaceIdentity: target.workspaceIdentity,
            sessionId: target.taskId,
            deliveryKind: replayable ? "web-remote-replayable" : "desktop-continuous",
            includeSnapshot: replayable,
          })((event) => {
            if (!active) return;
            // live 广播共享包装，重复投影会重复拼接 delta；独立重放不能按 eventId 去重。
            if (stream.projectedEvents?.has(event)) return;
            stream.projectedEvents?.add(event);
            project(target, key, event, turns);
          });
          disconnect = () => {
            active = false;
            disconnect = undefined;
            upstream.dispose();
          };
        },
        disconnect() {
          disconnect?.();
        },
      };
      sources.add(source);
      source.connect();
      return {
        dispose() {
          if (!sources.delete(source)) return;
          source.disconnect();
          local.dispose();
        },
      };
    };
  }

  function disconnect(stream: TaskStream): void {
    stream.turns?.reset();
    if (stream.sources) for (const source of stream.sources) source.disconnect();
  }

  function retire(key: string): void {
    toolInputs.delete(key);
    liveTools.delete(key);
    const stream = streams.get(key);
    if (!stream) return;
    // 索引已提交删除或 Agent 已确认销毁。先隔离旧流，迟到包不能重建工具表。
    streams.delete(key);
    disconnect(stream);
    stream.sources?.clear();
    stream.emitter.dispose();
  }

  function suspend(workspaceKey: string): void {
    const prefix = `${workspaceKey}\u0000`;
    // 最后一端退订后后台工具仍可在途，不能只遍历有监听者的任务。
    for (const key of toolInputs.keys()) if (key.startsWith(prefix)) toolInputs.delete(key);
    for (const key of liveTools.keys()) if (key.startsWith(prefix)) liveTools.delete(key);
    for (const [key, stream] of streams) if (key.startsWith(prefix)) disconnect(stream);
  }

  function reconnect(workspaceKey: string): void {
    const prefix = `${workspaceKey}\u0000`;
    for (const [key, stream] of streams) {
      if (!key.startsWith(prefix) || !stream.sources) continue;
      for (const source of stream.sources) source.connect();
    }
  }

  function onLifecycle({ workspaceKey, runtimeIdentity, state }: ZCodeAgentRuntimeLifecycleEvent) {
    if (isDisposed()) return;
    // disposeWorkspace 的完成不代表旧代退出。只认 Agent 的运行代通知，不主动拉起进程。
    const current = generations.get(workspaceKey);
    const { generation } = runtimeIdentity;
    if (state === "unavailable") {
      if (current !== undefined && current !== generation) return;
      generations.delete(workspaceKey);
      suspend(workspaceKey);
      return;
    }
    if (current !== undefined && current >= generation) return;
    if (current !== undefined) suspend(workspaceKey);
    generations.set(workspaceKey, generation);
    reconnect(workspaceKey);
  }

  const lifecycle = agent.onAgentRuntimeLifecycle
    ? agent.onAgentRuntimeLifecycle(onLifecycle)
    : agent.onAgentRuntimeRestarted?.(({ workspaceKey }) => {
        if (isDisposed()) return;
        suspend(workspaceKey);
        reconnect(workspaceKey);
      });

  function toolMemory(
    key: string,
    type: ZCodeSessionEvent["type"],
    payload: Record<string, unknown>,
  ) {
    if (!stringValue(payload.toolCallId)) return;
    let memory = toolInputs.get(key);
    // 中途订阅收到的无名进度/结果只读已有元数据。
    if (!memory && (type !== "tool.updated" || payload.toolName !== undefined)) {
      memory = createZCodeToolProjectionMemory();
      toolInputs.set(key, memory);
    }
    return memory;
  }

  function releaseEmpty(key: string, memory: ZCodeToolProjectionMemory): void {
    if (
      !memory.streamingToolInputById?.size &&
      !memory.completeToolInputById?.size &&
      !memory.toolNameById?.size
    ) {
      toolInputs.delete(key);
    }
  }

  function clearStreamingInput(key: string): void {
    // 轮次终态不等于后台工具终态。保留仍待结果的完整输入和工具名。
    const memory = toolInputs.get(key);
    if (!memory) return;
    memory.streamingToolInputById?.clear();
    releaseEmpty(key, memory);
  }

  function rememberTool(key: string, event: ZCodeStreamEvent): void {
    if (event.type !== "tool_call" && event.type !== "tool_call_update") return;
    let projection = liveTools.get(key);
    if (!projection) {
      projection = new Map();
      liveTools.set(key, projection);
      if (liveTools.size > MAX_LIVE_TOOL_PROJECTION_TASKS) {
        const oldest = liveTools.keys().next().value;
        if (oldest !== undefined) liveTools.delete(oldest);
      }
    }
    const existing = projection.get(event.toolId);
    const previous = existing?.tool;
    const parentToolUseId = event.parentToolUseId ?? existing?.parentToolUseId ?? null;
    const raw = normalizeLiveToolRaw(event.raw, event.toolId, parentToolUseId);
    const toolName = event.toolName ?? previous?.toolName;
    const tool: ZCodePersistedToolCall =
      event.type === "tool_call"
        ? {
            ...previous,
            toolName,
            title: event.title ?? previous?.title ?? event.toolName,
            kind: event.kind ?? previous?.kind ?? event.toolName,
            input: event.input,
            raw,
          }
        : {
            ...previous,
            toolName,
            title: event.title ?? previous?.title ?? event.toolName ?? event.kind,
            kind: event.kind ?? previous?.kind ?? toolName,
            input: event.input !== undefined ? event.input : previous?.input,
            output: event.content !== undefined ? event.content : previous?.output,
            error: event.error ?? previous?.error,
            raw,
            status: persistedStatusFromToolUpdate(event.status) ?? previous?.status,
          };
    // 覆写不改变首次插入顺序；淘汰与快照合并都按此顺序。
    projection.set(event.toolId, { parentToolUseId, tool, toolId: event.toolId });
    if (projection.size > MAX_LIVE_TOOL_PROJECTION_TOOLS_PER_TASK) {
      const oldest = projection.keys().next().value;
      if (oldest !== undefined) projection.delete(oldest);
    }
  }

  return {
    subscribe,
    mirror(taskId: string): Event<ZCodeStreamEvent> {
      return (listener) => getStream(mirrors, taskId).emitter.event(listener);
    },
    emit(target: TaskTarget, event: ZCodeStreamEvent, key = taskKey(target)): void {
      streams.get(key)?.emitter.fire(event);
      mirrors.get(target.taskId)?.emitter.fire(event);
    },
    turnsFor: (key: string) => streams.get(key)?.turns,
    generation: (workspaceKey: string) => generations.get(workspaceKey),
    toolMemory,
    releaseEmpty,
    clearStreamingInput,
    rememberTool,
    toolsFor: (key: string): ReadonlyMap<string, LiveToolProjection> | undefined =>
      liveTools.get(key),
    resetTurn(key: string) {
      liveTools.delete(key);
      clearStreamingInput(key);
    },
    retire,
    get taskEmitters() {
      return streams.size;
    },
    get toolMemoryTasks() {
      return toolInputs.size;
    },
    dispose() {
      lifecycle?.dispose();
      generations.clear();
      toolInputs.clear();
      liveTools.clear();
      for (const stream of streams.values()) {
        disconnect(stream);
        stream.emitter.dispose();
      }
      for (const stream of mirrors.values()) stream.emitter.dispose();
      streams.clear();
      mirrors.clear();
    },
  };
}

function normalizeLiveToolRaw(raw: unknown, toolId: string, parentToolUseId: string | null) {
  const record = asRecord(raw);
  const base = Object.keys(record).length > 0 ? record : raw === undefined ? {} : { raw };
  const parent =
    stringValue(record.parentToolUseId) ?? stringValue(record.parentToolCallId) ?? parentToolUseId;
  return {
    ...base,
    toolCallId: stringValue(record.toolCallId) ?? toolId,
    ...(parent ? { parentToolCallId: stringValue(record.parentToolCallId) ?? parent } : {}),
  };
}

function persistedStatusFromToolUpdate(
  status: Extract<ZCodeStreamEvent, { type: "tool_call_update" }>["status"],
): ZCodePersistedToolCall["status"] | undefined {
  return status === "completed" ||
    status === "failed" ||
    status === "denied" ||
    status === "stopped"
    ? status
    : undefined;
}
