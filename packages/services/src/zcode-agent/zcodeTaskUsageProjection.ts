/* Modified by ZCode: 从 zcodeTaskServiceAdapter.ts 分离模型和上下文用量投影，沿用旧 task 协议。 */
import {
  zcodeContextUsageBreakdownSchema,
  zcodeTaskNetworkDebugStatusFromPayload,
  type InputId,
  type TraceId,
  type ZCodeSessionStateSnapshot,
  type ZCodeStreamEvent,
  type ZCodeUsage,
} from "@zcode/shared";
import {
  asRecord,
  nonNegativeIntegerValue,
  numberValue,
  stringValue,
} from "./zcodeTaskProjectionValues.js";

type ContextUsageUpdate = Pick<
  Extract<ZCodeStreamEvent, { type: "usage_update" }>,
  "used" | "size" | "cost" | "cache" | "breakdown"
>;

export function contextUsageFromSnapshot(
  snapshot: ZCodeSessionStateSnapshot,
): ContextUsageUpdate | undefined {
  const runtimeUsage = snapshot.runtime.contextUsage;
  if (!runtimeUsage || runtimeUsage.size <= 0 || runtimeUsage.used <= 0) {
    const { contextWindow, contextUsed } = snapshot.projection;
    if (contextWindow <= 0 || contextUsed <= 0) return undefined;
    return { used: contextUsed, size: contextWindow, cost: null };
  }
  // session resume 时 protocol projection 可能还没重放主轮次 usage。
  // runtime.contextUsage 来自持久化 assistant token 记录，应优先用于恢复旧 task UI。
  return {
    used: runtimeUsage.used,
    size: runtimeUsage.size,
    cost: runtimeUsage.cost ?? null,
    ...(runtimeUsage.cache ? { cache: runtimeUsage.cache } : {}),
    ...(runtimeUsage.breakdown ? { breakdown: runtimeUsage.breakdown } : {}),
  };
}

// 同一条 session.updated 可以同时包含三种事件。累计用量、网络状态、上下文按旧顺序投递。
export function projectTaskModelEvents(
  taskId: string,
  traceId: TraceId,
  inputId: InputId | undefined,
  eventId: string | undefined,
  payload: Record<string, unknown>,
  projection: Record<string, unknown>,
): ZCodeStreamEvent[] {
  const events: ZCodeStreamEvent[] = [];
  const querySource = stringValue(payload.querySource);
  if (
    "usage" in payload &&
    (stringValue(payload.stopReason) !== undefined ||
      "contextWindow" in payload ||
      querySource !== undefined)
  ) {
    const usage = usageFromPayload(payload.usage);
    if (usage && usage.totalTokens > 0) {
      const queryId = stringValue(payload.queryId);
      // 累计 Token 要跟随每次模型完成实时更新，而不是等 task_complete 的整轮汇总；
      // eventId 是 protocol 流的稳定单事件标识，用它去重可避免前后台 monitor 重复记账。
      const eventKey =
        eventId ??
        `${traceId}:${inputId ?? "no-input"}:${queryId ?? "no-query"}:${querySource ?? "unknown"}:${usage.inputTokens}:` +
          `${usage.outputTokens}:${usage.totalTokens}`;
      events.push({
        type: "task_token_usage_delta",
        taskId,
        traceId,
        ...(inputId ? { inputId } : {}),
        ...(queryId ? { queryId } : {}),
        eventKey,
        ...(eventId ? { eventId } : {}),
        ...(querySource ? { querySource } : {}),
        usage,
      });
    }
  }
  const networkDebugStatus = zcodeTaskNetworkDebugStatusFromPayload({
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    ...(eventId ? { eventId } : {}),
    payload,
  });
  if (networkDebugStatus) {
    events.push(networkDebugStatus);
  }
  const size = numberValue(payload.contextWindow ?? projection.contextWindow);
  if (size === undefined || size <= 0) return events;

  // 标题、压缩等 sidecar 的模型用量不能覆盖主会话上下文，但仍允许显式投影值。
  const mainTurn = querySource === undefined || querySource === "main_turn";
  const usage = mainTurn ? asRecord(payload.usage) : undefined;
  const used =
    (usage && contextUsageTokensFromPayload(usage)) ??
    numberValue(payload.contextUsed ?? projection.contextUsed);
  // 0 是初始化或异常兜底，不产生可见 meter。
  if (used === undefined || used <= 0) return events;
  const update: Extract<ZCodeStreamEvent, { type: "usage_update" }> = {
    type: "usage_update",
    taskId,
    traceId,
    ...(inputId ? { inputId } : {}),
    used,
    size,
    cost: null,
  };
  if (usage) {
    const cache = contextCacheUsageFromPayload(payload, usage);
    if (cache) update.cache = cache;
    if (payload.contextUsageBreakdown !== undefined) {
      const parsed = zcodeContextUsageBreakdownSchema.safeParse(payload.contextUsageBreakdown);
      if (parsed.success && parsed.data.length > 0) update.breakdown = parsed.data;
    }
  }
  events.push(update);
  return events;
}

