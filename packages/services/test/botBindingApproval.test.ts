import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BOT_TASK_BROADCAST_CHANNEL,
  DEFAULT_BOT_COMMANDS,
  type BotActor,
  type BotConfig,
  type BotContextState,
  type BotTaskBroadcastPayload,
} from "@zcode/shared";
import { createBotsService } from "../src/bots/botsService.js";
import { BotsRepo } from "../src/bots/repo.js";
import { createPermissionSelection } from "../src/bots/selectionPrompts.js";
import { setDataBaseDir } from "../src/paths.js";
import type { IZCodeTaskService } from "../src/session/zcodeTaskService.js";

const botId = "target";
const workspacePath = "/project";
const actor: BotActor = {
  provider: "webhook",
  botId,
  providerUserId: "owner",
  chatType: "private",
};
const bot: BotConfig = {
  id: botId,
  name: botId,
  enabled: true,
  provider: actor.provider,
  providerUserId: actor.providerUserId,
  webhookSecretRef: "webhook",
  allowedWorkspaces: [workspacePath, "/second"],
  allowedCommands: DEFAULT_BOT_COMMANDS,
  currentOptions: {},
  replyMode: "assistant_changes",
};

function permission(requestId = "p") {
  return createPermissionSelection(
    {
      type: "permission_request",
      taskId: "task",
      traceId: "run",
      requestId,
      description: "Write",
      kind: "Write",
      raw: {},
      options: [
        {
          optionId: "deny",
          kind: "deny",
          name: "Deny",
          response: { decision: "deny", reason: "declined" },
        },
        { optionId: "once", kind: "allow", name: "Allow", response: { decision: "allow" } },
        {
          optionId: "always",
          kind: "allow",
          name: "Always allow",
          response: { decision: "allow", reason: "remember" },
        },
      ],
    },
    workspacePath,
    "en-US",
  );
}

type Respond = IZCodeTaskService["respondPermission"];

// 使用真实 v3 仓库；Webhook 没有出站 URL，只有运行时应答点可控。
async function setup(t: TestContext, respond: Respond = async () => true) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-bot-consent-"));
  setDataBaseDir(dir);
  const repo = new BotsRepo();
  await repo.writeConfig({ version: 3, bots: [bot] });
  const context: BotContextState = {
    botId,
    workspacePath,
    workspaceId: workspacePath,
    mode: "task",
    activeTaskId: "task",
    privateBindingId: "original",
    pendingPermissionOptions: permission().pendingPermissionOptions,
    updatedAt: 1,
  };
  const put = (changes: Partial<BotContextState>) =>
    repo.writeState({ version: 3, bots: { [botId]: { ...context, ...changes } } });
  await put({});
  const calls: Parameters<Respond>[0][] = [];
  const resolved: BotTaskBroadcastPayload[] = [];
  const service = createBotsService({
    repo,
    runStartupBackgroundTasks: false,
    credentialService: {
      load: async () => "fixture",
      save: async () => {},
      delete: async () => {},
    },
    modelSelectionService: { getView: async () => ({}) } as never,
    settingService: { get: async () => ({ locale: "en-US" }) } as never,
    broadcastService: {
      async send({ channel, payload }: { channel: string; payload: BotTaskBroadcastPayload }) {
        if (channel === BOT_TASK_BROADCAST_CHANNEL && payload.event === "permission_resolved")
          resolved.push(payload);
      },
    } as never,
    zcodeTaskService: {
      respondPermission(params: Parameters<Respond>[0]) {
        calls.push(params);
        return respond(params);
      },
    } as never,
  });
  t.after(async () => {
    try {
      await service.disposeAllAndWait();
    } finally {
      setDataBaseDir(null);
      await rm(dir, { recursive: true, force: true });
    }
  });
  const send = async (text: string, from: Partial<BotActor> = {}) =>
    (await service.handleInboundMessage({ botId, actor: { ...actor, ...from }, text }))[0]?.text;
  const read = async () => (await repo.readState()).bots[botId];
  return { service, put, read, send, calls, resolved };
}

