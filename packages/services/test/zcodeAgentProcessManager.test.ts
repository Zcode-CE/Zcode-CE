import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildRemoteWorkspaceIdentity } from "@zcode/shared";
import { setDataBaseDir } from "../src/paths.js";
import {
  ZCodeAgentProcessManager,
  type ZCodeAgentProcessManagerOptions,
} from "../src/zcode-agent/zcodeAgentProcessManager.js";

// 真实 stdio 进程。握手后才操作关闭边界；旧代可由测试显式放行，不靠延时猜测退出顺序。
function command(beforeRead = "") {
  return {
    command: process.execPath,
    args: [
      "-e",
      `
      const fs = require('node:fs');
      ${beforeRead}
      const input = require('node:readline').createInterface({ input: process.stdin });
      input.on('line', line => {
        const {id} = JSON.parse(line);
        const result = { pid: process.pid, identity: process.env.ZCODE_WORKSPACE_IDENTITY };
        process.stdout.write(JSON.stringify({id, result}) + '\\n');
      });
      input.on('close', () => fs.writeFileSync('eof-' + process.pid, 'closed'));
    `,
    ],
  };
}

async function fixture(t: TestContext, options: ZCodeAgentProcessManagerOptions = {}) {
  const workspacePath = await mkdtemp(join(tmpdir(), "zcode-process-manager-"));
  setDataBaseDir(workspacePath);
  const manager = new ZCodeAgentProcessManager({
    commandResolver: () => command(),
    ...options,
  });
  t.after(async () => {
    try {
      await manager.disposeAllAndWait();
    } finally {
      setDataBaseDir(null);
      await rm(workspacePath, { recursive: true, force: true });
    }
  });
  return { manager, workspace: { workspacePath } };
}

test("并发打开只启动一次；同路径不同身份隔离，被动查询不拉起也不等待进程", async (t) => {
  const resolutions: string[] = [];
  const { manager, workspace } = await fixture(t, {
    commandResolver: ({ workspaceKey }) => {
      resolutions.push(workspaceKey);
      return command();
    },
  });
  const workspaceIdentity = buildRemoteWorkspaceIdentity(workspace.workspacePath, {
    kind: "wsl",
    distro: "test",
  });
  const remote = { ...workspace, workspaceIdentity };
  assert.equal(manager.getExistingClient(remote), undefined);
  await assert.rejects(manager.getRuntimeIdentity(remote), /unavailable/);
  assert.deepEqual(resolutions, []);
  const seen = new Map<string, unknown>();
  manager.onRuntimeLifecycle((event) => {
    if (event.state === "available") seen.set(event.workspaceKey, manager.getExistingClient(event));
  });
  const first = manager.getClient(remote);
  assert.equal(manager.getExistingClient(remote), undefined);
  const [a, b, local] = await Promise.all([
    first,
    manager.getClient({ ...remote, workspaceIdentity: ` ${workspaceIdentity} ` }),
    manager.getClient(workspace),
  ]);
  assert.equal(a, b);
  assert.notEqual(a, local);
  assert.deepEqual(resolutions, [workspaceIdentity, workspace.workspacePath]);
  const { processId } = await manager.getRuntimeIdentity(remote);
  assert.deepEqual(await a.request("workspace/readPresentation"), {
    pid: processId,
    identity: workspaceIdentity,
  });
  assert.equal(seen.get(workspaceIdentity), a);
  assert.equal(seen.get(workspace.workspacePath), local);
  await manager.disposeWorkspace(remote);
  assert.equal(manager.getExistingClient(remote), undefined);
  assert.equal(manager.getExistingClient(workspace), local);
  assert.deepEqual(
    manager.listManagedProcesses().map(({ client }) => client),
    [local],
  );
});

for (const stage of [1, 2]) {
  test(`工作区关闭后立即重开，不继承第 ${stage} 道准入的迟到结果`, async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    let admissions = 0;
    let envRequests = 0;
    const { manager, workspace } = await fixture(t, {
      waitForSpawnAdmission: ({ signal }) => {
        if (++admissions !== stage) return;
        entered.resolve(signal!);
        return release.promise;
      },
      resolveSpawnEnv: () => {
        envRequests++;
        return {};
      },
    });
    const cancelled = assert.rejects(manager.getClient(workspace), /cancelled/);
    const signal = await entered.promise;
    await manager.disposeWorkspace(workspace);
    assert.equal(signal.aborted, true);
    const reopened = manager.getClient(workspace);
    release.resolve();
    const [, client] = await Promise.all([cancelled, reopened]);
    assert.equal(manager.getExistingClient(workspace), client);
    assert.equal((await manager.getRuntimeIdentity(workspace)).generation, 1);
    assert.equal(envRequests, stage, "已取消的准入不能继续生成凭据");
  });
}

