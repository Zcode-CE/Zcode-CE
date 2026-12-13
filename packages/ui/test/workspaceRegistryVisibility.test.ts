import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Emitter } from "@zcode/rpc";
import {
  buildRemoteWorkspaceIdentity,
  WORKSPACE_REGISTRY_CHANGED_BROADCAST_CHANNEL,
  type WorkspaceRegistryListResult,
} from "@zcode/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { useSettings } from "../src/hooks/useSettingService.js";
import {
  resetWorkspaceRegistryCache,
  useWorkspaceRegistry,
  type WorkspaceRegistryView,
} from "../src/hooks/useWorkspaceRegistry.js";
import { buildWorkspaceSidebarRows } from "../src/hooks/workspaceSidebarRows.js";
import { useRootWorkspaceActions } from "../src/root/useRootWorkspaceActions.js";
import { useRemoteWorkspaceHistory } from "../src/root/useRemoteWorkspaceHistory.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import {
  registerRemoteWorkspaceSession,
  unregisterRemoteWorkspaceSession,
} from "../src/store/remoteWorkspaceSessionStore.js";
import { createTabStore, isWorkspaceTab } from "../src/store/tabStore.js";

const path = "/same";
const remoteA = buildRemoteWorkspaceIdentity(path, { kind: "docker", container: "one" });
const remoteB = buildRemoteWorkspaceIdentity(path, { kind: "docker", container: "two" });
const local = {
  workspaceKey: path,
  workspacePath: path,
  firstSeenAt: 1,
  lastActivityAt: 2,
  sessionCount: 1,
  activeSessionCount: 1,
  sources: ["task-index" as const],
};

test("移除不关闭已打开标签，同路径本机和远端不能互相补列或认领", () => {
  const store = createTabStore(null);
  const a = store.getState().addTab(path, { workspaceIdentity: remoteA });
  const b = store.getState().addTab(path, { workspaceIdentity: remoteB });
  const id = store.getState().addTab(path);
  const tabs = store.getState().tabs.filter(isWorkspaceTab);
  const rows = buildWorkspaceSidebarRows({
    tabs,
    registryEntries: [local],
    hiddenKeys: [remoteB],
    showAll: true,
  });
  assert.deepEqual(
    rows.map((row) => row.tab?.id),
    [id, a],
  );
  const remoteOnly = buildWorkspaceSidebarRows({
    tabs,
    registryEntries: [],
    hiddenKeys: [path, remoteA],
    showAll: false,
  });
  assert.deepEqual(
    remoteOnly.map((row) => row.tab?.id),
    [b],
  );
  assert.equal(store.getState().activateTabByPath(path, { workspaceIdentity: remoteA }), true);
  assert.equal(store.getState().activeTabId, a);
  const reopened = buildWorkspaceSidebarRows({
    tabs,
    registryEntries: [local],
    showAll: true,
  });
  assert.deepEqual(new Set(reopened.map((row) => row.tab?.id)), new Set([a, b, id]));
});

// Probe 不输出 DOM，只需要 React 事件根。按真实 mount / cleanup 顺序切换 Host。
function mountProbe(t: test.TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const actFlag = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { HTMLIFrameElement: class {} },
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: Object.assign(new EventTarget(), { defaultView: window }),
  });
  const root = createRoot(container as unknown as HTMLElement);
  t.after(() => {
    act(() => root.unmount());
    resetWorkspaceRegistryCache();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
    if (actFlag) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actFlag);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  });
  return root;
}

