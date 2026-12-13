import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ChannelClient,
  ChannelServer,
  DisposableStore,
  Emitter,
  Event,
  ProxyChannel,
  createQueuePair,
  getDelayedChannel,
  type IChannel,
} from "@zcode/rpc";
import { createBufferedTerminalOutputEmitter } from "../src/terminal/terminalOutputBuffer.js";

const CHANNEL = "rpc-event-error-test";

function openRpc(t: TestContext, deferInit = false) {
  const [clientProtocol, serverProtocol] = createQueuePair();
  const server = new ChannelServer(serverProtocol, "server", 1000, deferInit);
  const client = new ChannelClient(clientProtocol);
  t.after(() => {
    client.dispose();
    server.dispose();
  });
  return { server, client };
}

test("迟到订阅被拒绝：错误不进事件流，通道与后续事件仍可用", async (t) => {
  const { server, client } = openRpc(t);

  server.registerChannel(CHANNEL, {
    async call<T>(_ctx: string, command: string) {
      if (command !== "ping") throw new Error(`unknown command: ${command}`);
      return "pong" as T;
    },
    listen<T>(_ctx: string, event: string): Event<T> {
      // 终端已移除时，动态事件查询本身就会抛错；返回的订阅函数也可能拒绝监听。
      if (event === "missing") throw new Error("Terminal not found: missing");
      if (event === "late") {
        return () => {
          throw new Error("Terminal session already exited");
        };
      }
      if (event !== "tick") throw new Error(`unknown event: ${event}`);
      return (listener) => {
        listener(1 as T);
        listener(2 as T);
        return { dispose() {} };
      };
    },
  });
  await Event.toPromise(client.onDidInitialize);
  const channel = client.getChannel(CHANNEL);
  const logged = t.mock.method(console, "error", () => {});

  async function collect(event: string) {
    const received: unknown[] = [];
    const subscription = channel.listen(event)((value) => received.push(value));
    try {
      // 提前 dispose 会删除响应处理器。这里订阅同步抛错或发出全部事件，队列按序投递，
      // 因此同通道的 pong 一定排在 EventError 或最后一个 EventFire 之后。
      assert.equal(await channel.call("ping"), "pong");
      return received;
    } finally {
      subscription.dispose();
    }
  }

  for (const [event, reason] of [
    ["late", "Terminal session already exited"],
    ["missing", "Terminal not found: missing"],
  ] as const) {
    assert.deepEqual(await collect(event), [], "订阅失败不得把错误对象当作业务事件投递");
    assert.equal(logged.mock.callCount(), 1, "客户端必须记录一次订阅失败");
    const [label, error] = logged.mock.calls[0]!.arguments;
    assert.equal(label, `RPC event subscription failed: ${CHANNEL}.${event}`);
    assert.ok(error instanceof Error);
    assert.equal(error.message, reason);
    logged.mock.resetCalls();
  }

  assert.deepEqual(await collect("tick"), [1, 2]);
  assert.equal(logged.mock.callCount(), 0);
});

test("同一普通事件共享上游，重订接收新一轮同步首帧，不跨轮转发", () => {
  let starts = 0;
  let stops = 0;
  let emit: (value: string) => void;
  const channel = ProxyChannel.fromService({
    get onChange(): Event<string> {
      return (listener) => {
        emit = listener;
        listener(`start-${++starts}`);
        listener("ready");
        return { dispose: () => stops++ };
      };
    },
  });
  const event = channel.listen<string>("server", "onChange");
  const first: string[] = [];
  const second: string[] = [];
  assert.equal(starts, 0);
  const a = event((value) => first.push(value));
  const b = channel.listen<string>("server", "onChange")((value) => second.push(value));
  const old = emit!;
  old("both");
  a.dispose();
  old("second");
  assert.equal(stops, 0);
  b.dispose();
  assert.equal(stops, 1);
  assert.deepEqual(first, ["start-1", "ready", "both"]);
  assert.deepEqual(second, ["both", "second"]);

  const next: string[] = [];
  const c = event((value) => next.push(value));
  old("late");
  emit!("live");
  c.dispose();
  assert.deepEqual(next, ["start-2", "ready", "live"]);
  Event.once(event)((value) => next.push(value));
  assert.deepEqual(next, ["start-2", "ready", "live", "start-3"]);
  assert.equal(stops, 3);
});

