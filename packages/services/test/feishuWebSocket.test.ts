import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { defaultHttpInstance, defaultLogger, WSClient } from "@larksuiteoapi/node-sdk";
import { DEFAULT_BOT_COMMANDS, type BotConfig, type BotRuntimeInfo } from "@zcode/shared";
import { acquireFeishuWebSocketLock } from "../src/bots/channelRuntime.js";
import { createFeishuChannelRuntime } from "../src/bots/feishuChannelRuntime.js";
import { startFeishuBotWebSocket } from "../src/bots/providers/feishuProvider.js";
import { setDataBaseDir } from "../src/paths.js";

const bot: BotConfig = {
  id: "local-bot",
  name: "Offline",
  provider: "feishu",
  enabled: true,
  feishuAppId: "cli_0000000000000000",
  credentialRef: "fixture",
  allowedWorkspaces: [],
  allowedCommands: DEFAULT_BOT_COMMANDS,
  currentOptions: {},
  replyMode: "streaming_card",
};
const deps = { loadCredential: async () => "offline" };
const onPayload = async () => undefined;

class OfflineSocket extends EventEmitter {
  readyState = 1;
  terminate() {
    this.readyState = 3;
  }
  close() {
    this.terminate();
  }
}

// 只截断 SDK 的端点发现和实际拨号；首连、重连、错误通知及关闭均由已安装的 WSClient 执行。
function offline(t: TestContext, handshake?: (socket: OfflineSocket) => Promise<void>) {
  t.mock.method(defaultLogger, "info", () => {});
  t.mock.method(defaultLogger, "error", () => {});
  const request = t.mock.method(defaultHttpInstance, "request", async () => ({
    code: 0,
    data: {
      URL: "offline",
      ClientConfig: {
        ReconnectNonce: 0,
        ReconnectCount: 1,
        ReconnectInterval: 0,
        PingInterval: 60,
      },
    },
  }));
  const sockets: OfflineSocket[] = [];
  type Transport = {
    connect(): Promise<boolean>;
    wsConfig: { setWSInstance(socket: OfflineSocket): void };
  };
  const transport = WSClient.prototype as unknown as Transport;
  t.mock.method(transport, "connect", async function (this: Transport) {
    const socket = new OfflineSocket();
    sockets.push(socket);
    await handshake?.(socket);
    this.wsConfig.setWSInstance(socket);
    return true;
  });
  return { request, sockets };
}

test("飞书：关闭握手未完成不等于耗尽，SDK 真正断线后能重连", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { sockets } = offline(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const states: string[] = [];
  const client = await startFeishuBotWebSocket({
    bot,
    deps,
    signal: controller.signal,
    onPayload,
    onConnectionStateChange: (state) => states.push(state),
  });
  const socket = sockets[0]!;
  socket.readyState = 2;
  t.mock.timers.tick(1_000);
  assert.equal(socket.readyState, 2);
  socket.emit("close");
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(states, ["reconnecting", "connected"]);
  assert.equal(sockets[1]?.readyState, 1);
  controller.abort();
  await client.terminated;
  assert.equal(sockets[1]?.readyState, 3);
});

test("Lark：首次明确拒绝直接返回平台错误，不等到启动超时", async (t) => {
  const { request } = offline(t);
  request.mock.mockImplementationOnce(async () => ({ code: 1000040350, data: {}, msg: "limit" }));
  await assert.rejects(
    startFeishuBotWebSocket({ bot: { ...bot, provider: "lark" }, deps, onPayload }),
    /1000040350/,
  );
});

for (const cancel of [true, false]) {
  test(`飞书：启动${cancel ? "取消" : "超时"}后，迟到的握手和套接字错误不能复活连接`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const started = Promise.withResolvers<OfflineSocket>();
    const finish = Promise.withResolvers<void>();
    offline(t, (socket) => {
      started.resolve(socket);
      return finish.promise;
    });
    const controller = new AbortController();
    const states: string[] = [];
    const pending = startFeishuBotWebSocket({
      bot,
      deps,
      onPayload,
      signal: controller.signal,
      onConnectionStateChange: (state) => states.push(state),
    });
    const socket = await started.promise;
    const failed = assert.rejects(pending, cancel ? /abort/i : /timed out/);
    if (cancel) controller.abort();
    else t.mock.timers.tick(20_000);
    await failed;
    finish.resolve();
    await setImmediate();
    socket.emit("error", new Error("late reset"));
    assert.equal(socket.readyState, 3);
    assert.deepEqual(states, []);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
}

async function startRuntime(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "zcode-feishu-"));
  setDataBaseDir(home);
  const running = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<BotRuntimeInfo>();
  let current: BotRuntimeInfo | undefined;
  const runtime = createFeishuChannelRuntime({
    credentialService: { load: deps.loadCredential, save: async () => {}, delete: async () => {} },
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
    statusSink: {
      getRuntimeStatus: () => current,
      setRuntimeStatus(status) {
        current = { ...current, ...status };
        if (current.status === "error") failed.resolve(current);
        if (current.messageId === "bots.runtime.feishuWebSocketRunning") running.resolve();
      },
    },
    ensureBotStorageMigrated: async () => {},
    readConfig: async () => ({ version: 3, bots: [bot] }),
    summarizeCallbackPayload: () => "",
    processProviderCallback: async () => ({ ok: true, replies: [] }),
  });
  t.after(async () => {
    await runtime.dispose();
    setDataBaseDir(null);
    await rm(home, { recursive: true, force: true });
  });
  await runtime.refresh();
  return { running: running.promise, failed: failed.promise };
}

test("飞书：SDK 重连耗尽后保留失败原因，退避前另一窗口能接管同一应用", async (t) => {
  const { sockets, request } = offline(t);
  const backoff = Promise.withResolvers<void>();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof schedule>) => {
    if (args[1] === 5_000) backoff.resolve();
    return schedule(...args);
  });
  const { running, failed } = await startRuntime(t);
  await running;
  const other = { ...bot, id: "other-window" };
  assert.equal(await acquireFeishuWebSocketLock(other), null);
  request.mock.mockImplementationOnce(async () => {
    throw new Error("connection reset");
  });
  sockets[0]!.emit("close");
  const error = await failed;
  assert.match(error.message ?? "", /reconnect exhausted after 1/);
  assert.equal(error.messageId, undefined);
  await backoff.promise;
  const lock = await acquireFeishuWebSocketLock(other);
  assert.ok(lock);
  await lock.release();
});

test("飞书：传递依赖解析失败时提示检查部署，不误报 SDK 缺失或暴露本机路径", async (t) => {
  offline(t);
  let cause: Error = Object.assign(
    new Error("Cannot find module 'ws'\nRequire stack: /private/path"),
    {
      code: "MODULE_NOT_FOUND",
    },
  );
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@larksuiteoapi/node-sdk") throw cause;
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { failed } = await startRuntime(t);
  const status = await failed;
  assert.equal(status.messageId, "bots.runtime.feishuSdkLoadFailed");
  assert.doesNotMatch(status.message ?? "", /missing|optional|npm i|private\/path/i);

  cause = new SyntaxError("invalid module");
  await assert.rejects(startFeishuBotWebSocket({ bot, deps, onPayload }), (error: Error) => {
    assert.equal(error.cause, cause);
    assert.doesNotMatch(error.message, /missing|not found|npm i/i);
    return true;
  });
});
