import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSessionId, createTraceId, type HttpClientPort } from "@zcode/contracts";
import {
  createSharedZCodeCredentialStore,
  SHARED_ZCODE_CREDENTIAL_KEYS as keys,
} from "@zcode/adapters/auth";
import { ProviderConfig, ProviderConfigMap, ZhipuAccountAccessConfig } from "@zcode/provider";
import {
  createStandaloneProviderRuntimeHeadersPort,
  readStandaloneAccountProviderConfigSnapshot,
  standaloneAccountAuthSourceCredentialKey,
  standaloneAccountIdentityCredentialKey,
  standaloneAccountProviderCredentialKey,
} from "../src/app/standalone-account-provider-runtime.js";

async function fixture(t: TestContext, family: "bigmodel" | "zai" = "bigmodel") {
  const dir = await mkdtemp(join(tmpdir(), "zcode-project-token-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "credentials.json");
  const env = { ZCODE_CREDENTIAL_SECRET: "12345678901234567890123456789012" };
  const store = createSharedZCodeCredentialStore({ env, filePath });
  const providerId = `account:${family}-individual-coding-plan`;
  const identity = standaloneAccountIdentityCredentialKey(providerId);
  const source = standaloneAccountAuthSourceCredentialKey(providerId);
  const legacy = standaloneAccountProviderCredentialKey({ providerId, accountIdentity: "user" });
  const access = family === "zai" ? keys.zaiAccessToken : keys.bigmodelAccessToken;
  const profile = family === "zai" ? keys.zaiUserInfo : keys.bigmodelUserInfo;
  const userInfo = (id: string) =>
    JSON.stringify(family === "zai" ? { user_id: id } : { id, username: id, displayName: id });
  const accountAccess = {
    type: "zhipu-account",
    accountType: family,
    mode: "individual-coding-plan",
    entitled: true,
  } as const;
  const input = {
    accountAccess,
    providerId,
    modelId: "glm",
    reason: "model-request",
    sessionId: createSessionId(),
    traceContext: { traceId: createTraceId() },
  } as const;
  const providers = new ProviderConfigMap([
    [
      providerId,
      new ProviderConfig({
        access: new ZhipuAccountAccessConfig(accountAccess),
        builtinModelIds: [input.modelId],
      }),
    ],
  ]);
  const readKeys: string[] = [];
  function reopen() {
    const reopened = createSharedZCodeCredentialStore({ env, filePath });
    return {
      ...reopened,
      async loadMany(...args: Parameters<typeof store.loadMany>) {
        readKeys.push(...args[0]);
        return reopened.loadMany(...args);
      },
      async load(key: string) {
        readKeys.push(key);
        return reopened.load(key);
      },
    };
  }
  async function entitled() {
    const snapshot = await readStandaloneAccountProviderConfigSnapshot(reopen(), env, {
      revision: "builtin",
      providers,
    });
    const value = snapshot.providers.get(providerId)?.access;
    assert.equal(value?.type, "zhipu-account");
    return value.entitled;
  }
  const requests: string[] = [];
  let status = 200;
  let gate: ((url: string) => Promise<void> | undefined) | undefined;
  const httpClient: HttpClientPort = {
    async request(request) {
      requests.push(new URL(request.url).pathname);
      await gate?.(request.url);
      let data: unknown;
      if (request.url.endsWith("getCustomerInfo")) {
        data = { organizations: [{ organizationId: "o", projects: [{ projectId: "p" }] }] };
      } else if (request.url.endsWith("/api_keys")) {
        data = [{ name: "zcode-api-key", apiKey: "id" }];
      } else {
        assert.ok(request.url.endsWith("/id/access_tokens"));
        const loginToken = new Headers(request.headers).get("authorization");
        data = {
          accessToken: loginToken === "Bearer access-a" ? "project.token.a" : "project.token.b",
          tokenType: "Bearer",
          expiresIn: 3600,
          expiresAt: 1,
        };
      }
      const body = new TextEncoder().encode(JSON.stringify({ code: 0, data, msg: "sensitive" }));
      return {
        status,
        url: request.url,
        statusText: "",
        headers: {},
        bytes: body.length,
        durationMs: 1,
        body,
      };
    },
  };
  const restart = () => createStandaloneProviderRuntimeHeadersPort(reopen(), env, httpClient);
  await store.saveMany({
    [identity]: "user",
    [profile]: userInfo("user"),
    [access]: "access-a",
    [keys.zcodeJwtToken]: "jwt",
  });
  return {
    store,
    input,
    identity,
    source,
    legacy,
    access,
    profile,
    userInfo,
    readKeys,
    requests,
    restart,
    entitled,
    setStatus(value: number) {
      status = value;
    },
    blockRequest(path = "/access_tokens") {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      gate = (url) => {
        if (!url.endsWith(path)) return;
        gate = undefined;
        entered.resolve();
        return release.promise;
      };
      return { entered: entered.promise, release: release.resolve };
    },
  };
}

for (const family of ["bigmodel", "zai"] as const) {
  test(`${family}：无来源旧 OAuth 重启可用，跨进程只复用定位，不读取坏旧 Key 或持久化 PAT`, async (t) => {
    const f = await fixture(t, family);
    assert.equal(await f.entitled(), true);
    const first = f.restart();
    const getToken = async () =>
      (await first.refreshBeforeModelRequest(f.input)).requestAuth?.apiKey;
    assert.equal(await getToken(), "project.token.a");
    assert.equal(await getToken(), "project.token.a");
    assert.equal(f.requests.length, 3);
    await f.store.save(f.legacy, "legacy-key");
    const restarted = f.restart();
    assert.equal(
      (await restarted.refreshBeforeModelRequest(f.input)).requestAuth?.apiKey,
      "project.token.a",
    );
    assert.equal(f.requests.length, 4);
    assert.equal(f.readKeys.includes(f.legacy), false);
    if (family === "zai") assert.equal(f.readKeys.includes(keys.zcodeJwtToken), false);
    const saved = JSON.parse(await readFile(f.store.filePath, "utf8"));
    const values = await f.store.loadMany(Object.keys(saved));
    assert.doesNotMatch(JSON.stringify(values), /project\.token/);
    assert.equal(values[f.legacy], "legacy-key");
    f.setStatus(401);
    await assert.rejects(
      f.restart().refreshBeforeModelRequest(f.input),
      family === "zai" ? /zcode login zai/ : /project_token_http_401/,
    );
    assert.equal(await f.store.load(f.access), "access-a");
    assert.equal(f.readKeys.includes(f.legacy), false);
  });

  test(`${family}：Host 仅更新共享账号时按新 profile 定位，旧身份不得覆盖，坏 profile 不换证`, async (t) => {
    const f = await fixture(t, family);
    const port = f.restart();
    const unsubscribe = f.store.onDidChange!(port.invalidateChangedCredentials);
    t.after(unsubscribe);
    await port.refreshBeforeModelRequest(f.input);
    await f.store.saveMany({
      [f.profile]: f.userInfo("user-b"),
      [f.access]: "access-b",
      [keys.sessionRevision]: "other",
    });
    assert.equal(
      (await port.refreshBeforeModelRequest(f.input)).requestAuth?.apiKey,
      "project.token.b",
    );
    assert.equal(await f.store.load(f.identity), "user");
    assert.equal(f.requests.filter((url) => url.endsWith("getCustomerInfo")).length, 2);
    await f.store.save(f.profile, JSON.stringify({ username: "not-an-id" }));
    assert.equal(await f.entitled(), false);
    await assert.rejects(port.refreshBeforeModelRequest(f.input), /zcode login/);
    assert.equal(f.requests.length, 6);
  });
}

test("旧登录缺少 profile 时按登录代次隔离，既不借用也不写旧身份的持久化项目位置", async (t) => {
  const f = await fixture(t);
  const port = f.restart();
  await port.refreshBeforeModelRequest(f.input);
  await f.store.delete(f.profile);
  const before = await readFile(f.store.filePath);
  await port.refreshBeforeModelRequest(f.input);
  assert.deepEqual(await readFile(f.store.filePath), before);
  await f.store.save(keys.sessionRevision, "next-login");
  await port.refreshBeforeModelRequest(f.input);
  assert.equal(f.requests.filter((url) => url.endsWith("getCustomerInfo")).length, 3);
});

test("旧记录无业务凭据或仅有共享 JWT 不鉴权，手工授权只读明确标记的私有 Key", async (t) => {
  const f = await fixture(t);
  const port = f.restart();
  await f.store.saveMany({ [f.legacy]: "manual-key", [f.access]: "Bearer jwt" });
  assert.equal(await f.entitled(), false);
  await assert.rejects(port.refreshBeforeModelRequest(f.input), /login bigmodel/);
  await f.store.delete(f.access);
  assert.equal(await f.entitled(), false);
  await assert.rejects(port.refreshBeforeModelRequest(f.input), /login bigmodel/);
  assert.equal(f.readKeys.includes(f.legacy), false);
  await f.store.saveMany({ [f.source]: "manual", [f.access]: "unused" });
  f.readKeys.length = 0;
  assert.equal(await f.entitled(), true);
  assert.deepEqual((await port.refreshBeforeModelRequest(f.input)).requestAuth, {
    apiKey: "manual-key",
  });
  assert.equal(f.readKeys.includes(f.access), false);
  assert.equal(f.readKeys.includes(keys.zcodeJwtToken), false);
  assert.deepEqual(f.requests, []);
});

test("换号时旧签发即使后到也不能交付或清掉新账号的缓存", async (t) => {
  const f = await fixture(t);
  const port = f.restart();
  const gate = f.blockRequest();
  const pending = port.refreshBeforeModelRequest(f.input);
  await gate.entered;
  await f.store.saveMany({
    [f.identity]: "user-b",
    [f.profile]: f.userInfo("user-b"),
    [f.access]: "access-b",
    [keys.sessionRevision]: "new",
  });
  const load = async () => (await port.refreshBeforeModelRequest(f.input)).requestAuth?.apiKey;
  assert.equal(await load(), "project.token.b");
  gate.release();
  await assert.rejects(pending, /scope_invalidated/);
  assert.equal(await load(), "project.token.b");
  assert.equal(f.requests.filter((url) => url.endsWith("access_tokens")).length, 2);
});

test("读取凭据期间清理运行时，旧请求不能在清理后重新开始签发", async (t) => {
  const f = await fixture(t);
  const port = f.restart();
  const pending = port.refreshBeforeModelRequest(f.input);
  port.clearProjectTokens();
  await assert.rejects(pending, /scope_invalidated/);
  assert.deepEqual(f.requests, []);
});

test("定位期间另一进程退出，迟到的 Key ID 不得写盘或继续签发", async (t) => {
  const f = await fixture(t);
  const gate = f.blockRequest("/api_keys");
  const pending = f.restart().refreshBeforeModelRequest(f.input);
  await gate.entered;
  await f.store.delete(f.access);
  const before = await readFile(f.store.filePath);
  gate.release();
  await assert.rejects(pending, /scope_invalidated/);
  assert.deepEqual(await readFile(f.store.filePath), before);
  assert.equal(
    f.requests.some((url) => url.endsWith("/access_tokens")),
    false,
  );
});

test("注销已在途的业务请求，迟到的 401 不能提示新登录凭据被拒", async (t) => {
  const f = await fixture(t, "zai");
  const gate = f.blockRequest();
  const pending = f.restart().refreshBeforeModelRequest(f.input);
  await gate.entered;
  await f.store.save(f.access, "other-account");
  f.setStatus(401);
  gate.release();
  await assert.rejects(pending, /scope_invalidated/);
});

test("没有进程内订阅时也复核登出；取消和非个人套餐不得继续签发", async (t) => {
  const f = await fixture(t);
  const port = f.restart();
  await assert.rejects(
    port.refreshBeforeModelRequest({ ...f.input, abortSignal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  await assert.rejects(
    port.refreshBeforeModelRequest({
      ...f.input,
      accountAccess: { ...f.input.accountAccess, mode: "start-plan" },
    }),
    /身份无效/,
  );
  assert.deepEqual(f.requests, []);
  const gate = f.blockRequest();
  const pending = port.refreshBeforeModelRequest(f.input);
  await gate.entered;
  await f.store.delete(f.access);
  gate.release();
  await assert.rejects(pending, /scope_invalidated/);
});
