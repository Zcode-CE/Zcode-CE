import { computeAutomationNextRunAt, type AutomationRepo } from "@zcode/services/node";
import { parseAutomationRunId } from "@zcode/shared";
import type { MainToSchedulerMessage } from "./schedulerProtocol.js";

/** 重启后也能按稳定 runId 结算。接纳回执不是执行终态，手动运行继续持锁直至 Host 收到终态。 */
export async function settleCronDispatchResult(
  repo: AutomationRepo,
  msg: Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>,
  now: number,
): Promise<void> {
  const { runId } = msg;
  const identity = parseAutomationRunId(runId);
  if (!identity) return;
  const error = msg.error ?? "dispatch failed";
  if (identity.trigger === "manual") {
    await repo.settleManualDispatch({
      runId,
      now,
      ...(msg.ok ? { sessionId: msg.sessionId } : { failure: error }),
    });
    return;
  }
  const automation = await repo.get(identity.automationId);
  if (!automation) return;
  await repo.settleScheduledDispatch({
    runId,
    automationId: identity.automationId,
    now,
    nextRunAt: computeAutomationNextRunAt(automation, now),
    ...(msg.ok
      ? { sessionId: msg.sessionId }
      : { failure: { kind: msg.failureKind ?? "transient", error } }),
  });
}