test("换 Host、失效广播和手动刷新都淘汰前次请求，旧成功与旧失败不能覆盖新列表", async (t) => {
  const root = mountProbe(t);
  const messages = new Emitter<{ channel: string; payload: unknown }>();
  const broadcastService = { onMessage: messages.event };
  const pending: PromiseWithResolvers<WorkspaceRegistryListResult>[] = [];
  function connect() {
    const workspaceRegistryService = {
      listWorkspaceRegistry() {
        const read = Promise.withResolvers<WorkspaceRegistryListResult>();
        pending.push(read);
        return read.promise;
      },
    };
    return act(async () => {
      root.render(
        createElement(ServiceProvider, {
          services: { workspaceRegistryService, broadcastService } as never,
          children: createElement(Probe),
        }),
      );
    });
  }
  let view!: WorkspaceRegistryView;
  function Probe() {
    view = useWorkspaceRegistry();
    useWorkspaceRegistry(); // 设置与侧栏共用同一快照和失效订阅。
    return null;
  }
  const visible = { entries: [local], defaultView: [local], generatedAt: 1, windowDays: 30 };
  const hidden = { ...visible, entries: [], defaultView: [], hiddenKeys: [path], generatedAt: 2 };
  await connect();
  const old = pending.shift()!;
  await connect();
  const beforeRemoval = pending.shift()!;
  await act(async () => {
    messages.fire({ channel: WORKSPACE_REGISTRY_CHANGED_BROADCAST_CHANNEL, payload: {} });
  });
  assert.equal(pending.length, 1);
  await act(async () => pending.shift()!.resolve(hidden));
  await act(async () => {
    old.reject(new Error("disconnected"));
    beforeRemoval.resolve(visible);
  });
  assert.equal(view.status, "ready");
  assert.deepEqual(view.entries, []);
  assert.deepEqual(view.hiddenKeys, [path]);
  await act(async () => view.reload());
  const beforeReopen = pending.shift()!;
  await act(async () => view.reload());
  await act(async () => pending.shift()!.resolve(visible));
  await act(async () => beforeReopen.resolve(hidden));
  assert.deepEqual(view.hiddenKeys, []);
  assert.deepEqual(view.entries, [local]);
});

test("其它窗口清理后，共享设置只重读一次；旧设置不得复活附加目录", async (t) => {
  const root = mountProbe(t);
  const messages = new Emitter<{ channel: string; payload: unknown }>();
  const pending: PromiseWithResolvers<Record<string, unknown>>[] = [];
  const services = {
    settingService: {
      get() {
        const read = Promise.withResolvers<Record<string, unknown>>();
        pending.push(read);
        return read.promise;
      },
    },
    broadcastService: { onMessage: messages.event },
    workspaceRegistryService: {
      listWorkspaceRegistry: async () => ({ entries: [], defaultView: [], hiddenKeys: [] }),
    },
  };
  let view!: ReturnType<typeof useSettings>;
  function Probe() {
    useSettings();
    useWorkspaceRegistry();
    useWorkspaceRegistry();
    view = useSettings();
    return null;
  }
  await act(async () => {
    root.render(
      createElement(ServiceProvider, {
        services: services as never,
        children: createElement(PlatformProvider, {
          platform: {} as never,
          children: createElement(Probe),
        }),
      }),
    );
  });
  const earlier = pending.shift()!;
  await act(async () => {
    messages.fire({ channel: WORKSPACE_REGISTRY_CHANGED_BROADCAST_CHANNEL, payload: {} });
  });
  assert.equal(pending.length, 1);
  await act(async () => pending.shift()!.resolve({ workspaceDisplayNames: { [remoteB]: "B" } }));
  await act(async () => earlier.resolve({ workspaceAdditionalDirectories: { [path]: ["/old"] } }));
  assert.equal(view.settings?.workspaceAdditionalDirectories, undefined);
  assert.deepEqual(view.settings?.workspaceDisplayNames, { [remoteB]: "B" });
  assert.equal(pending.length, 0);
});

