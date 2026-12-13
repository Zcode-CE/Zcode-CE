import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpPort, McpServerConfig } from "@zcode/contracts";
import { createMcpAdapter, createMcpConnectionPool } from "../src/mcp/index.js";
import { ProcessTreeStdioClientTransport } from "../src/mcp/stdio-transport.js";

// 只在回环地址上说 MCP；握手、探测和关闭走实际 SDK，不访问工作区配置或 OAuth 存储。
async function fixture(t: TestContext, idleGraceMs?: number) {
  const state = {
    starts: 0,
    failInitialize: false,
    holdInitialize: false,
    holdPing: false,
    initializing: Promise.withResolvers<void>(),
    resumeInitialize: Promise.withResolvers<void>(),
    probing: Promise.withResolvers<void>(),
    resumePing: Promise.withResolvers<void>(),
    probeStarted: Promise.withResolvers<number>(),
  };
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/probe-started") {
      state.probeStarted.resolve(Number(body));
      res.writeHead(204).end();
      return;
    }
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (method === "initialize") {
      state.starts++;
      state.initializing.resolve();
      if (state.holdInitialize) await state.resumeInitialize.promise;
      if (state.failInitialize) {
        res.writeHead(503).end();
        return;
      }
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      };
    } else if (method === "tools/list") {
      result = { tools: [{ name: "read", inputSchema: { type: "object" } }] };
    } else if (method === "ping") {
      state.probing.resolve();
      if (state.holdPing) {
        await state.resumePing.promise;
        res.destroy();
        return;
      }
      result = {};
    } else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config: McpServerConfig = {
    type: "http",
    protocolVersion: "legacy",
    url: `http://127.0.0.1:${address.port}/mcp`,
    headers: { Authorization: "Fixture" },
    timeoutMs: 2000,
  };
  const adapters: McpPort[] = [];
  const pool = createMcpConnectionPool({
    idleGraceMs,
    createAdapter: () => {
      const port = createMcpAdapter({ env: {} });
      adapters.push(port);
      return port;
    },
  });
  t.after(async () => {
    state.resumeInitialize.resolve();
    state.resumePing.resolve();
    await pool.close();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  return { adapters, config, pool, state, shared: { ...config, isolation: "workspace" } as const };
}

const scope = { workspaceIdentity: "fixture" };

test("握手开始前同步销毁不启动传输，也不允许已关闭的 adapter 或租约复活", async (t) => {
  const { config, pool, state } = await fixture(t);
  const direct = createMcpAdapter({ env: {} });
  t.after(() => direct.close());
  const pending = direct.connectServer("demo", config);
  await direct.close();
  assert.equal((await pending).status, "disconnected");
  assert.deepEqual(await direct.status(), {});
  await assert.rejects(direct.connectServer("demo", config), /closed/);
  const lease = pool.acquireLease();
  await lease.close();
  await assert.rejects(lease.connectServer("demo", config), /closed/);
  const other = pool.acquireLease();
  await pool.close();
  await assert.rejects(other.connectConfiguredServers({ demo: config }), /closed/);
  assert.equal(state.starts, 0);
});

test("默认按会话独立，关闭等待中的会话会回收传输，不影响同名服务器", async (t) => {
  const { adapters, config, pool, state } = await fixture(t);
  const first = pool.acquireLease();
  const second = pool.acquireLease();
  state.holdInitialize = true;
  const pending = first.connectConfiguredServers({ demo: config }, scope);
  await state.initializing.promise;
  const cancelled = assert.rejects(pending, /closed|released/);
  await first.close();
  state.holdInitialize = false;
  state.resumeInitialize.resolve();
  await cancelled;
  assert.deepEqual(await adapters[0]!.status(), {});
  assert.equal(pool.stats().activeConnections, 0);
  assert.equal((await second.connectServer("demo", config, scope)).status, "connected");
  assert.equal(state.starts, 2);
  await second.close();
  assert.deepEqual(await adapters[1]!.status(), {});
});

test("工作区首个等待者取消或预算耗尽不会中断其他会话，最后释放才回收", async (t) => {
  const { adapters, pool, state, shared } = await fixture(t, 0);
  const first = pool.acquireLease();
  const second = pool.acquireLease();
  const controller = new AbortController();
  state.holdInitialize = true;
  const pending = first.connectServer("demo", shared, { ...scope, signal: controller.signal });
  await state.initializing.promise;
  const next = second.connectServer("demo", shared, scope);
  const cancelled = assert.rejects(pending, /cancel/);
  controller.abort(new Error("cancel"));
  await cancelled;
  const partial = await first.connectServer("demo", shared, {
    ...scope,
    oauthAuthorizationTimeoutMs: 0,
  });
  assert.equal(partial.status, "connecting");
  await first.close();
  assert.equal(pool.stats().activeConnections, 1);
  state.resumeInitialize.resolve();
  assert.equal((await next).status, "connected");
  assert.equal((await second.listTools())[0]?.toolName, "read");
  assert.equal(state.starts, 1);
  await second.close();
  assert.deepEqual(await adapters[0]!.status(), {});
  assert.equal(pool.stats().activeConnections, 0);
});

test("失败不永久缓存；并发重试一次，宽限期复用，池关闭不再等待宽限期", async (t) => {
  const { adapters, pool, state, shared } = await fixture(t);
  const first = pool.acquireLease();
  const second = pool.acquireLease();
  state.failInitialize = true;
  assert.equal((await first.connectServer("demo", shared, scope)).status, "failed");
  state.failInitialize = false;
  assert.deepEqual(await first.listTools(), []);
  assert.equal(state.starts, 1);
  const retried = await Promise.all(
    [first, second].map((port) => port.connectServer("demo", shared, scope)),
  );
  assert.deepEqual(
    retried.map((result) => result.status),
    ["connected", "connected"],
  );
  await first.close();
  assert.equal(pool.stats().pendingCloseConnections, 0);
  await second.close();
  assert.equal(pool.stats().pendingCloseConnections, 1);
  const third = pool.acquireLease();
  assert.equal((await third.connectServer("demo", shared, scope)).status, "connected");
  assert.equal(pool.stats().pendingCloseConnections, 0);
  assert.equal(state.starts, 2);
  await pool.close();
  assert.deepEqual(await adapters[0]!.status(), {});
});

test("工作区宽限期只回收最后一次释放的连接", async (t) => {
  const { pool, shared } = await fixture(t, 100);
  const first = pool.acquireLease();
  await first.connectServer("demo", shared, scope);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await first.close();
  t.mock.timers.tick(50);
  const second = pool.acquireLease();
  await second.connectServer("demo", shared, scope);
  t.mock.timers.tick(50);
  assert.equal((await second.status()).demo?.status, "connected");
  await second.close();
  t.mock.timers.tick(100);
  assert.equal(pool.stats().activeConnections, 0);
});

test("共享连接探测期间退出的租约不会被迟到探测复活；余下会话可用", async (t) => {
  const { pool, state, shared } = await fixture(t, 0);
  const first = pool.acquireLease();
  const second = pool.acquireLease();
  await first.connectServer("demo", shared, scope);
  state.holdPing = true;
  const pending = second.connectServer("demo", shared, { ...scope, revalidate: true });
  await state.probing.promise;
  const cancelled = assert.rejects(pending, /closed|released/);
  await second.close();
  state.resumePing.resolve();
  await cancelled;
  assert.equal((await first.connectServer("demo", shared, scope)).status, "connected");
  assert.equal(state.starts, 2);
  await first.close();
  assert.equal(pool.stats().activeConnections, 0);
});

test(
  "默认协议探测期间销毁，close 返回前回收 SDK 的 stdio 探测子进程",
  { timeout: 5000 },
  async (t) => {
    const { config, pool, state } = await fixture(t);
    const workingDirectory = await mkdtemp(join(tmpdir(), "zcode-mcp-probe-"));
    t.after(() => rm(workingDirectory, { force: true, recursive: true }));
    const lease = pool.acquireLease();
    const program = `
    process.stdin.once('data', data => {
      if (JSON.parse(data).method === 'server/discover') {
        require('node:http').request(process.argv[1], { method: 'POST' }).end(String(process.pid));
      }
    });
    process.stdin.resume();`;
    const pending = lease.connectServer(
      "demo",
      {
        type: "stdio",
        command: process.execPath,
        args: ["-e", program, new URL("/probe-started", config.url).href],
        timeoutMs: 2000,
      },
      { workingDirectory },
    );
    const cancelled = assert.rejects(pending, /closed|released/);
    const pid = await state.probeStarted.promise;
    await lease.close();
    await cancelled;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);

test("连接池关闭时正在探测的设置租约不能重试或复活", async (t) => {
  const { adapters, pool, config, state } = await fixture(t);
  const lease = pool.acquireLease();
  await lease.connectServer("demo", config);
  state.holdPing = true;
  const pending = lease.connectConfiguredServers({ demo: config }, { revalidate: true });
  await state.probing.promise;
  const cancelled = assert.rejects(pending, /closed|released/);
  await pool.close();
  state.resumePing.resolve();
  await cancelled;
  assert.equal(state.starts, 1);
  assert.deepEqual(await adapters[0]!.status(), {});
});

test("同名配置切换时，迟到的断开不能解绑新连接", async (t) => {
  const { pool, config } = await fixture(t);
  const lease = pool.acquireLease();
  await lease.connectServer("demo", config);
  const disconnect = lease.disconnectServer("demo");
  const next = lease.connectServer("demo", { ...config, enabled: false });
  await disconnect;
  assert.equal((await next).status, "disabled");
  assert.equal((await lease.status()).demo?.status, "disabled");
});

test("stdio 关闭与 Windows 进程树托管交错，迟到的句柄也只回收一次", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "zcode-mcp-job-"));
  const attaching = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const events: string[] = [];
  const transport = new ProcessTreeStdioClientTransport(
    { command: process.execPath, args: ["-e", "process.stdin.resume()"], cwd },
    {
      windowsJobObjectFactory: async () => {
        attaching.resolve();
        await finish.promise;
        return {
          terminate() {
            events.push("terminate");
          },
          close() {
            events.push("close");
          },
        };
      },
    },
  );
  t.after(async () => {
    finish.resolve();
    await transport.close();
    await rm(cwd, { force: true, recursive: true });
  });
  const start = transport.start();
  await Promise.race([attaching.promise, start]);
  await transport.close();
  finish.resolve();
  await start;
  assert.deepEqual(events, ["terminate", "close"]);
  await transport.close();
  assert.deepEqual(events, ["terminate", "close"]);
});

