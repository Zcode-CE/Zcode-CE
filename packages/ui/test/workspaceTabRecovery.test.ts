import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { buildRemoteWorkspaceIdentity, type RemoteWorkspaceSessionEntry } from "@zcode/shared";
import {
  createWebTabSession,
  subscribeToWorkspaceSession,
} from "../src/hooks/useTabPersistence.js";
import {
  buildRemoteWorkspaceSessionMutation,
  getRemoteWorkspaceSessionEntries,
  trimRemoteWorkspaceHistory,
} from "../src/lib/remoteWorkspaceHistory.js";
import {
  buildRemoteWorkspacePersistPatch,
  restorePersistedRemoteWorkspaceSessions,
  type WorkspaceSessionSettings,
} from "../src/root/remoteWorkspaceSessionPersistence.js";
import {
  observeLocalWorkspaceAvailability,
  resolveLocalWorkspaceAvailability,
} from "../src/root/openWorkspaceFolderEntry.js";
import { createTabStore, isWorkspaceReadOnly, isWorkspaceTab } from "../src/store/tabStore.js";
import { reconcileClosedRemoteTabs } from "../src/root/useRemoteWorkspaceTabLifecycle.js";

function remote(container: string): RemoteWorkspaceSessionEntry {
  return {
    kind: "remote",
    workspacePath: "/same",
    localWorkspacePath: "/local-mapping",
    target: { kind: "docker", container },
    lastConnectionStatus: "failed",
    lastOpenedAt: 1,
  };
}

const directory = async ({ path }: { path: string }) => ({ path, type: "directory" as const });

async function restore(settings: WorkspaceSessionSettings) {
  const tabStoreApi = createTabStore(null);
  await restorePersistedRemoteWorkspaceSessions({ settings, tabStoreApi, stat: directory });
  return tabStoreApi;
}

test("关闭远端后立即重启：保留历史而不复活标签，同路径本机和另一台远端独立", async () => {
  const a = remote("a");
  const b = remote("b");
  const keyA = buildRemoteWorkspaceIdentity(a.workspacePath, a.target);
  const keyB = buildRemoteWorkspaceIdentity(b.workspacePath, b.target);
  const tabs = await restore({
    lastWorkspaceSession: [a, b, { kind: "local", workspacePath: "/same" }],
  });
  assert.equal(tabs.getState().activeWorkspaceIdentity, null);
  assert.equal(buildRemoteWorkspacePersistPatch(tabs.getState()).lastActiveTabIndex, 2);
  assert.equal(tabs.getState().activateTabByPath("/same", { workspaceIdentity: keyB }), true);
  assert.equal(buildRemoteWorkspacePersistPatch(tabs.getState()).lastActiveTabIndex, 1);
  const closingId = tabs.getState().activeTabId!;
  tabs.getState().activateTabByPath("/same");
  assert.equal(tabs.getState().activeWorkspaceIdentity, null);
  tabs.getState().openSettingsTab();
  const saved: WorkspaceSessionSettings[] = [];
  const dispose = subscribeToWorkspaceSession(tabs, (settings) => saved.push(settings));
  tabs.getState().closeTab(closingId);
  dispose();
  assert.equal(tabs.getState().activeWorkspaceIdentity, null);
  assert.deepEqual(
    saved.at(-1)?.closedRemoteWorkspaceSessions?.map((e) => e.workspaceIdentity),
    [keyB],
  );
  const restarted = (await restore(saved.at(-1)!)).getState();
  assert.deepEqual(
    restarted.tabs.filter(isWorkspaceTab).map((t) => t.workspaceIdentity),
    [keyA, undefined],
  );
  assert.equal(restarted.tabs.filter(isWorkspaceTab)[0]?.localWorkspacePath, "/local-mapping");
  assert.equal(restarted.activateTabByPath("/same", { workspaceIdentity: keyB }), false);
  assert.deepEqual(
    getRemoteWorkspaceSessionEntries(saved.at(-1)!).map((e) => e.workspaceIdentity),
    [keyA, keyB],
  );
});

test("同一连接的多个标签关闭只释放一次，幸存者仍用自己的 session", () => {
  const store = createTabStore(null);
  const first = store.getState().addTab("/src", { workspaceIdentity: "A", remoteSessionId: "s1" });
  const second = store.getState().addTab("/src", { workspaceIdentity: "B", remoteSessionId: "s2" });
  store.getState().addTab("/src", { workspaceIdentity: "C", remoteSessionId: "s1" });
  const previous = store.getState().tabs.filter(isWorkspaceTab);
  const remembered = new Map([
    ["A", "s1"],
    ["B", "s2"],
    ["C", "s1"],
  ]);
  store.getState().closeTab(first);
  store.getState().closeTab(second);
  const remaining = store.getState().tabs.filter(isWorkspaceTab);
  const change = reconcileClosedRemoteTabs(previous, remaining, remembered);
  assert.deepEqual(change.sessionIds, new Set(["s2"]));
  assert.deepEqual(change.workspaceKeys, new Set(["A", "B"]));
  const disconnected = previous.map((tab) => ({ ...tab, remoteSessionId: undefined }));
  assert.deepEqual(
    reconcileClosedRemoteTabs(previous, disconnected, remembered).sessionIds,
    new Set(),
  );
  assert.deepEqual(
    reconcileClosedRemoteTabs(disconnected, [], remembered).sessionIds,
    new Set(["s1", "s2"]),
  );
});

