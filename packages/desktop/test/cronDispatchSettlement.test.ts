import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  AutomationRepo,
  AutomationService,
  CLAIM_STALE_MS,
  DISPATCH_MAX_ATTEMPTS,
  computeRetryAt,
} from "@zcode/services/node";
import { recordCronRunOutcomeBestEffort } from "../src/host/cronRunLifecycle.js";
import { settleCronDispatchResult } from "../src/scheduler/cronDispatchSettlement.js";

const DUE = Date.UTC(2026, 0, 5, 9);
const MINUTE = 60_000;

async function openTask(t: TestContext, limits?: { maxRuns?: number; endAt?: number }) {
  const dir = await mkdtemp(join(tmpdir(), "cron-settle-"));
  const path = join(dir, "index.sqlite");
  // 管理端和 scheduler 使用独立连接，暂停不能只在当前对象的快照里生效。
  const scheduler = new AutomationRepo(path);
  const host = new AutomationRepo(path);
  const service = new AutomationService(host);
  t.after(async () => {
    host.close();
    scheduler.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { automationId, workspaceKey } = await host.create(
    {
      title: "构建",
      cronExpr: "* * * * *",
      prompt: "汇总构建",
      workspacePath: "/workspace",
      targetTaskId: "chat-session",
      recurring: limits?.maxRuns === undefined,
      ...limits,
    },
    { nextRunAt: DUE },
  );
  const run = {
    automationId,
    workspaceKey,
    runId: `${automationId}:${DUE}`,
    scheduledAt: DUE,
    trigger: "schedule" as const,
  };
  async function claim(now = DUE) {
    const [claimed] = await scheduler.claimDue(now);
    assert.equal(claimed?.automationId, automationId);
    assert.equal(claimed.nextRunAt, DUE);
    await scheduler.upsertRunClaimed(run);
  }
  const ack = {
    type: "cron-dispatch-result" as const,
    runId: run.runId,
    ok: true,
    sessionId: "chat-session",
  };
  return { scheduler, service, host, run, ack, automationId, claim };
}

test("派发中暂停：成功只记一次且推进计划，重复或矛盾回执不能重启任务", async (t) => {
  const { scheduler, service, host, automationId, claim, ack } = await openTask(t);
  await claim();
  await service.setEnabled(automationId, false);
  await settleCronDispatchResult(scheduler, ack, DUE);
  await settleCronDispatchResult(scheduler, ack, DUE + 1);
  await settleCronDispatchResult(scheduler, { ...ack, ok: false }, DUE + 2);
  const task = await service.get(automationId);
  assert.equal(task?.lifecycleStatus, "paused");
  assert.equal(task.enabled, false);
  assert.equal(task.runCount, 1);
  assert.equal(task.nextRunAt, DUE + MINUTE);
  assert.equal(task.retryAt, undefined);
  assert.equal((await host.getRun(ack.runId))?.dispatchStatus, "dispatched");
  assert.deepEqual(await scheduler.claimDue(DUE + MINUTE), []);
  await service.setEnabled(automationId, true);
  const [resumed] = await scheduler.claimDue(DUE + MINUTE);
  assert.equal(resumed?.automationId, automationId);
});

for (const failureKind of ["transient", "permanent"] as const) {
  test(`派发中暂停：${failureKind} 失败保留暂停和错误，不自动重试`, async (t) => {
    const { scheduler, service, automationId, claim, ack } = await openTask(t);
    await claim();
    await service.setEnabled(automationId, false);
    const failure = { ...ack, ok: false, error: "unavailable", failureKind };
    await settleCronDispatchResult(scheduler, failure, DUE);
    await settleCronDispatchResult(scheduler, ack, DUE + 1);
    const task = await service.get(automationId);
    assert.equal(task?.lifecycleStatus, "paused");
    assert.equal(task.enabled, false);
    assert.equal(task.lastError, failure.error);
    assert.equal(task.runCount, 0);
    assert.deepEqual(await scheduler.claimDue(DUE + MINUTE), []);
  });
}

for (const ok of [true, false]) {
  test(`最后一次重试中暂停：${ok ? "成功" : "退避耗尽"}不重新启用`, async (t) => {
    const { scheduler, service, automationId, claim, ack } = await openTask(t);
    let now = DUE;
    for (let attempt = 1; attempt < DISPATCH_MAX_ATTEMPTS; attempt++) {
      await claim(now);
      await settleCronDispatchResult(scheduler, { ...ack, ok: false }, now);
      now = computeRetryAt(now, attempt);
      assert.deepEqual(await scheduler.claimDue(now - 1), []);
    }
    await claim(now);
    await service.setEnabled(automationId, false);
    await settleCronDispatchResult(scheduler, { ...ack, ok }, now);
    const task = await service.get(automationId);
    assert.equal(task?.lifecycleStatus, "paused");
    assert.equal(task.runCount, ok ? 1 : 0);
    assert.equal(task.retryAt, undefined);
    assert.deepEqual(await scheduler.claimDue(now + MINUTE), []);
  });
}

for (const limits of [{ maxRuns: 1 }, { endAt: DUE }]) {
  test(`暂停时已接纳的最后一次执行如实完成：${Object.keys(limits)[0]}`, async (t) => {
    const { scheduler, service, automationId, claim, ack } = await openTask(t, limits);
    await claim();
    await service.setEnabled(automationId, false);
    await settleCronDispatchResult(scheduler, ack, DUE + 1);
    await service.setEnabled(automationId, true);
    const task = await service.get(automationId);
    assert.equal(task?.lifecycleStatus, "completed");
    assert.equal(task.runCount, 1);
    assert.equal(task.enabled, false);
    assert.equal(task.nextRunAt, undefined);
    assert.deepEqual(await scheduler.claimDue(DUE + MINUTE), []);
  });
}

test("立即运行终态先于 ACK，暂停不丢失，手动次数不消耗计划上限", async (t) => {
  const { scheduler, service, host, automationId, ack } = await openTask(t, { maxRuns: 1 });
  const manual = await service.runNow(automationId);
  assert.ok(manual);
  await service.setEnabled(automationId, false);
  await recordCronRunOutcomeBestEffort({
    repo: host,
    ...manual.run,
    outcome: "failed",
    error: "turn failed",
    logWarn: (message) => assert.fail(message),
  });
  const accepted = { ...ack, runId: manual.run.runId };
  await settleCronDispatchResult(scheduler, accepted, DUE);
  await settleCronDispatchResult(scheduler, accepted, DUE);
  const task = await service.get(automationId);
  assert.equal(task?.lifecycleStatus, "paused");
  assert.equal(task.runCount, 1);
  assert.equal(task.nextRunAt, DUE);
  assert.equal(await host.getScheduledRunCount(automationId), 0);
  assert.equal((await host.getRun(accepted.runId))?.error, "turn failed");
  assert.deepEqual(await scheduler.claimDue(DUE + MINUTE), []);
  assert.ok(await service.runNow(automationId), "实际终态应释放手动认领");
});

test("旧手动回执和重复终态不释放新认领，手动失败不改暂停计划", async (t) => {
  const { scheduler, service, host, automationId, ack } = await openTask(t);
  const old = await service.runNow(automationId);
  assert.ok(old);
  const accepted = { ...ack, runId: old.run.runId };
  await settleCronDispatchResult(scheduler, accepted, DUE);
  assert.equal(await service.runNow(automationId), null, "接纳不等于终态");
  await host.markRunOutcome(old.run.runId, "succeeded");
  const current = await service.runNow(automationId);
  assert.ok(current);
  await service.setEnabled(automationId, false);
  await host.markRunOutcome(old.run.runId, "failed");
  await settleCronDispatchResult(scheduler, { ...accepted, ok: false }, DUE);
  assert.equal((await host.getRun(old.run.runId))?.outcome, "succeeded");
  assert.equal(await service.runNow(automationId), null, "旧回执不能释放当前运行");
  await settleCronDispatchResult(scheduler, { ...ack, runId: current.run.runId, ok: false }, DUE);
  const task = await service.get(automationId);
  assert.equal(task?.lifecycleStatus, "paused");
  assert.equal(task.runCount, 1);
  assert.equal(task.nextRunAt, DUE);
  assert.ok(await service.runNow(automationId), "手动派发失败应释放本次认领");
});

test("计划认领超时后已手动运行：迟到的计划 ACK 不释放手动锁", async (t) => {
  const { scheduler, service, host, automationId, claim, ack } = await openTask(t);
  await claim();
  await service.setEnabled(automationId, false);
  const now = DUE + CLAIM_STALE_MS + 1;
  const manual = await host.runNow(automationId, { now });
  assert.ok(manual);
  await settleCronDispatchResult(scheduler, ack, now);
  assert.equal(await host.runNow(automationId, { now }), null);
  await host.markRunOutcome(manual.run.runId, "stopped");
  assert.ok(await host.runNow(automationId, { now }));
  assert.equal((await service.get(automationId))?.lifecycleStatus, "paused");
});

test("删除后不因成功、失败、重试或迟到终态重建任务和已删除的运行记录", async (t) => {
  const { scheduler, service, host, automationId, claim, run, ack } = await openTask(t);
  await claim();
  await service.delete(automationId);
  await settleCronDispatchResult(scheduler, { ...ack, ok: false }, DUE);
  await settleCronDispatchResult(scheduler, ack, DUE);
  await service.deleteRun(run.runId);
  await recordCronRunOutcomeBestEffort({
    ...run,
    repo: host,
    outcome: "succeeded",
    logWarn: (message) => assert.fail(message),
  });
  await scheduler.upsertRunClaimed(run);
  assert.equal(await service.get(automationId), null);
  assert.equal(await host.getRun(run.runId), null);
  assert.deepEqual(await scheduler.claimDue(DUE + MINUTE), []);
});
