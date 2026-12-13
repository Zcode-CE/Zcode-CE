import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Duplex, PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { ClientCallback, ClientChannel, ClientSFTPCallback, SFTPWrapper } from "ssh2";
import { SSHBackend } from "../src/remote/ssh-backend.js";

const payload = Buffer.from("remote asset");

// 只替换 ssh2 的网络边界。真实文件经过 upload()，在 WRITE 等待远端确认时触发断线或取消。
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-sftp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "asset");
  await writeFile(source, payload);
  const backend = new SSHBackend({ host: "localhost", username: "test" });
  t.after(() => backend.dispose());
  const client = backend["client"];
  t.mock.method(client, "connect", () => client.emit("ready"));
  const execUploads: Buffer[] = [];
  t.mock.method(client, "exec", (command: string, callback: ClientCallback) => {
    const channel: Duplex = new PassThrough();
    Object.assign(channel, { stdin: channel, stderr: new PassThrough() });
    callback(undefined, channel as ClientChannel);
    channel.once("finish", () => channel.emit("exit", 0));
    if (command.includes("cat >")) {
      channel.on("data", (chunk: Buffer) => execUploads.push(chunk));
    } else {
      channel.end();
    }
  });

  const controller = new AbortController();
  function upload(onWrite?: (channel: EventEmitter, ack: (error?: Error) => void) => void) {
    const channel = new EventEmitter();
    const end = t.mock.fn(() => channel.emit("close"));
    const stream = new Writable({
      write(_chunk, _encoding, ack) {
        if (onWrite) onWrite(channel, ack);
        else ack();
      },
    });
    Object.assign(channel, { createWriteStream: () => stream, end });
    t.mock.method(
      client,
      "sftp",
      (callback: ClientSFTPCallback) => {
        callback(undefined, channel as SFTPWrapper);
      },
      { times: 1 },
    );
    const progress: number[] = [];
    const result = backend.upload(source, "/tmp/asset", {
      signal: controller.signal,
      onProgress: ({ uploadedBytes }) => progress.push(uploadedBytes),
    });
    return { result, stream, end, progress };
  }
  return { upload, controller, execUploads };
}

test("SFTP 通道先关闭：即使写流不再应答也立即失败，不回退 exec 或影响下次上传", async (t) => {
  const { upload, execUploads } = await setup(t);
  const transfer = upload((channel) => channel.emit("close"));
  await assert.rejects(transfer.result, {
    uploadFailureKind: "sftp-channel-closed",
    message: /SFTP channel closed.*asset/u,
  });
  assert.ok(transfer.stream.destroyed);
  transfer.stream.emit("error", new Error("late write error"));
  transfer.stream.emit("close");
  assert.equal(transfer.end.mock.callCount(), 1);
  const retry = upload();
  await retry.result;
  assert.equal(retry.end.mock.callCount(), 1);
  assert.deepEqual(execUploads, []);
});

test("写流正常关闭：end 引起的通道关闭和迟到的取消不重复收尾", async (t) => {
  const { upload, controller, execUploads } = await setup(t);
  const { result, stream, end, progress } = upload();
  await result;
  const completed = progress.length;
  controller.abort();
  stream.emit("close");
  assert.equal(progress.at(-1), payload.length);
  assert.equal(progress.length, completed);
  assert.equal(end.mock.callCount(), 1);
  assert.deepEqual(execUploads, []);
});

test("取消先到：后续通道和写流关闭不能覆盖 AbortError 或再次结算", async (t) => {
  const { upload, controller, execUploads } = await setup(t);
  const { result, stream, end } = upload(() => controller.abort());
  await assert.rejects(result, { name: "AbortError", uploadFailureKind: "aborted" });
  stream.emit("close");
  assert.ok(stream.destroyed);
  assert.equal(end.mock.callCount(), 1);
  assert.deepEqual(execUploads, []);
});

test("写入错误先到：清理时关闭通道仍允许原有的 exec 上传回退", async (t) => {
  const { upload, execUploads } = await setup(t);
  const { result, end } = upload((_channel, ack) => ack(new Error("write failed")));
  await result;
  assert.equal(end.mock.callCount(), 1);
  assert.deepEqual(Buffer.concat(execUploads), payload);
});

test("SSH 认证未完成即 dispose：不能等到下一次 ready 或 error 才结束", async (t) => {
  const backend = new SSHBackend({ host: "localhost", username: "test" });
  const client = backend["client"];
  t.mock.method(client, "connect", () => client);
  const pending = backend.exec("uname -s");
  backend.dispose();
  await assert.rejects(pending, /已释放/u);
  client.emit("ready");
  await assert.rejects(backend.exec("uname -s"), /已释放/u);
});

test("SSH 部署命令：信号退出、无状态关闭不能当成成功，重复 close 不覆盖真实结果", async (t) => {
  const backend = new SSHBackend({ host: "localhost", username: "test" });
  t.after(() => backend.dispose());
  const client = backend["client"];
  t.mock.method(client, "connect", () => client.emit("ready"));
  let channel: PassThrough;
  t.mock.method(client, "exec", (_command: string, callback: ClientCallback) => {
    channel = new PassThrough();
    Object.assign(channel, { stdin: channel, stderr: new PassThrough() });
    callback(undefined, channel as unknown as ClientChannel);
  });
  for (const [code, signal, expected] of [
    [null, "SIGKILL", 137],
    [undefined, undefined, 255],
    [7, undefined, 7],
    [0, undefined, 0],
  ] as const) {
    const stream = await backend.exec("deploy");
    if (code !== undefined) channel!.emit("exit", code, signal);
    channel!.emit("close");
    const result = Promise.withResolvers<number>();
    stream.onClose(result.resolve);
    assert.equal(await result.promise, expected);
  }
});
