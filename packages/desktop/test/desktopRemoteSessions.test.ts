import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register } from "node:module";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BrowserWindow, UtilityProcess } from "electron";
import { HostMessageTypes, HostResponseTypes, PlatformChannels } from "@zcode/shared";

// Node 下必须先注册 Electron 模块替身，静态导入 Main 会在注册前加载真实 Electron。
register(new URL("./support/stubResolver.mjs", import.meta.url));
const { createRemoteWorkspaceSessionManager } =
  await import("../src/main/desktopRemoteSessions.js");
const { stubBrowserWindow } = await import("./support/electronStub.mjs");

const target = { kind: "ssh", host: "localhost", username: "test" } as const;
const scope = { workspacePath: "/w", workspaceIdentity: "workspace-a" };
const descriptor = { target, ...scope, remoteSessionId: "s", generation: 1 };

function setup(t: TestContext) {
  const messages: Array<{
    type: string;
    requestId: string;
    environmentKey?: string;
    attachmentId?: string;
    clientMode?: string;
    ok?: boolean;
  }> = [];
  const logs: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 12,
    postMessage: (message: (typeof messages)[number]) => messages.push(message),
  });
  const win = {
    isDestroyed: () => false,
    webContents: {
      id: 1,
      isDestroyed: () => false,
      send: (channel: string, payload: { message: string }) => {
        if (channel === PlatformChannels.RemoteConnectionLog) logs.push(payload.message);
      },
      postMessage() {},
    },
  } as unknown as BrowserWindow;
  t.mock.method(stubBrowserWindow, "getAllWindows", () => [win]);
  const wsl = Promise.withResolvers<{ kind: "wsl"; distro: string }>();
  const manager = createRemoteWorkspaceSessionManager({
    logger: { info() {}, warn() {}, error() {} },
    resolveRemoteAssetDirs: () => ({}),
    resolveWslTarget: () => wsl.promise,
    windowHostProcessMap: new Map([[1, child as unknown as UtilityProcess]]),
  });
  t.after(() => manager.disposeAllAndWaitForAppShutdown("test"));
  const connected = (index = 0, remoteSessionId = "s") => {
    const connect = messages.filter(
      (item) => item.type === HostMessageTypes.ConnectRemoteWorkspace,
    );
    child.emit("message", {
      type: HostResponseTypes.RemoteWorkspaceConnected,
      requestId: connect[index]!.requestId,
      descriptor: { ...descriptor, remoteSessionId },
    });
  };
  const finishSync = async () => {
    const sync = messages.find(
      (item) => item.type === HostMessageTypes.ProviderProvisioningExecute,
    );
    assert.ok(sync);
    child.emit("message", {
      type: HostResponseTypes.ProviderProvisioningExecutionResult,
      requestId: sync.requestId,
      environmentKey: sync.environmentKey,
      status: "applied",
    });
    await setImmediate();
  };
  const reattach = (requestId: string) =>
    child.emit("message", {
      type: HostResponseTypes.RemoteDaemonReattachRequest,
      requestId,
      remoteSessionId: "s",
    });
  return { manager, child, win, messages, logs, wsl, connected, finishSync, reattach };
}

test("关闭和取消均阻止迟到的首次同步创建端口，且不能报告已连接", async (t) => {
  for (const action of ["close", "cancel"]) {
    await t.test(action, async (t) => {
      const { manager, win, messages, logs, connected, finishSync } = setup(t);
      const pending = manager.createRemoteWorkspaceSession(win, target, "request", scope);
      connected();
      const rejected = assert.rejects(pending, /取消|失效|释放/u);
      if (action === "close") manager.disposeRemoteWorkspaceSession("s");
      else manager.cancelPendingRemoteWorkspaceSessionsForWindow(1, "cancel", "request");
      await finishSync();
      await rejected;
      assert.ok(!messages.some(({ type }) => type === HostMessageTypes.AttachServicePort));
      assert.equal(
        messages.filter(({ type }) => type === HostMessageTypes.DisposeRemoteWorkspaceSession)
          .length,
        1,
      );
      assert.ok(!logs.some((message) => message.includes("已连接")));
    });
  }
});

