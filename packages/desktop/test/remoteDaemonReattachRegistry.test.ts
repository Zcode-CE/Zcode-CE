import assert from "node:assert/strict";
import test from "node:test";
import { createWindowRemoteConnectionRegistry } from "../src/host/windowRemoteConnectionRegistry.js";

/**
 * daemon re-attach 的 host 侧一半：把 logical session 的底层连接换成新连接。
 *
 * 断言三件事：
 *   1. session 解析到的 services 变成新的（否则 renderer 仍然打旧连接）；
 *   2. 旧 handle 被 dispose（不泄漏那条已经死掉的连接）；
 *   3. session 不存在时返回 false 并释放新 handle（不能悄悄把新连接留下没人管）。
 */

interface Services {
  tag: string;
}

function createRegistry(connected: { services: Services; dispose: () => void }[]) {
  let seq = 0;
  const registry = createWindowRemoteConnectionRegistry<Services>({
    connect: async () => {
      const slot = connected[seq++];
      if (!slot) throw new Error("unexpected connect call");
      return {
        services: slot.services,
        dispose: slot.dispose,
      };
    },
    // createId 先于 connect 被调用，id 从 1 开始编号（与 seq 分开计数）。
    createId: (() => {
      let id = 0;
      return () => "session-" + ++id;
    })(),
  });
  return registry;
}

const remotedTarget = { kind: "ssh", host: "127.0.0.1", port: 22, username: "u" } as never;
const remoteAssets = {} as never;

test("replaceConnectionHandle：session 解析到新 services，旧 handle 被释放", async () => {
  let oldDisposed = 0;
  const registry = createRegistry([
    { services: { tag: "old" }, dispose: () => (oldDisposed += 1) },
  ]);
  const descriptor = await registry.connect({
    requestId: "req-1",
    target: remotedTarget,
    remoteAssets,
    workspacePath: "/w",
    workspaceIdentity: "/w",
  });
  assert.equal(descriptor.remoteSessionId, "session-1");
  const scope = {
    kind: "remote",
    remoteSessionId: descriptor.remoteSessionId,
    workspacePath: "/w",
    workspaceIdentity: "/w",
  } as never;
  assert.equal(registry.resolveScopedServices(scope).tag, "old");

  let newDisposed = 0;
  const replaced = registry.replaceConnectionHandle(descriptor.remoteSessionId, {
    services: { tag: "new" },
    dispose: () => (newDisposed += 1),
  });
  assert.equal(replaced, true);
  assert.equal(registry.resolveScopedServices(scope).tag, "new", "attachment 必须解析到新连接");
  assert.equal(oldDisposed, 1, "旧连接必须释放，不能换成另一种泄漏");
  assert.equal(newDisposed, 0);
  await registry.dispose();
});

test("replaceConnectionHandle：session 不存在 ⇒ 返回 false 且立刻释放新 handle", async () => {
  const registry = createRegistry([]);
  let newDisposed = 0;
  const replaced = registry.replaceConnectionHandle("missing-session", {
    services: { tag: "new" },
    dispose: () => (newDisposed += 1),
  });
  assert.equal(replaced, false);
  assert.equal(newDisposed, 1, "接不回去时新连接必须立刻释放");
  await registry.dispose();
});

test("共享 SSH：首个窗口会话关闭后仅接回其余会话，旧连接迟到的 close 不得踢掉新连接", async () => {
  let seq = 0;
  let active!: ReadonlySet<string>;
  let oldClose!: () => void;
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => `session-${++seq}`,
    connect: async ({ sessionIds }) => {
      active = sessionIds;
      return {
        services: { tag: "old" },
        dispose: () => undefined,
        onDidClose(listener) {
          oldClose = () => listener({ exitCode: 1, signal: null });
          return { dispose() {} };
        },
      };
    },
  });
  const create = (requestId: string) =>
    registry.connect({
      requestId,
      target: remotedTarget,
      remoteAssets,
      workspacePath: "/w",
      workspaceIdentity: requestId,
    });
  const first = await create("a");
  const second = await create("b");
  await registry.disposeSession(first.remoteSessionId);
  assert.deepEqual([...active], [second.remoteSessionId]);
  assert.ok(
    registry.replaceConnectionHandle(second.remoteSessionId, {
      services: { tag: "new" },
      dispose: () => undefined,
    }),
  );
  oldClose();
  assert.equal(
    registry.resolveScopedServices({
      kind: "remote",
      remoteSessionId: second.remoteSessionId,
      workspacePath: "/w",
      workspaceIdentity: "b",
    }).tag,
    "new",
  );
  assert.equal(registry.getStats().connectionCount, 1);
  await registry.dispose();
});

