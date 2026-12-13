import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { acquireFileLock } from "../src/node/atomicFileLock.js";

async function lockTarget(t: TestContext, platform: NodeJS.Platform) {
  const dir = await fs.mkdtemp(join(tmpdir(), "zcode-lock-"));
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  t.after(async () => {
    Object.defineProperty(process, "platform", descriptor);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return join(dir, "settings.json");
}

test(
  "Linux 只回收启动时刻不同的同 PID 锁，迟到的释放不影响新锁",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    const path = await lockTarget(t, "linux");
    const release = await acquireFileLock(path, [1], 0, 1000);
    const dir = `${path}.lock`;
    const [name] = await fs.readdir(dir);
    const file = join(dir, name!);
    const owner = JSON.parse(await fs.readFile(file, "utf8"));

    // 活进程、旧版元数据和损坏的启动时刻都不能单凭锁龄被接管。
    for (const startTicks of [owner.startTicks, undefined, "invalid", -1]) {
      await fs.writeFile(file, JSON.stringify({ ...owner, startTicks, createdAt: 1 }));
      await assert.rejects(acquireFileLock(path, [], 0, 1000), { code: "ZCODE_FILE_LOCK_TIMEOUT" });
    }
    await fs.writeFile(file, JSON.stringify({ ...owner, startTicks: owner.startTicks + 1 }));
    const releaseNext = await acquireFileLock(path, [], 0, 1000);
    await release();
    await assert.rejects(acquireFileLock(path, [], 0, 1000), { code: "ZCODE_FILE_LOCK_TIMEOUT" });
    await releaseNext();
    await assert.rejects(fs.stat(dir), { code: "ENOENT" });
  },
);

for (const code of ["EPERM", "EACCES"]) {
  test(`Windows mkdir 暂时返回 ${code} 后可取得锁并释放`, async (t) => {
    const path = await lockTarget(t, "win32");
    // 仅替换首次调用：自动还原 fs.mkdir 不会刷新已同步的 ESM 具名绑定。
    const mkdir = t.mock.method(fs, "mkdir");
    mkdir.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error(code), { code });
    });
    syncBuiltinESMExports();
    const release = await acquireFileLock(path, [1], 0, 1000);
    assert.equal(mkdir.mock.callCount(), 2);
    const [owner] = await fs.readdir(`${path}.lock`);
    assert.match(owner!, /^owner-.+\.json$/);
    await release();
    await assert.rejects(fs.stat(`${path}.lock`), { code: "ENOENT" });
  });
}

for (const [platform, delays, deadline] of [
  ["win32", [], 1000],
  ["win32", [10], 0],
  ["linux", [10], 1000],
] as const) {
  test(`${platform} 禁止或耗尽重试时保留 mkdir 原错，不回收其他锁 (${deadline}ms)`, async (t) => {
    const path = await lockTarget(t, platform);
    await fs.mkdir(`${path}.lock`);
    const sentinel = join(`${path}.lock`, "other");
    await fs.writeFile(sentinel, "held");
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const mkdir = t.mock.method(fs, "mkdir", async () => {
      throw denied;
    });
    syncBuiltinESMExports();
    await assert.rejects(acquireFileLock(path, delays, 0, deadline), (error) => error === denied);
    assert.equal(mkdir.mock.callCount(), 1);
    assert.equal(await fs.readFile(sentinel, "utf8"), "held");
  });
}

test("Windows 已建锁后登记 owner 失败直接返回权限错误并释放目录", async (t) => {
  const path = await lockTarget(t, "win32");
  const write = t.mock.method(fs, "writeFile", async () => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  await assert.rejects(acquireFileLock(path, [1], 0, 1000), { code: "EPERM" });
  assert.equal(write.mock.callCount(), 1);
  await assert.rejects(fs.stat(`${path}.lock`), { code: "ENOENT" });
});