test("stdio 意外退出不保留旧工具；调用可重连，显式断开不能触发恢复", async (t) => {
  const workingDirectory = await mkdtemp(join(tmpdir(), "zcode-mcp-lifetime-"));
  const port = createMcpAdapter({ env: {}, workingDirectory });
  t.after(async () => {
    await port.close();
    await rm(workingDirectory, { force: true, recursive: true });
  });
  const program = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'tools/call' && params.arguments.exit) process.exit(0);
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: {tools: {}}, serverInfo: { name: 'fixture', version: '1' } }
        : method === 'tools/list' ? { tools: [{ name: 'read', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: 'ready' }] };
      process.stdout.write(JSON.stringify({ id, jsonrpc: '2.0', result }) + '\\n');
    });`;
  const started = await port.connectServer("demo", {
    type: "stdio",
    command: process.execPath,
    args: ["-e", program],
    protocolVersion: "legacy",
    timeoutMs: 2000,
  });
  assert.equal(started.status, "connected");
  const request = { serverName: "demo", toolName: "read" };
  await assert.rejects(port.callTool({ ...request, arguments: { exit: true } }));
  assert.equal((await port.status()).demo?.status, "disconnected");
  assert.deepEqual(await port.listTools(), []);
  assert.equal((await port.callTool(request)).content[0]?.text, "ready");
  await port.disconnectServer("demo");
  await assert.rejects(port.callTool(request), /not connected/);
});
