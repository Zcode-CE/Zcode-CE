import type { AutomationRepo } from "@zcode/services/node";
import type { ZCodeAutomationRunOutcome } from "@zcode/shared";

interface CronRunLifecycleIdentity {
  runId: string;
  automationId: string;
  logWarn: (message: string, error: unknown) => void;
}

const MANUAL_CLAIM_HEARTBEAT_MS = 60_000;

export function startManualClaimHeartbeat(
  params: CronRunLifecycleIdentity & {
    repo: Pick<AutomationRepo, "touchManualClaim">;
    intervalMs?: number;
  },
): { dispose(): void } {
  const timer = setInterval(() => {
    void params.repo
      .touchManualClaim(params.runId)
      .catch((error) =>
        params.logWarn(
          `续租 manual automation claim 失败 automation=${params.automationId} runId=${params.runId}`,
          error,
        ),
      );
  }, params.intervalMs ?? MANUAL_CLAIM_HEARTBEAT_MS);
  return { dispose: () => clearInterval(timer) };
}

/** Host 只回写已接纳的 run，手动运行的终态与释放认领由仓库原子结算。 */
export async function recordCronRunOutcomeBestEffort(
  params: CronRunLifecycleIdentity & {
    repo: Pick<AutomationRepo, "markRunOutcome">;
    outcome: ZCodeAutomationRunOutcome;
    error?: string;
  },
): Promise<void> {
  try {
    await params.repo.markRunOutcome(params.runId, params.outcome, params.error);
  } catch (error) {
    params.logWarn(
      `回写定时任务运行结果失败 automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
}

/** 派发失败清理永不覆盖调用方持有的原始 dispatch error。 */
export async function settleManualDispatchFailureBestEffort(
  params: CronRunLifecycleIdentity & {
    repo: Pick<AutomationRepo, "settleManualDispatch">;
    dispatchError: unknown;
  },
): Promise<void> {
  const failure =
    params.dispatchError instanceof Error
      ? params.dispatchError.message
      : String(params.dispatchError);
  try {
    await params.repo.settleManualDispatch({ runId: params.runId, failure, now: Date.now() });
  } catch (error) {
    params.logWarn(
      `回写 manual automation 派发失败状态失败 automation=${params.automationId} runId=${params.runId}`,
      error,
    );
  }
}