test("本地活动标签在补齐前被关闭：落盘只剩未关闭项，最后关闭也会保存空集合", async () => {
  const tabs = createTabStore(null);
  const result = await restorePersistedRemoteWorkspaceSessions({
    tabStoreApi: tabs,
    settings: {
      lastWorkspaceSession: [
        { kind: "local", workspacePath: "/active" },
        { kind: "local", workspacePath: "/inactive" },
      ],
    },
    restoreMode: "active-first",
    stat: directory,
  });
  const saved: WorkspaceSessionSettings[] = [];
  const dispose = subscribeToWorkspaceSession(
    tabs,
    (settings) => saved.push(settings),
    result?.deferredRestore,
  );
  tabs.getState().closeTab(tabs.getState().activeTabId!);
  assert.equal(tabs.getState().activeWorkspacePath, "/inactive");
  assert.deepEqual(saved.at(-1)?.lastWorkspaceSession, [
    { kind: "local", workspacePath: "/inactive" },
  ]);
  tabs.getState().closeTab(tabs.getState().activeTabId!);
  dispose();
  assert.deepEqual(saved.at(-1)?.lastWorkspaceSession, []);
  const restarted = await restore({ ...saved.at(-1), recentProjects: ["/active", "/inactive"] });
  assert.deepEqual(restarted.getState().tabs, []);
});

test("空窗口和仅远端失败的窗口可以落到临时对话，不把 backing 目录补成显式标签", async () => {
  for (const lastWorkspaceSession of [[], [remote("offline")]]) {
    const tabs = createTabStore(null);
    await restorePersistedRemoteWorkspaceSessions({
      settings: { lastWorkspaceSession },
      tabStoreApi: tabs,
      conversationWorkspacePath: "/managed",
      stat: async () => assert.fail("断连远端和已创建的对话目录不应走本机 stat"),
    });
    assert.equal(tabs.getState().activeWorkspacePath, "/managed");
    assert.deepEqual(
      buildRemoteWorkspacePersistPatch(tabs.getState()).lastWorkspaceSession?.map((e) => e.kind),
      lastWorkspaceSession.map((e) => e.kind),
    );
  }
});

test("主目录缺失或变成文件只影响本机同身份；重新打开原目录能解除只读", async () => {
  const tabs = createTabStore(null);
  const entry = remote("other");
  const remoteKey = buildRemoteWorkspaceIdentity(entry.workspacePath, entry.target);
  const probes: string[] = [];
  await restorePersistedRemoteWorkspaceSessions({
    tabStoreApi: tabs,
    settings: {
      lastWorkspaceSession: [
        entry,
        { kind: "local", workspacePath: "/same" },
        { kind: "local", workspacePath: "/file" },
      ],
    },
    stat: async ({ path, checkDirectoryAccess }) => {
      if (checkDirectoryAccess) probes.push(path);
      if (path === "/same") throw new Error("ENOENT");
      return { path, type: "file" };
    },
  });
  assert.deepEqual(probes, ["/same", "/file"]);
  assert.equal(tabs.getState().activeWorkspacePath, "/same");
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/same"), true);
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/same", remoteKey), false);
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/file"), true);
  const id = tabs.getState().activeTabId;
  tabs.getState().addTab("/same", {
    availability: await resolveLocalWorkspaceAvailability(directory, "/same"),
    viewOnly: false,
  });
  assert.equal(tabs.getState().activeTabId, id);
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/same"), false);
});

test("迟到的目录校验不能让已取消的恢复覆盖另一个窗口意图", async () => {
  const tabs = createTabStore(null);
  const controller = new AbortController();
  const pending = restorePersistedRemoteWorkspaceSessions({
    settings: { lastWorkspaceSession: [{ kind: "local", workspacePath: "/old" }] },
    tabStoreApi: tabs,
    stat: directory,
    signal: controller.signal,
  });
  controller.abort();
  tabs.getState().addTab("/fresh");
  await pending;
  assert.equal(tabs.getState().activeWorkspacePath, "/fresh");
});

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

test("同路径本机和远端的展开状态分别保存，关闭一个不折叠另一个", () => {
  const saved = storage();
  const tabs = createTabStore(saved);
  const remoteKey = buildRemoteWorkspaceIdentity("/same", remote("other").target);
  const localId = tabs.getState().addTab("/same");
  tabs.getState().addTab("/same", { workspaceIdentity: remoteKey });
  tabs.getState().toggleWorkspaceExpanded("/same");
  assert.deepEqual(tabs.getState().expandedWorkspacePaths, new Set([remoteKey]));
  const restored = createTabStore(saved);
  restored
    .getState()
    .restoreTabs(["/same", { workspacePath: "/same", workspaceIdentity: remoteKey }], 1);
  assert.deepEqual(restored.getState().expandedWorkspacePaths, new Set([remoteKey]));
  tabs.getState().closeTab(localId);
  assert.deepEqual(tabs.getState().expandedWorkspacePaths, new Set([remoteKey]));
});