test("绑定码仅限目标私聊，重入只能有一个成功者，省略范围沿用已保存授权", async (t) => {
  const { service, send } = await setup(t);
  const { code } = await service.createBindCode({ botId });
  const command = `/bind ${code.toLowerCase()}`;
  assert.match((await send(command, { chatType: "group", chatId: "group" }))!, /private chat/);
  assert.doesNotMatch((await send(command, { botId: "other" })) ?? "", /Bound successfully/);
  assert.match((await send(command, { provider: "telegram" }))!, /invalid/);
  const users = ["first", "second"];
  const replies = await Promise.all(
    users.map((providerUserId) => send(command, { providerUserId })),
  );
  const [winner] = await service.listBots();
  assert.ok(users.includes(winner!.providerUserId!));
  assert.deepEqual(
    replies.map((reply) => reply?.includes("Bound successfully")),
    users.map((id) => id === winner!.providerUserId),
  );
  assert.deepEqual(winner!.allowedWorkspaces, bot.allowedWorkspaces);
});

test("两个机器人并发换绑不能覆盖对方的配置，冲突失败后原码仍可使用", async (t) => {
  const { service, send } = await setup(t);
  const peer = { ...bot, id: "peer", providerUserId: "taken" };
  await service.saveBot({ bot: peer });
  const a = await service.createBindCode({ botId });
  const b = await service.createBindCode({ botId: peer.id });
  await assert.rejects(send(`/bind ${a.code}`, { providerUserId: "taken" }), /already exists/);
  await Promise.all([
    send(`/bind ${a.code}`, { providerUserId: "a" }),
    service.handleInboundMessage({
      botId: peer.id,
      actor: { ...actor, botId: peer.id, providerUserId: "b" },
      text: `/bind ${b.code}`,
    }),
  ]);
  assert.deepEqual(
    Object.fromEntries((await service.listBots()).map((item) => [item.id, item.providerUserId])),
    { [botId]: "a", peer: "b" },
  );
});

test("发码和兑换均不扩大授权：过期、显式越界、收窄前的码无效，合法子集可换绑", async (t) => {
  const { service, send, read } = await setup(t);
  const claim = (code: string) => send(`/bind ${code}`, { providerUserId: "replacement" });
  for (const allowedWorkspaces of [["*"], [], ["/outside"]]) {
    await assert.rejects(service.createBindCode({ botId, allowedWorkspaces }), /workspace/i);
  }
  const expired = await service.createBindCode({ botId, ttlMs: 0 });
  assert.match((await claim(expired.code))!, /expired/);
  const stale = await service.createBindCode({ botId, allowedWorkspaces: ["/second"] });
  await service.saveBot({ bot: { ...bot, allowedWorkspaces: [workspacePath] } });
  assert.match((await claim(stale.code))!, /invalid|scope/);
  assert.equal((await service.listBots())[0]?.providerUserId, "owner");
  await service.saveBot({ bot });
  const narrow = await service.createBindCode({
    botId,
    allowedWorkspaces: [" /second ", "/second"],
  });
  assert.match((await claim(narrow.code))!, /Bound successfully/);
  assert.deepEqual((await service.listBots())[0]?.allowedWorkspaces, ["/second"]);
  assert.notEqual((await read())?.privateBindingId, "original");
  assert.equal((await read())?.pendingPermissionOptions, undefined);
  assert.match((await send("/approve p once"))!, /not enabled/);
});

for (const [command, index, reply] of [
  ["/permission 2", 1, /submitted/],
  ["/approve p always", 1, /submitted/],
  ["/deny p", 2, /denied/],
] as const) {
  test(`${command} 沿用菜单应答，成功后另一个选项不能再提交`, async (t) => {
    const { send, calls, resolved, read } = await setup(t);
    const other = command === "/deny p" ? "/approve p once" : "/deny p";
    const [first, repeated] = await Promise.all([send(command), send(other)]);
    assert.match(first!, reply);
    assert.match(repeated!, /already been handled/);
    assert.match((await send("/permission 1"))!, /already been handled/);
    const choice = permission().pendingPermissionOptions[index]!;
    assert.deepEqual(calls, [
      {
        taskId: "task",
        workspacePath,
        workspaceIdentity: undefined,
        requestId: "p",
        optionId: choice.optionId,
        response: choice.response,
      },
    ]);
    const options = (await read())!.pendingPermissionOptions!;
    assert.ok(options[0]!.handledAt);
    assert.equal(options.length, 3);
    assert.ok(options.every((item) => item.handledAt === options[0]!.handledAt));
    assert.deepEqual(
      resolved.map((event) => event.requestId),
      ["p"],
    );
  });
}