test("WSL 身份解析期间取消：迟到的解析结果不提交连接请求", async (t) => {
  const { manager, win, wsl, messages } = setup(t);
  const pending = manager.createRemoteWorkspaceSession(win, { kind: "wsl" }, "request", scope);
  manager.cancelPendingRemoteWorkspaceSessionsForWindow(1, "cancel", "request");
  wsl.resolve({ kind: "wsl", distro: "test" });
  await assert.rejects(pending, /取消/u);
  await setImmediate();
  assert.ok(!messages.some(({ type }) => type === HostMessageTypes.ConnectRemoteWorkspace));
});

test("取消后同一弹窗立即重试：旧 Host 结果不能认领新请求", async (t) => {
  const { manager, win, messages, connected, finishSync } = setup(t);
  const old = manager.createRemoteWorkspaceSession(win, target, "request", scope);
  manager.cancelPendingRemoteWorkspaceSessionsForWindow(1, "cancel", "request");
  const current = manager.createRemoteWorkspaceSession(win, target, "request", scope);
  await assert.rejects(old, /取消/u);
  connected(0, "old-session");
  assert.equal(messages.at(-1)?.type, HostMessageTypes.DisposeRemoteWorkspaceSession);
  connected(1, "new-session");
  await finishSync();
  const attach = messages.find((item) => item.type === HostMessageTypes.AttachServicePort);
  assert.ok(attach?.attachmentId);
  manager.confirmRendererAttachmentReady(1, {
    sessionId: "new-session",
    attachmentId: attach.attachmentId,
  });
  assert.equal(await current, "new-session");
});

test("重放 connected 不释放当前会话；换端口仅接受当前 ACK，离线后拒绝复挂", async (t) => {
  const { manager, win, child, messages, connected, finishSync, reattach } = setup(t);
  const pending = manager.createRemoteWorkspaceSession(win, target, "request", scope);
  connected();
  await finishSync();
  const attach = () => messages.filter(({ type }) => type === HostMessageTypes.AttachServicePort);
  const mobile = () =>
    manager.attachRemoteWorkspaceSessionHost({
      ...scope,
      windowId: 1,
      remoteSessionId: "s",
      workspaceKey: scope.workspaceIdentity,
      clientMode: "web-remote-replayable",
    });
  const ack = (index: number) =>
    manager.confirmRendererAttachmentReady(1, {
      sessionId: "s",
      attachmentId: attach()[index]!.attachmentId!,
    });
  ack(0);
  assert.equal(await pending, "s");
  connected();
  assert.ok(!messages.some(({ type }) => type === HostMessageTypes.DisposeRemoteWorkspaceSession));
  reattach("recovery-1");
  reattach("recovery-2");
  ack(1);
  await setImmediate();
  const replies = () =>
    messages.filter(({ type }) => type === HostMessageTypes.RemoteDaemonReattachResult);
  assert.deepEqual(
    replies().map(({ ok }) => ok),
    [false],
  );
  ack(2);
  await setImmediate();
  assert.deepEqual(
    replies().map(({ ok }) => ok),
    [false, true],
  );
  assert.deepEqual(
    attach().map(({ clientMode }) => clientMode),
    Array(3).fill("desktop-continuous"),
  );
  Object.assign(stubBrowserWindow, { fromId: () => win });
  t.after(() => {
    Reflect.deleteProperty(stubBrowserWindow, "fromId");
  });
  assert.equal(mobile().remoteKind, "ssh");
  assert.equal(attach().at(-1)?.clientMode, "web-remote-replayable");
  assert.equal(
    messages.filter(({ type }) => type === HostMessageTypes.ConnectRemoteWorkspace).length,
    1,
  );
  child.emit("message", {
    type: HostResponseTypes.RemoteWorkspaceClosed,
    remoteSessionId: "s",
    reason: "connection-closed",
  });
  reattach("late");
  await setImmediate();
  assert.deepEqual(
    replies().map(({ ok }) => ok),
    [false, true, false],
  );
  assert.equal(attach().length, 4);
  assert.throws(mobile, { code: "REMOTE_SESSION_OFFLINE" });
});