test("旧进程晚于新进程退出，不能撤销新一代的可用性或存储状态", async (t) => {
  let first = true;
  const exited = Promise.withResolvers<number>();
  const { manager, workspace } = await fixture(t, {
    commandResolver() {
      if (!first) return command();
      first = false;
      return command(`const watcher = fs.watch('.', () => {
          if (fs.existsSync('release')) watcher.close();
        });`);
    },
    processLifecycleReporter: {
      onSpawn() {},
      onExit: ({ pid }) => exited.resolve(pid),
    },
  });
  const events: string[] = [];
  manager.onRuntimeLifecycle(({ state, runtimeIdentity }) =>
    events.push(`${state}:${runtimeIdentity.generation}`),
  );
  manager.onRuntimeRestarted(({ runtimeIdentity }) =>
    events.push(`restart:${runtimeIdentity.generation}`),
  );
  const old = await manager.getClient(workspace);
  const { pid } = await old.request<{ pid: number }>("workspace/readPresentation");
  const closing = manager.disposeWorkspace(workspace);
  const current = await manager.getClient(workspace);
  await current.request("workspace/readPresentation");
  await writeFile(join(workspace.workspacePath, "release"), "");
  await closing;
  assert.equal(await exited.promise, pid);
  assert.equal(manager.getExistingClient(workspace), current);
  assert.equal(manager.getStorageStartupState(workspace)?.generation, 2);
  assert.deepEqual(events, ["available:1", "unavailable:1", "restart:2", "available:2"]);
});

test("启动通知中关闭工作区，全局停机仍要等待尚未发布可用的旧进程", async (t) => {
  const started: number[] = [];
  const exited: number[] = [];
  const { manager, workspace } = await fixture(t, {
    processLifecycleReporter: {
      onSpawn: ({ pid }) => started.push(pid),
      onExit: ({ pid }) => exited.push(pid),
    },
  });
  const events: string[] = [];
  manager.onRuntimeLifecycle(({ state }) => events.push(state));
  let closing: Promise<void> | undefined;
  manager.onStorageStartupChanged(() => {
    closing = manager.disposeWorkspace(workspace);
  });
  await assert.rejects(manager.getClient(workspace), /cancelled/);
  assert.equal(manager.getExistingClient(workspace), undefined);
  await manager.disposeAllAndWait();
  assert.equal(started.length, 1);
  assert.deepEqual(exited, started);
  assert.deepEqual(events, []);
  await closing;
});

for (const synchronous of [true, false]) {
  test(`${synchronous ? "同步" : "等待式"}关闭先发生：失效通知前停止复用，并发关闭仍等待进程树回收`, async (t) => {
    const exits: number[] = [];
    const { manager, workspace } = await fixture(t, {
      processLifecycleReporter: { onSpawn() {}, onExit: ({ pid }) => exits.push(pid) },
    });
    const client = await manager.getClient(workspace);
    const { pid } = await client.request<{ pid: number }>("workspace/readPresentation");
    const visible: boolean[] = [];
    const waits: Promise<void>[] = [];
    manager.onRuntimeLifecycle(({ state }) => {
      if (state !== "unavailable") return;
      visible.push(Boolean(manager.getExistingClient(workspace)));
      waits.push(manager.disposeAllAndWait());
    });
    if (synchronous) manager.disposeAll();
    waits.push(manager.disposeAllAndWait());
    manager.disposeAll();
    await Promise.all(waits);
    assert.deepEqual(visible, [false]);
    assert.deepEqual(exits, [pid]);
    if (!synchronous) {
      assert.equal(await readFile(join(workspace.workspacePath, `eof-${pid}`), "utf8"), "closed");
    }
    await assert.rejects(manager.getClient(workspace), /disposed/);
  });
}

test("MCP 空闲回收不能打断存储准备，也不因资源观测续期", async (t) => {
  const { manager, workspace } = await fixture(t, { lane: "mcp-status", idleTimeoutMs: 100 });
  const client = await manager.getClient(workspace);
  assert.equal((await manager.getRuntimeIdentity(workspace)).lane, "mcp-status");
  const status = {
    schemaVersion: 1,
    attemptId: "attempt",
    databaseId: "db",
    databaseKind: "session",
    elapsedMs: 0,
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await client.request("workspace/readPresentation");
    client.storageStartup.accept({ ...status, sequence: 1, phase: "migrating" });
    t.mock.timers.tick(100);
    assert.equal(manager.getExistingClient(workspace), client);
    client.storageStartup.accept({ ...status, sequence: 2, phase: "ready" });
    t.mock.timers.tick(50);
    await client.request("workspace/readPresentation", {}, undefined, { lifecycle: "observation" });
    t.mock.timers.tick(50);
    assert.equal(manager.getExistingClient(workspace), undefined);
    assert.equal(client.isDisposed, true);
  } finally {
    t.mock.timers.reset();
  }
});