test("显式 deny 可拒绝未提供拒绝选项的请求，也可按已知请求号拒绝；不能伪造授权", async (t) => {
  const { put, read, send, calls } = await setup(t);
  await put({ pendingPermissionOptions: permission().pendingPermissionOptions.slice(0, 2) });
  assert.match((await send("/approve unknown once"))!, /handled/);
  assert.match((await send("/deny unknown"))!, /denied/);
  assert.equal((await read())?.pendingPermissionOptions?.[0]?.handledAt, undefined);
  assert.match((await send("/deny p"))!, /denied/);
  assert.ok((await read())?.pendingPermissionOptions?.[0]?.handledAt);
  assert.deepEqual(
    calls.map(({ optionId, response }) => [optionId, response.decision]),
    [
      ["deny", "deny"],
      ["deny", "deny"],
    ],
  );
});

test("Webhook 失败允许原消息重投；noop 不标成功、不广播，失败后可重新选择", async (t) => {
  let attempt = 0;
  const { service, read, send, resolved } = await setup(t, async () => {
    if (++attempt === 1) throw new Error("offline");
    return attempt !== 2;
  });
  const retry = () =>
    service.handleProviderCallbackResponse("webhook", {
      botId,
      userId: "owner",
      text: "/permission 1",
      messageId: "delivery",
      webhookSecret: "fixture",
    });
  const failed = await retry();
  assert.equal(failed.ok, false);
  assert.match(failed.replies[0]!.text, /offline/);
  assert.equal((await read())?.pendingPermissionOptions?.[0]?.handledAt, undefined);
  const noop = await retry();
  assert.match(noop.replies[0]!.text, /already been handled/);
  assert.equal((await read())?.pendingPermissionOptions?.[0]?.handledAt, undefined);
  assert.deepEqual(resolved, []);
  assert.match((await send("/approve p once"))!, /submitted/);
  assert.ok((await read())?.pendingPermissionOptions?.[0]?.handledAt);
});

for (const change of [
  "切任务",
  "同路径换工作区",
  "已清除",
  "新请求",
  "换绑",
  "收窄授权",
  "游标更新",
] as const) {
  test(`迟到的权限 ACK：${change}，不写回旧上下文`, async (t) => {
    const entered = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<boolean>();
    const { put, read, service, send, resolved } = await setup(t, async () => {
      entered.resolve();
      return ack.promise;
    });
    const pending = send("/permission 1");
    await entered.promise;
    if (change === "切任务") await put({ activeTaskId: "next" });
    if (change === "同路径换工作区") await put({ workspaceIdentity: "other" });
    if (change === "收窄授权")
      await service.saveBot({ bot: { ...bot, allowedWorkspaces: ["/second"] } });
    if (change === "已清除") await put({ pendingPermissionOptions: undefined });
    if (change === "新请求")
      await put({ pendingPermissionOptions: permission("p2").pendingPermissionOptions });
    if (change === "换绑") await service.saveBot({ bot: { ...bot, providerUserId: "new" } });
    if (change === "游标更新") await put({ telegramOffset: 80 });
    const before = await read();
    ack.resolve(true);
    const reply = await pending;
    if (change === "游标更新") {
      assert.match(reply!, /submitted/);
      const current = await read();
      assert.equal(current?.telegramOffset, 80);
      assert.ok(current?.pendingPermissionOptions?.[0]?.handledAt);
    } else {
      assert.doesNotMatch(reply ?? "", /submitted/);
      assert.deepEqual(await read(), before);
      assert.deepEqual(resolved, []);
    }
  });
}
