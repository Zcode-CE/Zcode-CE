import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  RemoteControlConnectionsPayload,
  WebServiceConnectionInfoPayload,
  WebServiceStatusPayload,
} from "@zcode/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  useRemoteControlWiring,
  type RemoteControlWiring,
} from "../src/hooks/useRemoteControlWiring.js";

const running = { state: "running", loopback: false, adopted: true } as const;
const stopped = { state: "stopped", loopback: true, adopted: false } as const;
const url = "http://192.168.1.2:3030";
const info = (token: string) => ({ url, linkWithToken: `${url}/?token=${token}` });
const snapshot = (...ids: string[]) => ({
  revision: 1,
  connections: ids.map((id) => ({
    id,
    address: "192.168.1.20",
    userAgent: "browser",
    role: "terminal-client" as const,
    connectedAt: 1_760_000_000_000,
  })),
});

// 只挂载 hook，根容器不需要生成 DOM。真实 effect 负责订阅、开关面板、处理迟到结果和卸载。
function mountWindow(t: test.TestContext) {
  const previous = ["window", "IS_REACT_ACT_ENVIRONMENT"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: { HTMLIFrameElement: class {} } },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: Object.assign(new EventTarget(), { defaultView: window }),
  });
  const root = createRoot(container as unknown as HTMLElement);
  const listeners = new Set<(status: WebServiceStatusPayload) => void>();
  const source = {
    status: async (): Promise<WebServiceStatusPayload> => running,
    list: async (): Promise<RemoteControlConnectionsPayload | null> => snapshot(),
    link: async (): Promise<WebServiceConnectionInfoPayload | null> => info("first"),
  };
  const platform = {
    startWebService: async () => running,
    stopWebService: async () => stopped,
    getWebServiceStatus: () => source.status(),
    getWebServiceConnections: () => source.list(),
    getWebServiceConnectionInfo: () => source.link(),
    onWebServiceChanged(handler: (status: WebServiceStatusPayload) => void) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
  };
  let current!: RemoteControlWiring;
  function Probe({ panelOpen }: { panelOpen: boolean }) {
    current = useRemoteControlWiring({ panelOpen });
    return null;
  }
  t.after(async () => {
    try {
      await act(() => root.unmount());
      assert.equal(listeners.size, 0);
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });
  return {
    source,
    get current() {
      return current;
    },
    async show(panelOpen: boolean) {
      await act(async () => {
        const children = createElement(Probe, { panelOpen });
        root.render(createElement(PlatformProvider, { platform: platform as never, children }));
      });
    },
    async broadcast(status: WebServiceStatusPayload) {
      await act(async () => {
        for (const handler of listeners) handler(status);
      });
    },
  };
}

test("打开和手动刷新都重读；两个同地址的标签页是独立连接，读取失败不等于空清单", async (t) => {
  const page = mountWindow(t);
  await page.show(false);
  assert.equal(page.current.entryStatus, "waiting");
  assert.equal(page.current.panel?.connection, null);
  page.source.list = async () => snapshot("a", "b");
  await page.show(true);
  assert.deepEqual(page.current.panel?.connections, snapshot("a", "b"));
  assert.deepEqual(page.current.panel?.connection, info("first"));
  page.source.list = async () => snapshot("b");
  page.source.link = async () => info("updated");
  await act(() => page.current.actions.refresh());
  assert.deepEqual(page.current.panel?.connections, snapshot("b"));
  assert.deepEqual(page.current.panel?.connection, info("updated"));
  page.source.list = async () => null;
  page.source.link = async () => null;
  await act(() => page.current.actions.refresh());
  assert.equal(page.current.entryStatus, "running");
  assert.equal(page.current.panel?.connections, null);
  assert.equal(page.current.panel?.connection, null);
});

test("其他窗口轮换和断开不改变 running；迟到结果不能恢复旧链接或已断开的行", async (t) => {
  const page = mountWindow(t);
  const oldList = Promise.withResolvers<RemoteControlConnectionsPayload>();
  const oldLink = Promise.withResolvers<WebServiceConnectionInfoPayload>();
  page.source.list = () => oldList.promise;
  page.source.link = () => oldLink.promise;
  await page.show(true);
  page.source.list = async () => snapshot("a", "b");
  page.source.link = async () => info("rotated");
  await page.broadcast(running);
  assert.deepEqual(page.current.panel?.connections, snapshot("a", "b"));
  assert.deepEqual(page.current.panel?.connection, info("rotated"));
  page.source.list = async () => snapshot("a");
  await page.broadcast(running);
  await act(async () => {
    oldList.resolve(snapshot("a", "b"));
    oldLink.resolve(info("old"));
  });
  assert.deepEqual(page.current.panel?.connections, snapshot("a"));
  assert.deepEqual(page.current.panel?.connection, info("rotated"));
  await page.show(false);
  assert.equal(page.current.panel?.connection, null);
  page.source.link = async () => info("reopened");
  await page.show(true);
  assert.deepEqual(page.current.panel?.connection, info("reopened"));
});

test("停服广播使在途探活和面板读取失效", async (t) => {
  const page = mountWindow(t);
  const status = Promise.withResolvers<WebServiceStatusPayload>();
  page.source.status = () => status.promise;
  await page.show(true);
  await page.broadcast(stopped);
  await act(async () => status.resolve(running));
  assert.equal(page.current.entryStatus, "off");
  const pending = Promise.withResolvers<WebServiceConnectionInfoPayload>();
  page.source.link = () => pending.promise;
  await page.broadcast(running);
  await page.broadcast(stopped);
  await act(async () => pending.resolve(info("expired")));
  assert.equal(page.current.panel?.connection, null);
  assert.equal(page.current.panel?.connections, null);
});
