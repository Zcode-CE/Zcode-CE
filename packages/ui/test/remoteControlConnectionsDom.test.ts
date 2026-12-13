import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import zhCN from "../src/i18n/locales/zh-CN.js";

async function renderPanel(props: Record<string, unknown>): Promise<string> {
  const [{ RemoteControlPanel }, { ZCodeIntlProvider }, { TooltipProvider }] = await Promise.all([
    import("../src/RemoteControlPanel.js"),
    import("../src/i18n/IntlProvider.js"),
    import("../src/components/ui/tooltip.js"),
  ]);
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        ZCodeIntlProvider,
        { initialLocale: "zh-CN" },
        createElement(RemoteControlPanel, {
          status: { state: "running", adopted: false, loopback: false },
          connection: {
            url: "http://10.0.0.5:3030",
            linkWithToken: "http://10.0.0.5:3030/?token=t",
          },
          onStart: () => {},
          onStop: () => {},
          showHeader: false,
          ...props,
        } as never),
      ),
    ),
  );
}

const CONNECTIONS = {
  connections: [
    {
      id: "c1",
      address: "192.168.1.20",
      role: "terminal-client" as const,
      userAgent: "Mozilla/5.0 (iPhone)",
      connectedAt: 1_760_000_000_000,
    },
  ],
  revision: 7,
};

test("DOM：桌面面板存在设备清单、断开单个、全部断开", async () => {
  const html = await renderPanel({
    connections: CONNECTIONS,
    onRevokeConnection: () => {},
  });
  assert.ok(html.includes("remote-control-devices"), "设备清单区块必须进 DOM");
  assert.ok(html.includes("remote-control-device-row"), "设备行必须进 DOM");
  assert.ok(html.includes("remote-control-device-revoke-one"), "断开单个必须进 DOM");
  assert.ok(html.includes("remote-control-device-revoke-all"), "全部断开必须进 DOM");
  // 设备行的四个事实都在：地址、角色、连接时间、客户端。
  assert.ok(html.includes("192.168.1.20"), "地址必须在 DOM 里");
  assert.ok(html.includes(zhCN["remotePanel.devices.role.terminalClient"]));
  assert.ok(html.includes("Mozilla/5.0 (iPhone)"), "客户端 UA 必须在 DOM 里");
  // 协议枚举值只允许出现在机器可读属性里（DOM 断言要用），不得出现在用户可见文本里。
  // 把标签与属性都剥掉后再看文本层 —— 直接 includes 会把属性也算进来，那是判据口径错了。
  const visibleText = html.replace(/<[^>]*>/g, "");
  assert.equal(
    visibleText.includes("terminal-client"),
    false,
    "不得把协议枚举值渲染成用户可见文本",
  );
  assert.ok(
    html.includes('data-remote-control-device-role="terminal-client"'),
    "角色必须同时有机器可读属性（探针据此断言）",
  );
  // 连接时间按 locale 格式化（不是裸时间戳）。
  assert.equal(html.includes("1760000000000"), false, "连接时间必须格式化后渲染");
});

test("DOM：桌面面板存在令牌轮换入口（决策④：只有桌面才有）", async () => {
  const html = await renderPanel({
    connections: CONNECTIONS,
    onRevokeConnection: () => {},
    onRotateToken: () => {},
  });
  assert.ok(html.includes("remote-control-rotate-token"), "桌面面板必须有令牌轮换入口");
  assert.ok(html.includes("轮换令牌"), "轮换入口的文案必须进 DOM");
});

