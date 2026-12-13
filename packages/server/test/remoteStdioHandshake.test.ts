import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { ChannelServer, Emitter, SocketProtocol } from "@zcode/rpc";
import type { IRemoteBackend, RemoteDisconnectEvent } from "../src/remote/backend.js";
import { connectRemote, type ConnectOptions } from "../src/remote/connect.js";
import { performHandshake } from "../src/remote/handshake.js";
import { wrapStdioStream } from "../src/remote/stdio-socket.js";

const hello =
  JSON.stringify({
    type: "zcode-hello",
    version: "测试",
    platform: "darwin",
    arch: "arm64",
    pid: 7,
  }) + "\n";

function transport() {
  const close = new Emitter<number>();
  const disconnect = new Emitter<RemoteDisconnectEvent>();
  const stream = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    onClose: close.event,
  };
  const reported: number[] = [];
  let disposals = 0;
  const backend = {
    detect: async () => ({ platform: "darwin", arch: "arm64" }),
    exec: async () => stream,
    onDidDisconnect: disconnect.event,
    dispose() {
      disposals++;
    },
  } as unknown as IRemoteBackend;
  const connect = (options?: ConnectOptions) =>
    connectRemote(backend, {
      skipDeploy: true,
      clientId: "stdio-test",
      onDidRemoteClose: ({ code }) => reported.push(code),
      ...options,
    });
  return { stream, close, disconnect, connect, reported, disposals: () => disposals };
}

// 用真实 ChannelServer 构造首帧，不复制序列化格式或 Initialize 枚举值。
function initializeFrame(): Buffer {
  const { stream } = transport();
  const socket = wrapStdioStream(stream);
  const protocol = new SocketProtocol(socket);
  const server = new ChannelServer(protocol, undefined);
  const frame: Buffer = stream.stdin.read();
  server.dispose();
  protocol.dispose();
  socket.dispose();
  return frame;
}

test("SSH 提示与分片 Hello 后的原始字节不经 UTF-8 重编码", async () => {
  const { stream } = transport();
  const response = performHandshake(stream, "test");
  const bytes = Buffer.from(`Welcome\n{banner}\n${hello}`);
  const split = bytes.indexOf("测") + 1;
  const binary = Buffer.from([0, 0xff, 0x0a, 0x80]);
  stream.stdout.write(bytes.subarray(0, split));
  stream.stdout.write(Buffer.concat([bytes.subarray(split), binary]));
  const result = await response;
  assert.equal(result.hello.version, "测试");
  assert.deepEqual(result.remaining, binary);
});

test("Hello 之前进程退出保留退出码和有界诊断，不留下订阅", async () => {
  const { stream, close, connect, reported, disposals } = transport();
  const started = once(stream.stdout, "resume");
  const pending = connect();
  await started;
  stream.stdout.write("SSH banner\n");
  stream.stderr.write(`old message${".".repeat(2048)}missing binary`);
  close.fire(127);
  await assert.rejects(pending, (error: Error) => {
    assert.match(error.message, /127.*missing binary.*SSH banner/);
    assert.doesNotMatch(error.message, /old message/);
    return true;
  });
  assert.equal(disposals(), 1);
  assert.deepEqual(reported, []);
  assert.equal(stream.stderr.listenerCount("data"), 0);
});

test("ACK 不等于连接就绪；Initialize 后可立即关闭且只报告一次退出", async () => {
  const { stream, close, connect, reported, disposals } = transport();
  const ack = once(stream.stdin, "data");
  const connecting = connect();
  stream.stdout.write(hello);
  assert.equal(JSON.parse((await ack)[0]).clientId, "stdio-test");
  assert.equal(await Promise.race([connecting, setImmediate("pending")]), "pending");
  stream.stdout.write(initializeFrame());
  const connection = await connecting;
  const ending = once(stream.stdin, "end");
  stream.stdin.resume();
  const disposed = connection.disposeAndWait();
  await ending;
  close.fire(0);
  close.fire(1);
  await disposed;
  assert.deepEqual(reported, [0]);
  assert.equal(disposals(), 1);
  assert.equal(stream.stdout.listenerCount("data"), 0);
});

test("Hello 同包或紧随 ACK 的 Initialize 都交给已安装的 RPC 监听", async () => {
  for (const packed of [true, false]) {
    const { stream, connect } = transport();
    const frame = initializeFrame();
    const ack = once(stream.stdin, "data");
    if (!packed) stream.stdin.once("data", () => stream.stdout.write(frame));
    const connecting = connect();
    stream.stdout.write(packed ? Buffer.concat([Buffer.from(hello), frame]) : hello);
    const connection = await connecting;
    assert.equal(JSON.parse((await ack)[0]).type, "zcode-hello-ack");
    const sent = once(stream.stdin, "data");
    const result = connection.client.getChannel("test").call("first");
    assert.ok((await sent)[0].length > 0);
    connection.dispose();
    await assert.rejects(result, /disposed/i);
  }
});

for (const failure of ["close", "end", "disconnect", "abort", "timeout"] as const) {
  test(`RPC 未就绪时 ${failure} 拒绝连接并回收，不发布关闭通知`, async () => {
    const { stream, close, disconnect, connect, reported, disposals } = transport();
    const abort = new AbortController();
    const ack = once(stream.stdin, "data");
    const connecting = connect({
      signal: abort.signal,
      handshakeTimeout: failure === "timeout" ? 50 : 2_000,
    });
    stream.stdout.write(hello);
    await ack;
    if (failure === "close") close.fire(23);
    if (failure === "end") stream.stdout.end();
    if (failure === "disconnect")
      disconnect.fire({ reason: "error", error: new Error("lost SSH") });
    if (failure === "abort") abort.abort(new Error("user canceled"));
    const expected = {
      close: /23/,
      end: /ended/,
      disconnect: /lost SSH/,
      abort: /user canceled/,
      timeout: /timeout.*Initialize/,
    };
    await assert.rejects(connecting, expected[failure]);
    assert.equal(disposals(), 1);
    assert.deepEqual(reported, []);
    assert.equal(stream.stdout.listenerCount("data"), 0);
    assert.equal(stream.stdout.listenerCount("end"), 0);
    assert.equal(stream.stderr.listenerCount("data"), 0);
  });
}