test("临时 Web 首屏关闭后，明确写下空快照；普通视图切换不覆盖已保存焦点", () => {
  const tabs = createTabStore(null);
  const saved: WorkspaceSessionSettings[] = [];
  const dispose = subscribeToWorkspaceSession(tabs, (settings) => saved.push(settings));
  const provisional = tabs.getState().activateOrOpenWorkspaceTab("/candidate");
  tabs.getState().closeTab(provisional);
  assert.deepEqual(saved.at(-1)?.lastWorkspaceSession, []);
  const first = tabs.getState().addTab("/first");
  tabs.getState().addTab("/second");
  tabs.getState().activateTab(first);
  const previous = saved.at(-1);
  tabs.getState().activateOrOpenWorkspaceTab("/candidate");
  tabs.getState().openSettingsTab();
  assert.equal(saved.at(-1), previous);
  assert.equal(previous?.lastActiveTabIndex, 1);
  dispose();
});

test("点击本机注册表行会检查主目录；迟到结果不改写已重新打开的新实例", async () => {
  const tabs = createTabStore(null);
  const remoteKey = buildRemoteWorkspaceIdentity("/same", remote("other").target);
  const probes: string[] = [];
  const dispose = observeLocalWorkspaceAvailability(tabs, async ({ path }) => {
    probes.push(path);
    return { path, type: "file" };
  });
  tabs.getState().addTab("/same", { workspaceIdentity: remoteKey });
  const provisional = tabs.getState().activateOrOpenWorkspaceTab("/same");
  assert.equal(tabs.getState().activeWorkspaceIdentity, null);
  tabs.getState().closeTab(provisional);
  tabs.getState().addTab("/same", { availability: "available", viewOnly: false });
  tabs.getState().activateOrOpenWorkspaceTab("/missing");
  await setImmediate();
  assert.deepEqual(probes, ["/same", "/missing"]);
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/same"), false);
  assert.equal(isWorkspaceReadOnly(tabs.getState(), "/missing"), true);
  dispose();
});

test("Web 同页签重连恢复自己的本机打开集，不带远端快照，换服务或页签不串线", async () => {
  const first = storage();
  const session = createWebTabSession("host", first);
  await session.update({
    lastWorkspaceSession: [{ kind: "local", workspacePath: "/project" }],
    closedRemoteWorkspaceSessions: [remote("offline")],
    lastActiveTabIndex: 0,
  });
  assert.deepEqual(
    (await createWebTabSession("host", first).get()).lastWorkspaceSession?.map(
      (e) => e.workspacePath,
    ),
    ["/project"],
  );
  assert.equal((await session.get()).closedRemoteWorkspaceSessions, undefined);
  assert.equal((await createWebTabSession("other", first).get()).lastWorkspaceSession, undefined);
  assert.equal(
    (await createWebTabSession("host", storage()).get()).lastWorkspaceSession,
    undefined,
  );
  await session.update({ lastWorkspaceSession: [], lastActiveTabIndex: 0 });
  assert.deepEqual((await session.get()).lastWorkspaceSession, []);
});

test("远端历史裁剪不移除仍打开的标签或共用凭据，也不写明文", () => {
  const history = Array.from({ length: 22 }, (_, index) => {
    const mutation = buildRemoteWorkspaceSessionMutation({
      remoteSessions: [],
      workspacePath: `/project-${index}`,
      target: { kind: "ssh", host: "host", username: "sample", password: "test-seed" },
      lastConnectionStatus: "connected",
      touchOpenedAt: true,
    });
    return { ...mutation.entry, lastOpenedAt: index };
  });
  const tabs = createTabStore(null);
  tabs
    .getState()
    .addTab(history[0]!.workspacePath, { workspaceIdentity: history[0]!.workspaceIdentity });
  const result = trimRemoteWorkspaceHistory(history, tabs.getState().tabs);
  assert.equal(
    result.nextRemoteSessions.some((entry) => entry.workspacePath === "/project-0"),
    true,
  );
  assert.equal(
    result.nextRemoteSessions.some((entry) => entry.workspacePath === "/project-1"),
    false,
  );
  assert.equal(
    result.nextRemoteSessions.some((entry) => entry.workspacePath === "/project-2"),
    true,
  );
  const evicted = history[1]!.target;
  assert.ok(evicted.kind === "ssh");
  assert.deepEqual(result.credentialKeysToDelete, [evicted.passwordCredentialKey]);
  assert.equal(JSON.stringify(result.nextRemoteSessions).includes("test-seed"), false);
  const shared = trimRemoteWorkspaceHistory(
    history.map((entry) => ({ ...entry, target: evicted })),
    tabs.getState().tabs,
  );
  assert.deepEqual(shared.credentialKeysToDelete, []);
});