test("DOM：停服与未接管时没有轮换；仅本机显示真实范围和端口，不引导扫码", async () => {
  for (const state of ["stopped", "failed", "running-untrusted"]) {
    const html = await renderPanel({ status: { state, loopback: true }, onRotateToken: () => {} });
    assert.doesNotMatch(html, /remote-control-rotate-token|remote-control-copy-link/);
  }
  const url = "http://127.0.0.1:4141";
  const html = await renderPanel({
    status: { state: "running", loopback: true, port: 4141 },
    connection: { url, linkWithToken: `${url}/?token=not-for-display` },
  });
  assert.match(html, /remote-control-copy-link/);
  assert.match(html, /data-remote-control-listen-scope="loopback"/);
  assert.match(html, /value="4141"/);
  assert.doesNotMatch(html, /not-for-display|扫码|手机、电脑都能连|remote-control-qr/);
});

test("DOM：无法确认运行状态时，只提供刷新，不继续展示过期的链接和操作", async () => {
  const url = "http://10.1.0.2:3030";
  const html = await renderPanel({
    statusReadFailed: true,
    connection: { url, linkWithToken: `${url}/?token=not-for-display` },
    connections: CONNECTIONS,
    onRefresh: () => {},
    onRotateToken: () => {},
    onRevokeConnection: () => {},
  });
  assert.match(html, /remote-control-refresh/);
  assert.ok(html.includes(zhCN["remotePanel.statusUnavailable"]));
  assert.doesNotMatch(html, /remote-control-(copy-link|rotate-token|device-revoke|devices|qr)/);
  assert.ok(!html.includes(url));
});

test("DOM：局域网只展示不含凭据的地址，支持选网卡；无可用链接也能手动刷新", async () => {
  const url = "http://10.1.0.2:3030";
  const second = "http://192.168.10.2:3030";
  const html = await renderPanel({
    connection: {
      url,
      linkWithToken: `${url}/?token=not-for-display`,
      alternatives: [{ url: second, linkWithToken: `${second}/?token=not-for-display` }],
    },
    onRefresh: () => {},
  });
  assert.ok(html.includes(url));
  assert.match(html, /remote-control-address/);
  assert.doesNotMatch(html, /not-for-display/);
  for (const host of ["0.0.0.0", "127.0.0.1", null]) {
    const address = `http://${host}:3030`;
    const unavailable = await renderPanel({
      connection: host
        ? { url: address, linkWithToken: `${address}/?token=not-for-display` }
        : null,
      onRefresh: () => {},
    });
    assert.match(unavailable, /remote-control-refresh/);
    assert.ok(unavailable.includes(zhCN["remotePanel.connection.lanUnavailable"]));
    assert.doesNotMatch(unavailable, /remote-control-copy-link|remote-control-qr|not-for-display/);
  }
});

test("DOM：只读面板隐藏断开与轮换动作", async () => {
  const html = await renderPanel({ connections: CONNECTIONS });
  for (const id of ["device-revoke-one", "device-revoke-all", "rotate-token"]) {
    assert.equal(html.includes(`remote-control-${id}`), false);
  }
  assert.ok(html.includes("remote-control-devices"));
  assert.ok(html.includes("192.168.1.20"));
});

test("DOM：区分列表不可用和零连接，两者都不提供全部断开", async () => {
  for (const state of ["unknown", "empty"] as const) {
    const html = await renderPanel({
      connections: state === "unknown" ? null : { connections: [], revision: 1 },
      onRevokeConnection: () => {},
    });
    const other = state === "empty" ? "unknown" : "empty";
    assert.ok(html.includes(zhCN[`remotePanel.devices.${state}`]));
    assert.equal(html.includes(zhCN[`remotePanel.devices.${other}`]), false);
    assert.ok(html.includes(`data-remote-control-devices="${state}"`));
    assert.equal(html.includes("remote-control-device-revoke-all"), false);
    assert.equal(html.includes("remote-control-device-row"), false);
  }
});

test("DOM：运行中监听范围锁定，且给出「仅本机」这个可生效的动作", async () => {
  const html = await renderPanel({ onRotateToken: () => {} });
  // 运行中：两个监听范围选项都必须锁定（改了不生效）。
  assert.ok(html.includes('data-remote-control-listen-locked="true"'), "运行中必须锁定监听范围");
  assert.ok(html.includes("remote-control-listen-scope-loopback"), "运行中非回环必须给一键切回环");
  // 端口输入同样锁定。
  assert.match(
    html,
    /id="remote-control-port"[^>]*disabled|disabled[^>]*id="remote-control-port"/,
    "运行中端口输入必须锁定",
  );
});