test("恢复与切换标签不恢复列表；显式选中已有目录（本窗或另一窗口）才恢复", async (t) => {
  const root = mountProbe(t);
  const store = createTabStore(null);
  const opened = store.getState().addTab(path);
  const slow = Promise.withResolvers<{ type: string; path: string }>();
  const hidden = new Set([path, "/other", "/missing", remoteA]);
  const services = {
    fileService: {
      stat: async ({ path }: { path: string }) =>
        path === "/slow"
          ? slow.promise
          : { path, type: path === "/missing" ? "file" : "directory" },
    },
    workspaceMaintenanceService: {
      async restoreWorkspaceToList(ref: { workspacePath: string; workspaceIdentity?: string }) {
        hidden.delete(ref.workspaceIdentity?.trim() || ref.workspacePath);
      },
    },
  };
  let selectProject!: (path: string) => Promise<void>;
  function Probe() {
    const actions = useRootWorkspaceActions({
      intl: { formatMessage: ({ id }: { id: string }) => id },
      platform: {
        activateOrSetWorkspace: async (target: string) => ({ activated: target === "/other" }),
      },
      services,
      tabStoreApi: store,
      addTab: store.getState().addTab,
      workbenchGroupClientMode: "web-remote-replayable",
      supportsSettings: false,
    } as never);
    selectProject = actions.handleSelectProject;
    return null;
  }
  await act(async () => root.render(createElement(Probe)));
  await act(async () => {
    store.getState().addTab(path, { workspaceIdentity: remoteA });
    store.getState().activateTab(opened);
  });
  assert.deepEqual(hidden, new Set([path, "/other", "/missing", remoteA]));
  await act(() => selectProject(path));
  assert.equal(store.getState().activeTabId, opened);
  await act(() => selectProject("/other"));
  await act(() => selectProject("/missing"));
  assert.deepEqual(hidden, new Set(["/missing", remoteA]));
  hidden.add("/slow");
  await act(async () => {
    const earlier = selectProject("/slow");
    await selectProject(path);
    slow.resolve({ type: "directory", path: "/slow" });
    await earlier;
  });
  assert.equal(hidden.has("/slow"), true);
  assert.equal(store.getState().activeTabId, opened);
});

test("从远端目录对话框重开已有标签只恢复规范路径对应的远端身份", async (t) => {
  const root = mountProbe(t);
  const hidden = new Set([path, remoteA, remoteB]);
  const services = {
    fileService: {
      resolvePath: async () => path,
      stat: async () => ({ path, type: "directory" }),
    },
    workspaceMaintenanceService: {
      async restoreWorkspaceToList(ref: { workspacePath: string; workspaceIdentity?: string }) {
        hidden.delete(ref.workspaceIdentity ?? ref.workspacePath);
      },
    },
  };
  const target = { kind: "docker" as const, container: "one" };
  const platform = {
    onRemoteSessionClosed: () => () => {},
    onRemoteConnectionLog: () => () => {},
    disposeRemoteSession: async () => {},
  };
  const intl = { formatMessage: ({ id }: { id: string }) => id };
  const pendingId = "pending-a";
  registerRemoteWorkspaceSession({ sessionId: pendingId, target, services: services as never });
  t.after(() => unregisterRemoteWorkspaceSession(pendingId));
  let store!: ReturnType<typeof createTabStore>;
  let choose!: (id: string, dir: string) => Promise<void>;
  function Probe() {
    store = useTabStoreApi();
    const args = { intl, services, platform, tabStoreApi: store, addTab: store.getState().addTab };
    const actions = useRootWorkspaceActions({
      ...args,
      workbenchGroupClientMode: "web-remote-replayable",
      supportsSettings: false,
    } as never);
    choose = useRemoteWorkspaceHistory({
      ...args,
      persistCredentials: false,
      activateTabByPath: store.getState().activateTabByPath,
      onWorkspaceActivated: actions.handleRemoteWorkspaceActivated,
    } as never).handleSelectRemoteProject;
    return null;
  }
  await act(async () => root.render(createElement(TabStoreProvider, null, createElement(Probe))));
  const id = store.getState().addTab(path, {
    workspaceIdentity: remoteA,
    remoteSessionId: "connected-a",
    remoteTarget: target,
  });
  store.getState().addTab(path);
  assert.deepEqual(hidden, new Set([path, remoteA, remoteB]));
  await act(() => choose(pendingId, "/symlink"));
  assert.equal(store.getState().activeTabId, id);
  assert.deepEqual(hidden, new Set([path, remoteB]));
});