test("连接已离线且同一目标已重试：旧 logical session 不能接纳迟到的换代", async () => {
  let seq = 0;
  let close!: () => void;
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => `session-${++seq}`,
    connect: async () => ({
      services: { tag: `connection-${seq}` },
      dispose: () => undefined,
      onDidClose(listener) {
        close = () => listener({ exitCode: 1, signal: null });
        return { dispose() {} };
      },
    }),
  });
  const request = {
    target: remotedTarget,
    remoteAssets,
    workspacePath: "/w",
    workspaceIdentity: "/w",
  };
  const old = await registry.connect({ requestId: "a", ...request });
  close();
  const active = await registry.connect({ requestId: "b", ...request });
  let discarded = 0;
  assert.equal(
    registry.replaceConnectionHandle(old.remoteSessionId, {
      services: { tag: "late" },
      dispose() {
        discarded++;
      },
    }),
    false,
  );
  assert.equal(discarded, 1);
  assert.equal(registry.getSession(old.remoteSessionId)?.sourceAvailability, "offline");
  assert.equal(registry.findSessionForWorkspace(request)?.remoteSessionId, active.remoteSessionId);
  await registry.dispose();
});

test("SSH 重连期间不能复用失效的服务；最后一个会话关闭后停止恢复并释放缓存", async () => {
  let seq = 0;
  let beginRecovery!: () => void;
  let signal!: AbortSignal;
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => `session-${++seq}`,
    connect: async (request) => {
      beginRecovery = request.beginRecovery;
      signal = request.signal;
      return { services: { tag: "old" }, dispose() {} };
    },
  });
  const session = await registry.connect({
    requestId: "a",
    target: remotedTarget,
    remoteAssets,
    workspacePath: "/w",
    workspaceIdentity: "identity",
  });
  beginRecovery();
  assert.throws(
    () =>
      registry.resolveScopedServices({
        kind: "remote",
        remoteSessionId: session.remoteSessionId,
        workspacePath: "/w",
        workspaceIdentity: "identity",
      }),
    /不可用/u,
  );
  await registry.disposeSession(session.remoteSessionId);
  assert.ok(signal.aborted);
  assert.equal(registry.getStats().connectionCount, 0);
  await registry.dispose();
});

test("恢复中打开另一工作区：等待同一个 SSH 连接接回，不另建进程或返回旧服务", async () => {
  let seq = 0;
  let transports = 0;
  let beginRecovery!: () => void;
  let finishRecovery!: () => void;
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => `session-${++seq}`,
    connect: async (request) => {
      transports++;
      beginRecovery = request.beginRecovery;
      finishRecovery = request.finishRecovery;
      return { services: { tag: "old" }, dispose() {} };
    },
  });
  const request = { target: remotedTarget, remoteAssets, workspacePath: "/w" };
  const first = await registry.connect({ requestId: "a", workspaceIdentity: "a", ...request });
  beginRecovery();
  const next = registry.connect({ requestId: "b", workspaceIdentity: "b", ...request });
  assert.ok(
    registry.replaceConnectionHandle(first.remoteSessionId, {
      services: { tag: "new" },
      dispose() {},
    }),
  );
  finishRecovery();
  const joined = await next;
  assert.equal(transports, 1);
  assert.equal(
    registry.resolveScopedServices({
      kind: "remote",
      remoteSessionId: joined.remoteSessionId,
      workspacePath: "/w",
      workspaceIdentity: "b",
    }).tag,
    "new",
  );
  await registry.dispose();
});

test("窗口在连接中释放：无法中止的迟到 handle 也必须回收", async () => {
  const connecting = Promise.withResolvers<{ services: Services; dispose(): void }>();
  const released = Promise.withResolvers<void>();
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => "session",
    connect: () => connecting.promise,
  });
  const pending = registry.connect({
    requestId: "a",
    target: { kind: "wsl", distro: "test" },
    remoteAssets,
  });
  await registry.dispose();
  await assert.rejects(pending, /取消/u);
  connecting.resolve({ services: { tag: "late" }, dispose: () => released.resolve() });
  await released.promise;
  assert.equal(registry.getSession("session"), null);
});