test("经代理订阅失败后复用同一事件：重试、退订再订和旧帧隔离", async (t) => {
  const { server, client } = openRpc(t);
  const source = new Emitter<number>();
  let attempts = 0;
  let stops = 0;
  const service = {
    onChange(listener: (value: number) => void) {
      if (++attempts === 1) throw new Error("not ready");
      listener(attempts);
      const sub = source.event(listener);
      return {
        dispose() {
          stops++;
          sub.dispose();
        },
      };
    },
    async ping() {
      return "pong";
    },
  };
  server.registerChannel(CHANNEL, ProxyChannel.fromService(service));
  await Event.toPromise(client.onDidInitialize);
  const remote = ProxyChannel.toService<typeof service>(client.getChannel(CHANNEL));
  const event = remote.onChange;
  const logged = t.mock.method(console, "error", () => {});
  const received: number[] = [];
  const failed = event((value) => received.push(-value));
  await remote.ping();
  assert.equal(logged.mock.callCount(), 1);
  const retry = event((value) => received.push(value));
  failed.dispose();
  await remote.ping();
  assert.deepEqual(received, [2]);
  source.fire(99); // 已入传输队列，尚未送达客户端
  retry.dispose();
  const next = event((value) => received.push(value));
  await remote.ping();
  assert.deepEqual(received, [2, 3]);
  assert.equal(stops, 1);
  next.dispose();
  await remote.ping();
  assert.equal(stops, 2);
});

test("销毁代理作用域释放普通和动态监听，终端各自保留未订阅期间的输出", () => {
  const store = new DisposableStore();
  const terminals = [createBufferedTerminalOutputEmitter(), createBufferedTerminalOutputEmitter()];
  let stops = 0;
  const changes = new Emitter<string>({ onDidRemoveLastListener: () => stops++ });
  const channel = ProxyChannel.fromService(
    {
      onChange: changes.event,
      onDynamicData: (id: number) => terminals[id]!.emitter.event,
    },
    store,
  );
  const first: string[] = [];
  const second: string[] = [];
  const onChange = channel.listen<string>("server", "onChange");
  const data = channel.listen<string>("server", "onDynamicData", 0);
  terminals[0]!.push("prompt");
  const a = data((value) => first.push(value));
  const b = channel.listen<string>("server", "onDynamicData", 1)((value) => second.push(value));
  const c = onChange((value) => first.push(value));
  terminals[1]!.push("other");
  changes.fire("changed");
  store.dispose();
  assert.equal(stops, 1);
  data((value) => first.push(value));
  onChange((value) => first.push(value));
  changes.fire("late");
  terminals[0]!.push("offline-0");
  terminals[1]!.push("offline-1");
  assert.deepEqual(first, ["prompt", "changed"]);
  assert.deepEqual(second, ["other"]);
  a.dispose();
  b.dispose();
  c.dispose();
  assert.equal(stops, 1);
  for (const [id, terminal] of terminals.entries()) {
    const replay: string[] = [];
    terminal.emitter.event((value) => replay.push(value)).dispose();
    assert.deepEqual(replay, [`offline-${id}`]);
  }
});

test("同步首帧内关闭作用域也能回收尚未返回的订阅", () => {
  const store = new DisposableStore();
  let stops = 0;
  const channel = ProxyChannel.fromService(
    {
      onChange(listener: (value: number) => void) {
        listener(1);
        listener(2);
        return { dispose: () => stops++ };
      },
    },
    store,
  );
  const frames: number[] = [];
  const onChange = channel.listen<number>("server", "onChange");
  const sub = onChange((value) => {
    frames.push(value);
    store.dispose();
  });
  assert.deepEqual(frames, [1]);
  assert.equal(stops, 1);
  sub.dispose();
  assert.equal(stops, 1);
});

test("初始化或服务注册前已取消的监听不补发，延迟通道只在有人时订阅", async (t) => {
  const { server, client } = openRpc(t, true);
  let starts = 0;
  let stops = 0;
  const service = {
    onChange(listener: (value: number) => void) {
      listener(++starts);
      return { dispose: () => stops++ };
    },
    async ping() {
      return "pong";
    },
  };
  const proxy = ProxyChannel.fromService(service);
  server.registerChannel(CHANNEL, proxy);
  const channel = client.getChannel(CHANNEL);
  const values: number[] = [];
  const collect = (value: number) => values.push(value);
  channel.listen<number>("onChange")(collect).dispose();
  server.ready();
  await channel.call("ping");
  assert.equal(starts, 0);

  const late = client.getChannel("late");
  late.listen<number>("onChange")(collect).dispose();
  await channel.call("ping");
  server.registerChannel("late", proxy);
  const delayed = getDelayedChannel<IChannel>(Promise.resolve(late)).listen<number>("onChange");
  await channel.call("ping");
  assert.equal(starts, 0);
  const sub = delayed(collect);
  await channel.call("ping");
  sub.dispose();
  await channel.call("ping");
  assert.deepEqual(values, [1]);
  assert.equal(stops, 1);
});

test("同帧分发使用开始时的监听者，回调内增删监听只影响下一帧", () => {
  const source = new Emitter<number>();
  const frames: string[] = [];
  const first = source.event((value) => {
    frames.push(`first-${value}`);
    first.dispose();
    second.dispose();
    source.event((next) => frames.push(`next-${next}`));
  });
  const second = source.event((value) => frames.push(`second-${value}`));
  source.fire(1);
  source.fire(2);
  assert.deepEqual(frames, ["first-1", "second-1", "next-2"]);
});
