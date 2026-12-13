import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConfigFileToRuntimePatchWithDiagnostics,
  ZCodeConfigFileSchema,
} from "../src/config/schema.js";
import { createMcpAdapterConnectionPool } from "../src/mcp/index.js";

test("合法隔离声明不丢服务器或禁用工具；非法值和伪造来源仅拒绝对应服务器", () => {
  const shared = { isolation: "workspace", disabledTools: ["repo/write"] };
  const { config, diagnostics } = parseConfigFileToRuntimePatchWithDiagnostics({
    mcp: {
      servers: {
        stdio: { command: "node", ...shared },
        http: { type: "http", url: "https://example.test/mcp", ...shared },
        sse: { type: "sse", url: "https://example.test/sse", ...shared },
        private: { command: "node", isolation: "session" },
        legacy: { command: "node" },
        typo: { command: "node", isolation: "workspace " },
        invalid: { command: "node", isolation: true },
        forged: { command: "node", ...shared, source: { kind: "user" } },
      },
    },
  });
  const servers = config.mcp!.servers!;
  for (const name of ["stdio", "http", "sse"]) {
    assert.equal(servers[name]?.isolation, "workspace");
    assert.deepEqual(servers[name]?.disabledTools, ["repo/write"]);
  }
  assert.equal(servers.private?.isolation, "session");
  assert.equal("isolation" in servers.legacy!, false);
  for (const name of ["typo", "invalid", "forged"]) {
    assert.equal(servers[name], undefined);
    assert.ok(diagnostics.some((item) => item.path === `mcp.servers.${name}`));
  }
});

test("连接池只在显式共享、工作区身份及服务器配置相同时跨会话复用", async () => {
  for (const isolation of [undefined, "session", "workspace"]) {
    // 真实 adapter 在分配连接后检查 enabled；测试只走租约分组，不启动外部进程。
    const config = ZCodeConfigFileSchema.parse({
      mcp: { servers: { demo: { command: "node", enabled: false, isolation } } },
    }).mcp!.servers!.demo!;
    const pool = createMcpAdapterConnectionPool();
    const connect = (sessionId: string, workspaceIdentity: string, server = config) =>
      pool.acquireLease({ sessionId }).connectServer("demo", server, {
        workingDirectory: "/repo",
        workspaceIdentity,
      });
    try {
      await connect("first", "ssh://a/repo");
      await connect("second", "ssh://a/repo");
      const sameWorkspace = isolation === "workspace" ? 1 : 2;
      assert.equal(pool.stats().activeConnections, sameWorkspace);
      await connect("third", "ssh://b/repo");
      assert.equal(pool.stats().activeConnections, sameWorkspace + 1);
      await connect("fourth", "ssh://a/repo", { ...config, disabledTools: ["write"] });
      assert.equal(pool.stats().activeConnections, sameWorkspace + 2);
    } finally {
      await pool.close();
    }
  }
});
