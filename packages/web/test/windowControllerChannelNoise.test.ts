import assert from "node:assert/strict";
import test from "node:test";
import { createWebFixture, openWorkspace } from "./webWorkspaceFixture.js";

test("加载 web 客户端不得向不存在的 window-controller 通道发 RPC（服务端日志零 Unknown channel）", async (t) => {
  const fixture = await createWebFixture(t);
  if (!fixture) return;
  let serverLog = "";
  const server = await fixture.startServer(fixture.workspaces, {
    onOutput: (chunk) => {
      serverLog += chunk;
    },
  });
  const countWindowControllerNoise = () =>
    serverLog
      .split("\n")
      .filter((line) => line.includes("Unknown channel") && line.includes("window-controller"))
      .length;

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    const context = await fixture.browser.newContext({ viewport });
    try {
      const page = await context.newPage();
      await openWorkspace(page, server.url);
      // 必须有真实的会话列表订阅，否则「零噪音」可能只是没有进入工作台。
      await page.locator('[data-testid^="task-item-"]').first().waitFor({ state: "attached" });
      await page.waitForTimeout(8_000);
    } finally {
      await context.close();
    }
    assert.equal(
      countWindowControllerNoise(),
      0,
      `${viewport.width}：不得出现 Unknown channel: window-controller`,
    );
  }
  t.diagnostic("390×844 与 1440×900 各加载一次后，window-controller 噪音计数 = 0");
});
