import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  zcodeAutomationCreateParamsSchema,
  zcodeAutomationBotDeliveryTargetSchema,
  type ZCodeAutomationBotDeliveryTarget,
} from "@zcode/shared";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";

const DELIVERY_TARGET: ZCodeAutomationBotDeliveryTarget = {
  provider: "feishu",
  botId: "bot-9f3c",
  providerUserId: "ou_123456",
  chatType: "private",
};

async function openStore(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "bot-delivery-"));
  const path = join(dir, "index.sqlite");
  const repo = new AutomationRepo(path);
  const db = new DatabaseSync(path);
  t.after(async () => {
    db.close();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });
  const readTarget = (id: string) => {
    const row = db
      .prepare("SELECT bot_delivery_target AS target FROM automations WHERE automation_id = ?")
      .get(id);
    assert.ok(row);
    return row.target;
  };
  return { repo, service: new AutomationService(repo), db, readTarget };
}

const params = {
  title: "每日构建",
  cronExpr: "* * * * *",
  prompt: "每日构建摘要",
  workspacePath: "/workspace",
  recurring: true,
  targetTaskId: "chat-session",
};

test("旧协议显式带地址，服务创建、编辑和直接持久化都不新增目标", async (t) => {
  const { repo, service, readTarget } = await openStore(t);
  const input = zcodeAutomationCreateParamsSchema.parse({
    cronExpr: params.cronExpr,
    prompt: params.prompt,
    botDeliveryTarget: DELIVERY_TARGET,
  });
  const legacy = { ...params, botDeliveryTarget: input.botDeliveryTarget };
  const created = await service.create(legacy);
  assert.equal(readTarget(created.automationId), null);
  const edit = { title: "每周构建", botDeliveryTarget: DELIVERY_TARGET };
  const updated = await service.update(created.automationId, edit, params);
  assert.ok(updated);
  assert.equal(updated.title, edit.title);
  assert.equal(updated.targetTaskId, params.targetTaskId);
  assert.equal(readTarget(created.automationId), null);
  assert.equal("botDeliveryTarget" in updated, false);
  assert.equal(await service.get(created.automationId, { workspacePath: "/other" }), null);

  const direct = await repo.create(legacy, { nextRunAt: 1 });
  assert.equal(readTarget(direct.automationId), null);
  await repo.update(direct.automationId, edit);
  assert.equal(readTarget(direct.automationId), null);
});

test("历史目标原样留库，编辑、计划认领与立即运行均不用作投递地址", async (t) => {
  const { repo, service, db, readTarget } = await openStore(t);
  for (const raw of [JSON.stringify(DELIVERY_TARGET), "{not json"]) {
    const { automationId } = await repo.create(params, { nextRunAt: 1 });
    db.prepare("UPDATE automations SET bot_delivery_target = ? WHERE automation_id = ?").run(
      raw,
      automationId,
    );
    const edit = { title: "编辑后", botDeliveryTarget: { ...DELIVERY_TARGET, botId: "other" } };
    const updated = await service.update(automationId, edit, params);
    assert.ok(updated);
    assert.equal(updated.title, edit.title);
    assert.equal("botDeliveryTarget" in updated, false);
    assert.equal(readTarget(automationId), raw);

    const [claimed] = await repo.claimDue(1);
    assert.ok(claimed);
    assert.equal(claimed.automationId, automationId);
    assert.equal("botDeliveryTarget" in claimed, false);
    await repo.releaseClaim(automationId);
    const manual = await service.runNow(automationId, params);
    assert.ok(manual);
    assert.equal(manual.automation.targetTaskId, params.targetTaskId);
    assert.equal("botDeliveryTarget" in manual.automation, false);
    assert.equal(readTarget(automationId), raw);
  }
});

test("创建定时任务只接受协议声明的字段", () => {
  // v1 schema 只含协议面字段（workspace 由 host 从 session 注入，不在协议面）。
  const protocolParams = {
    cronExpr: "* * * * *",
    prompt: "每日构建摘要",
    botDeliveryTarget: DELIVERY_TARGET,
  };
  assert.deepEqual(
    zcodeAutomationCreateParamsSchema.parse(protocolParams).botDeliveryTarget,
    DELIVERY_TARGET,
  );
  const rejected = zcodeAutomationCreateParamsSchema.safeParse({
    ...protocolParams,
    surprisesAreRejected: true,
  });
  assert.equal(rejected.success, false);
});

test("zcodeAutomationBotDeliveryTargetSchema 本体校验：四字段缺一不可", () => {
  assert.ok(
    zcodeAutomationBotDeliveryTargetSchema.safeParse(DELIVERY_TARGET).success,
    "合法目标必须通过",
  );
  for (const key of ["provider", "botId", "providerUserId", "chatType"] as const) {
    const partial = { ...DELIVERY_TARGET } as Record<string, unknown>;
    delete partial[key];
    assert.equal(
      zcodeAutomationBotDeliveryTargetSchema.safeParse(partial).success,
      false,
      "缺 " + key + " 必须拒绝",
    );
  }
});