test("DOM：非运行档不锁定监听范围（下次开启用什么由用户选）", async () => {
  const [{ RemoteControlPanel }, { ZCodeIntlProvider }, { TooltipProvider }] = await Promise.all([
    import("../src/RemoteControlPanel.js"),
    import("../src/i18n/IntlProvider.js"),
    import("../src/components/ui/tooltip.js"),
  ]);
  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        ZCodeIntlProvider,
        { initialLocale: "zh-CN" },
        createElement(RemoteControlPanel, {
          status: { state: "stopped", adopted: false, loopback: true },
          onStart: () => {},
          onStop: () => {},
          showHeader: false,
        } as never),
      ),
    ),
  );
  assert.ok(html.includes('data-remote-control-listen-locked="false"'), "未运行时监听范围可选");
  // 未运行 ⇒ 不展示连接面（也就没有设备清单与切回环）。
  assert.equal(html.includes("remote-control-devices"), false, "未运行时连接面不展示");
  assert.equal(html.includes("remote-control-listen-scope-loopback"), false);
});
/* ────────────────────────────────────────────────────────────────────────────
 * 入口的触屏可发现性（spec §3.7 硬要求）与 waiting 状态承载。
 *
 * 判据：无 hover 的窄屏下，不看 tooltip 也能看出"有这个入口 + 当前状态"。
 * 这里从渲染结果验：状态词必须真的进了 DOM（不是只在源码里写了个类名），
 * 且三个状态渲染出的文本互不相同 —— 否则"常显"也只是常显同一个词。
 * ──────────────────────────────────────────────────────────────────────────── */

async function renderEntry(status: string): Promise<string> {
  const [{ RemoteControlEntryButton }, { ZCodeIntlProvider }, { TooltipProvider }] =
    await Promise.all([
      import("../src/RemoteControlEntryButton.js"),
      import("../src/i18n/IntlProvider.js"),
      import("../src/components/ui/tooltip.js"),
    ]);
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        ZCodeIntlProvider,
        { initialLocale: "zh-CN" },
        createElement(RemoteControlEntryButton, {
          entry: { status, onOpen: () => {} },
        } as never),
      ),
    ),
  );
}

test("DOM：入口在无 hover 设备上常显状态词（不看 tooltip 也能看出状态）", async () => {
  const html = await renderEntry("waiting");
  assert.ok(html.includes("remote-control-entry-status"), "常显状态词必须进 DOM");
  assert.ok(html.includes("等待连接"), "waiting 的状态词必须进 DOM");
  assert.match(html, /class="[^"]*\[@media\(hover:none\)\]:inline[^"]*"/, "必须在无 hover 时显示");
  assert.match(html, /class="hidden [^"]*\[@media\(hover:none\)\]:inline/);
  assert.ok(html.includes('data-remote-control-status="waiting"'), "入口状态必须可机器读");
  assert.ok(html.includes('data-remote-control-status-label="waiting"'));
});

test("DOM：三个入口状态渲染出三个互不相同的状态词（三态不能看起来一样）", async () => {
  const texts: string[] = [];
  for (const status of ["off", "running", "waiting"]) {
    const html = await renderEntry(status);
    const match = html.match(/data-remote-control-status-label="[^"]*"[^>]*>([^<]*)</);
    assert.ok(match, status + " 的状态词没渲染出来");
    texts.push(match[1] ?? "");
  }
  assert.equal(new Set(texts).size, 3, "三个状态的状态词必须互不相同：" + texts.join(" / "));
  assert.deepEqual(texts, ["未开启", "运行中", "等待连接"]);
});
