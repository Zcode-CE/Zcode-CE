import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { McpServerConfig } from "@zcode/contracts";
import { createSystemCredentialCipher } from "@zcode/shared/credential-security";
import { createSharedZCodeCredentialStore } from "../src/auth/shared-credentials.js";
import { createMcpAdapterConnectionPool } from "../src/mcp/index.js";
import type { McpOAuthAuthorizationContext } from "../src/mcp/oauth.js";

const scope = { workspaceIdentity: "sse-fixture" };
const call = { serverName: "demo", toolName: "read" };

// 回环对端直接收发 SSE、JSON-RPC 和 OAuth 报文。凭据使用临时文件和本次测试的内存密钥，
// 不读取用户目录、不依赖系统密钥库，也不启动浏览器。
async function fixture(t: TestContext, pause?: "discovery" | "token" | "refresh") {
  const dir = await mkdtemp(join(tmpdir(), "zcode-mcp-sse-"));
  const filePath = join(dir, "credentials.json");
  let key: string | null = null;
  const cipher = createSystemCredentialCipher({
    filePath,
    env: {},
    keyStore: {
      async get() {
        return key;
      },
      async set(value) {
        key = value;
      },
    },
  });
  const credentialStore = createSharedZCodeCredentialStore({ filePath, cipher });
  const prompts: McpOAuthAuthorizationContext[] = [];
  const pool = createMcpAdapterConnectionPool({
    env: {},
    mcpOAuth: {
      credentialStore,
      onAuthorizationRequired(context) {
        prompts.push(context);
      },
    },
  });
  const state = {
    calls: 0,
    streams: 0,
    refreshes: 0,
    exchanges: 0,
    endAfterList: false,
    deny: undefined as "stream" | "call" | undefined,
    token: randomUUID(),
    paused: Promise.withResolvers<void>(),
    resume: Promise.withResolvers<void>(),
  };
  const streams = new Map<string, ServerResponse>();
  const codes = new Map<string, URLSearchParams>();
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url!, origin);
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    };
    if (pathname === "/.well-known/oauth-protected-resource/sse") {
      return json({ resource: `${origin}/sse`, authorization_servers: [origin] });
    }
    if (pathname === "/.well-known/oauth-authorization-server") {
      if (pause === "discovery") {
        state.paused.resolve();
        await state.resume.promise;
      }
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        registration_endpoint: `${origin}/register`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (pathname === "/authorize") {
      const target = new URL(searchParams.get("redirect_uri")!);
      assert.equal(target.hostname, "127.0.0.1");
      target.searchParams.set("state", searchParams.get("state")!);
      if (searchParams.has("deny")) {
        target.searchParams.set("error", "access_denied");
      } else {
        const code = randomUUID();
        codes.set(code, searchParams);
        target.searchParams.set("code", code);
      }
      res.writeHead(302, { Location: target.href }).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (pathname === "/register") {
      return json({ ...JSON.parse(body), client_id: randomUUID() }, 201);
    }
    if (pathname === "/token") {
      const form = new URLSearchParams(body);
      const refresh = form.get("grant_type") === "refresh_token";
      if (refresh) {
        state.refreshes++;
        if (pause !== "refresh") return json({ error: "invalid_grant" }, 400);
      } else {
        const code = form.get("code")!;
        const grant = codes.get(code);
        codes.delete(code);
        const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
        if (
          grant?.get("code_challenge") !== challenge ||
          grant.get("redirect_uri") !== form.get("redirect_uri") ||
          grant.get("client_id") !== form.get("client_id")
        ) {
          return json({ error: "invalid_grant" }, 400);
        }
        state.exchanges++;
      }
      if (pause === (refresh ? "refresh" : "token")) {
        state.paused.resolve();
        await state.resume.promise;
      }
      state.token = randomUUID();
      return json({
        access_token: state.token,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: randomUUID(),
      });
    }
    if (state.deny === "stream" || req.headers.authorization !== `Bearer ${state.token}`) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.method === "GET" && pathname === "/sse") {
      const endpoint = `/messages/${++state.streams}`;
      streams.set(endpoint, res);
      res.on("close", () => streams.delete(endpoint));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`retry: 1\nevent: endpoint\ndata: ${endpoint}\n\n`);
      return;
    }
    const stream = streams.get(pathname);
    if (!stream || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const { id, method, params } = JSON.parse(body);
    if (method === "tools/call" && state.deny === "call") {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (method === "tools/call" && params.arguments.fail) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(202).end();
    if (id === undefined) return;
    let result: unknown;
    if (method === "initialize") {
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "sse", version: "1" },
      };
    } else if (method === "tools/list") {
      result = { tools: [{ name: "read", description: pathname, inputSchema: { type: "object" } }] };
    } else if (method === "tools/call") {
      state.calls++;
      if (params.arguments.drop) {
        stream.destroy();
        return;
      }
      result = { content: [{ type: "text", text: pathname }] };
    } else {
      result = {};
    }
    stream.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
    if (method === "tools/list" && state.endAfterList) stream.end();
  });
  t.after(async () => {
    state.resume.resolve();
    await pool.close();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
    await rm(dir, { force: true, recursive: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const config: McpServerConfig = {
    type: "sse",
    url: `${origin}/sse`,
    timeoutMs: 2000,
    oauth: { type: "authorization_code" },
  };
  const prompt = (index: number) =>
    t.waitFor(() => {
      const context = prompts[index];
      assert.ok(context);
      return context;
    });
  return { config, credentialStore, lease: pool.acquireLease(), pool, prompt, prompts, state, streams };
}

async function authorize(context: McpOAuthAuthorizationContext, deny = false) {
  const url = new URL(context.authorizationUrl);
  assert.equal(url.hostname, "127.0.0.1");
  if (deny) url.searchParams.set("deny", "1");
  const response = await fetch(url);
  await response.text();
  assert.equal(response.status, deny ? 400 : 200);
}

test("SSE 空闲流结束和调用中断流撤下旧工具；单次 POST 错误不拆流，显式再连重新握手", async (t) => {
  const { config, lease, state, streams } = await fixture(t);
  const direct = { ...config, oauth: undefined, headers: { Authorization: `Bearer ${state.token}` } };
  assert.equal((await lease.connectServer("demo", direct)).status, "connected");
  await assert.rejects(lease.callTool({ ...call, arguments: { fail: true } }));
  assert.equal((await lease.callTool(call)).content[0]?.text, "/messages/1");
  streams.get("/messages/1")!.end();
  await t.waitFor(async () => assert.equal((await lease.status()).demo?.status, "disconnected"));
  assert.deepEqual(await lease.listTools(), []);
  assert.equal((await lease.connectServer("demo", direct)).status, "connected");
  assert.equal((await lease.listTools())[0]?.description, "/messages/2");
  await assert.rejects(lease.callTool({ ...call, arguments: { drop: true } }));
  assert.equal((await lease.status()).demo?.failureKind, "unexpected_disconnect");
  assert.deepEqual(await lease.listTools(), []);
  assert.equal(state.calls, 2);
  assert.equal(state.streams, 2);
  await lease.close();
  assert.deepEqual(await lease.listTools(), []);
});

test("SSE 工具清单的最后一帧与断流同时到达，不能重新发布已关闭的连接", async (t) => {
  const { config, lease, state } = await fixture(t);
  state.endAfterList = true;
  const direct = { ...config, oauth: undefined, headers: { Authorization: `Bearer ${state.token}` } };
  await lease.connectServer("demo", direct);
  await t.waitFor(async () => assert.notEqual((await lease.status()).demo?.status, "connected"));
  assert.deepEqual(await lease.listTools(), []);
  assert.equal(state.streams, 1);
});

test("OAuth 拒绝、旧 state 回调、授权重连和共享租约退出", { timeout: 5000 }, async (t) => {
  const { config, lease, pool, prompt, state, streams } = await fixture(t);
  const shared = { ...config, isolation: "workspace" } as const;
  const first = lease.connectServer("demo", shared, scope);
  const denied = await prompt(0);
  await authorize(denied, true);
  assert.equal((await first).failureKind, "oauth_authorization_failed");
  assert.deepEqual(await lease.listTools(), []);
  const retry = lease.connectServer("demo", shared, scope);
  const current = await prompt(1);
  const other = pool.acquireLease();
  const joined = other.connectServer("demo", shared, scope);
  const cancelled = assert.rejects(retry, /released/);
  await lease.close();
  await cancelled;
  const stale = new URL(current.redirectUrl);
  stale.searchParams.set("state", new URL(denied.authorizationUrl).searchParams.get("state")!);
  stale.searchParams.set("code", randomUUID());
  assert.equal((await fetch(stale)).status, 400);
  assert.equal(state.exchanges, 0);
  await authorize(current);
  const connected = await joined;
  assert.equal(connected.status, "connected", connected.error);
  assert.deepEqual(await lease.listTools(), []);
  assert.equal((await other.callTool(call)).content[0]?.text, "/messages/1");
  await pool.close();
  await t.waitFor(() => assert.equal(streams.size, 0));
  assert.deepEqual(await other.listTools(), []);
  assert.equal(state.streams, 1);
});

test("OAuth 运行中失效，重新授权期间和拒绝后均不提供旧工具；手动再连恢复", { timeout: 5000 }, async (t) => {
  const { config, lease, prompt, state } = await fixture(t);
  const start = lease.connectServer("demo", config);
  await authorize(await prompt(0));
  const connected = await start;
  assert.equal(connected.status, "connected", connected.error);
  assert.equal((await lease.listTools())[0]?.description, "/messages/1");
  state.token = randomUUID();
  const failed = assert.rejects(lease.callTool(call));
  const renewal = await prompt(1);
  assert.equal(state.refreshes, 1);
  assert.deepEqual(await lease.listTools(), []);
  assert.equal((await lease.status()).demo?.toolCount, 0);
  await authorize(renewal, true);
  await failed;
  assert.equal((await lease.status()).demo?.failureKind, "oauth_authorization_failed");
  await assert.rejects(lease.callTool(call), /not connected/);
  const retry = lease.connectServer("demo", config);
  await authorize(await prompt(2));
  assert.equal((await retry).status, "connected");
  assert.equal((await lease.callTool(call)).content[0]?.text, "/messages/2");
  assert.equal(state.calls, 1);
});

for (const stage of ["stream", "call"] as const) {
  test(`OAuth ${stage} 授权后仍返回 401，停止恢复且撤下工具`, { timeout: 5000 }, async (t) => {
    const { config, lease, prompt, prompts, state } = await fixture(t);
    state.deny = stage;
    const start = lease.connectServer("demo", config);
    await authorize(await prompt(0));
    const status = await start;
    if (stage === "call") {
      assert.equal(status.status, "connected");
      const rejected = assert.rejects(lease.callTool(call));
      await authorize(await prompt(1));
      await rejected;
    }
    assert.equal(prompts.length, stage === "call" ? 2 : 1);
    assert.equal((await lease.status()).demo?.failureKind, "oauth_authorization_failed");
    assert.deepEqual(await lease.listTools(), []);
    assert.equal(state.calls, 0);
  });
}

test("OAuth 等待中手动断开撤销授权入口并关闭回调端口", { timeout: 5000 }, async (t) => {
  const { config, lease, prompt, state } = await fixture(t);
  const cancelled = assert.rejects(lease.connectServer("demo", config), /released/);
  const { redirectUrl } = await prompt(0);
  const disconnected = await lease.disconnectServer("demo");
  await cancelled;
  assert.equal(disconnected?.status, "disconnected");
  assert.equal(disconnected.authorization, undefined);
  await assert.rejects(fetch(redirectUrl), (error: TypeError & { cause: NodeJS.ErrnoException }) =>
    error.cause?.code === "ECONNREFUSED",
  );
  assert.equal(state.exchanges, 0);
  assert.deepEqual(await lease.listTools(), []);
});

test("SSE 握手刷新令牌时关闭，迟到的刷新不得重开已回收的流", { timeout: 5000 }, async (t) => {
  const { config, credentialStore, lease, pool, prompt, state, streams } = await fixture(t, "refresh");
  const start = lease.connectServer("demo", config);
  await authorize(await prompt(0));
  assert.equal((await start).status, "connected");
  await lease.disconnectServer("demo");
  state.token = randomUUID();
  const cancelled = assert.rejects(lease.connectServer("demo", config), /closed|released/);
  await state.paused.promise;
  const refreshed = Promise.withResolvers<void>();
  const stop = credentialStore.onDidChange!(() => refreshed.resolve());
  t.after(stop);
  const closing = lease.close();
  state.resume.resolve();
  await Promise.all([cancelled, closing, refreshed.promise]);
  // 已提交的 refresh 仍按共享凭据锁完成轮换；只有新的显式连接可以使用它打开流。
  const next = pool.acquireLease();
  assert.equal((await next.connectServer("demo", config)).status, "connected");
  assert.equal((await next.callTool(call)).content[0]?.text, "/messages/2");
  assert.equal(state.streams, 2);
  await pool.close();
  await t.waitFor(() => assert.equal(streams.size, 0));
});

for (const stage of ["discovery", "token"] as const) {
  test(`OAuth ${stage} 响应迟于回收时，不能再提示授权或发布旧凭据`, { timeout: 5000 }, async (t) => {
    const { config, lease, pool, prompt, prompts, state } = await fixture(t, stage);
    const cancelled = assert.rejects(lease.connectServer("demo", config), /closed|released/);
    if (stage === "token") await authorize(await prompt(0));
    await state.paused.promise;
    const closing = lease.close();
    state.resume.resolve();
    await closing;
    await cancelled;
    assert.deepEqual(await lease.listTools(), []);
    const expected = stage === "token" ? 1 : 0;
    assert.equal(prompts.length, expected);
    const next = pool.acquireLease();
    const pending = next.connectServer("demo", config);
    const fresh = await prompt(expected);
    assert.equal(state.streams, 0);
    await authorize(fresh);
    assert.equal((await pending).status, "connected");
  });
}