function contextUsageTokensFromPayload(usage: Record<string, unknown>): number | undefined {
  const inputTokens = positiveIntegerValue(usage.inputTokens ?? usage.input);
  if (inputTokens !== undefined) {
    // AI SDK v6 已把 Anthropic cache read/write 并入 inputTokens。
    // adapter 只需要加 output；再加 cacheReadTokens 会把输入栏 context meter 算大。
    return inputTokens + (nonNegativeIntegerValue(usage.outputTokens ?? usage.output) ?? 0);
  }

  const totalTokens = positiveIntegerValue(usage.totalTokens ?? usage.total);
  if (totalTokens !== undefined) {
    return totalTokens;
  }

  const cacheTokens =
    (nonNegativeIntegerValue(usage.cachedReadTokens ?? usage.cacheReadTokens) ?? 0) +
    (nonNegativeIntegerValue(usage.cachedWriteTokens ?? usage.cacheWriteTokens) ?? 0);
  return cacheTokens > 0
    ? cacheTokens + (nonNegativeIntegerValue(usage.outputTokens ?? usage.output) ?? 0)
    : undefined;
}

function positiveIntegerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function contextCacheUsageFromPayload(
  payload: Record<string, unknown>,
  usage: Record<string, unknown>,
): ContextUsageUpdate["cache"] {
  const aggregate = payload.cacheHit ? asRecord(payload.cacheHit) : undefined;
  if (aggregate && Object.keys(aggregate).length > 0) {
    const inputTokens = nonNegativeIntegerValue(aggregate.inputTokens) ?? 0;
    const cacheReadTokens = nonNegativeIntegerValue(aggregate.cacheReadTokens) ?? 0;
    const cacheWriteTokens = nonNegativeIntegerValue(aggregate.cacheWriteTokens) ?? 0;
    const latestHitRate = numberValue(aggregate.latestHitRate);
    const hitRate = numberValue(aggregate.hitRate);
    const hitRateRequestCount = nonNegativeIntegerValue(aggregate.hitRateRequestCount);
    const totalInputTokens = nonNegativeIntegerValue(aggregate.totalInputTokens);
    const totalCacheReadTokens = nonNegativeIntegerValue(aggregate.totalCacheReadTokens);
    const totalCacheWriteTokens = nonNegativeIntegerValue(aggregate.totalCacheWriteTokens);
    return {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(latestHitRate !== undefined ? { latestHitRate: Math.max(0, latestHitRate) } : {}),
      ...(hitRateRequestCount !== undefined ? { hitRateRequestCount } : {}),
      ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
      ...(totalCacheReadTokens !== undefined ? { totalCacheReadTokens } : {}),
      ...(totalCacheWriteTokens !== undefined ? { totalCacheWriteTokens } : {}),
      hitRate: hitRate !== undefined ? Math.max(0, hitRate) : null,
    };
  }

  const hasCacheRead = "cachedReadTokens" in usage || "cacheReadTokens" in usage;
  const hasCacheWrite = "cachedWriteTokens" in usage || "cacheWriteTokens" in usage;
  const hasHitRate = "cacheHitRate" in usage || "hitRate" in usage;
  if (!hasCacheRead && !hasCacheWrite && !hasHitRate) {
    return undefined;
  }
  const inputTokens = nonNegativeIntegerValue(usage.inputTokens ?? usage.input) ?? 0;
  const cacheReadTokens =
    nonNegativeIntegerValue(usage.cachedReadTokens ?? usage.cacheReadTokens) ?? 0;
  const cacheWriteTokens =
    nonNegativeIntegerValue(usage.cachedWriteTokens ?? usage.cacheWriteTokens) ?? 0;
  const explicitHitRate = numberValue(usage.cacheHitRate ?? usage.hitRate);
  // 缺少 provider 命中率时由输入和命中数回算。只有聚合值能区分最近和累计命中率。
  const hitRate =
    explicitHitRate !== undefined
      ? Math.max(0, explicitHitRate)
      : inputTokens > 0
        ? cacheReadTokens / inputTokens
        : null;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, latestHitRate: hitRate, hitRate };
}

// 与上下文不同，账本接受有限数、优先显式 total（含 0）。空记录和字段值为 0 的记录不能混同。
export function usageFromPayload(value: unknown): ZCodeUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const usage = value as Record<string, unknown>;
  if (Object.keys(usage).length === 0) {
    return undefined;
  }
  const inputTokens = numberValue(usage.inputTokens ?? usage.input) ?? 0;
  const outputTokens = numberValue(usage.outputTokens ?? usage.output) ?? 0;
  const reasoningTokens = numberValue(usage.reasoningTokens ?? usage.reasoning);
  const cachedInputTokens = numberValue(usage.cachedReadTokens ?? usage.cacheReadTokens);
  const cachedWriteInputTokens = numberValue(usage.cachedWriteTokens ?? usage.cacheWriteTokens);
  const inputSideTokens =
    inputTokens > 0 ? inputTokens : (cachedInputTokens ?? 0) + (cachedWriteInputTokens ?? 0);
  const totalTokens =
    numberValue(usage.totalTokens ?? usage.total) ?? inputSideTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    reasoningTokens,
    cachedInputTokens,
    cachedWriteInputTokens,
  };
}
