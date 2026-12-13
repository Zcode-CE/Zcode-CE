import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { waitForClose } from "../src/remote/deployShared.js";
import { DockerBackend } from "../src/remote/docker-backend.js";
import { WSLBackend } from "../src/remote/wsl-backend.js";

for (const backend of [
  new DockerBackend({ kind: "docker", container: "test" }),
  new WSLBackend({ kind: "wsl", distro: "test" }),
]) {
  test(`${backend.constructor.name}：部署命令被中断，迟到的 close 不能伪造升级成功`, async (t) => {
    // 隔离宿主机的发现与 spawn 边界，命令结果走真实 backend.exec → 部署层 waitForClose。
    Object.assign(backend, {
      ensureAvailable: async () => undefined,
      resolveInfo: async () => ({ containerName: "test", distroName: "test", userName: null }),
    });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const spawn = t.mock.method(childProcess, "spawn", () => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    syncBuiltinESMExports();
    try {
      const stream = await backend.exec("deploy");
      const deployment = waitForClose(stream);
      child.stderr.write("upgrade interrupted");
      child.emit("exit", null, "SIGKILL");
      child.emit("close", 0, null);
      await assert.rejects(deployment, /exit code 137: upgrade interrupted/u);
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
      backend.dispose();
    }
  });
}
