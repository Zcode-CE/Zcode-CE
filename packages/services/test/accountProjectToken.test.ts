import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ProviderConfig, ProviderConfigMap, ZhipuAccountAccessConfig } from "@zcode/provider";
import { Emitter, Event } from "@zcode/rpc";
import {
  getModelProviderFamilySpec,
  resolveBigModelApiOrigin,
  resolveZaiBusinessBaseUrl,
  type ProviderFamilyDomain,
  type ZCodeProtocolMessage,
  ZCODE_VERSION,
  zcodeProviderRuntimeHeadersResponseSchema,
} from "@zcode/shared";
import { createSystemCredentialCipher } from "@zcode/shared/credential-security";
import { createCodingPlanSubscriptionService } from "../src/coding-plan-subscription/codingPlanSubscriptionService.js";
import { createCredentialService } from "../src/credential/credentialService.js";
import { createServiceLogger } from "../src/logger/serviceLogger.js";
import {
  createAccountProviderConnectionResolver,
  createCodingPlanFamilyAvailabilityResolver,
  type AccountProviderConnectionSettings,
} from "../src/model-provider/accountProviderConnectionResolver.js";
import { createHostAccountRequestAuthService } from "../src/model-provider/accountProviderCredentialService.js";
import { OAuthCredentialRepo } from "../src/oauth/repo/oauthCredentialRepo.js";
import { OAuthService } from "../src/oauth/oauthService.js";
import { getCredentialsFilePath, setDataBaseDir } from "../src/paths.js";
import { createNodeApiClient } from "../src/providers/api/nodeApiClient.js";
import { createUsageStatsService } from "../src/usage-stats/usageStatsService.js";
import { createZCodeAgentRuntimeHeadersLifecycle } from "../src/zcode-agent/zcodeAgentRuntimeHeadersLifecycle.js";
import { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";

// 使用真实凭据文件和 Host 组装；只替换 fetch，任何意外请求均不会离开进程。
const personalToken = "testHead1.testPayload2.testSignature3";
const teamToken = "testHead1.testTeamPayload.testSignature4";
const team = { organizationId: "org", projectId: "team", productId: "coding-team" };
const keyPrefix = "/api/biz/v1/organization/org/projects/";
const subscriptionPath = "/api/biz/subscription/list";
const quotaPath = "/api/monitor/usage/quota/limit";
const signed = (accessToken: string) =>
  Response.json({
    code: "200",
    data: { accessToken, tokenType: "Bearer", expiresIn: 3600, expiresAt: 1234 },
  });

async function setup(t: TestContext, family: ProviderFamilyDomain = "bigmodel") {
  const root = await mkdtemp(join(tmpdir(), "zcode-plan-auth-"));
  setDataBaseDir(root);
  t.after(async () => {
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  });
  const filePath = getCredentialsFilePath();
  const spec = getModelProviderFamilySpec(family);
  const providerId = spec.individualCodingPlanProviderId;
  const legacy = `account-provider:coding-plan:${providerId}:account:alice:api-key`;
  const cipher = createSystemCredentialCipher({
    filePath,
    env: { ZCODE_CREDENTIAL_SECRET: "a".repeat(48) },
  });
  const credentialService = createCredentialService({
    cipher,
    onDidMutate: (event): void => auth.onCredentialMutation(event),
  });
  const repo = new OAuthCredentialRepo(credentialService);
  async function login(id: string, accessToken = `business-${id}`, writer = repo) {
    assert.equal(
      await writer.commitSessionChange(await writer.captureSessionSnapshot(), {
        activeProvider: family,
        providers: [
          {
            provider: family,
            tokenSet: { accessToken, zcodeJwtToken: "zcode-start" },
            profile: { id, displayName: id, username: id },
          },
        ],
      }),
      true,
    );
  }
  const calls: { url: URL; method: string; headers: Headers; body?: unknown }[] = [];
  const transport = {
    issue: async (isTeam: boolean) => signed(isTeam ? teamToken : personalToken),
    personalKeys: async () =>
      Response.json({ code: 200, data: [{ name: "zcode-api-key", apiKey: "id/me" }] }),
    pricing: async () =>
      Response.json({ code: 200, data: { productList: [{ ...team, subscribed: true }] } }),
    subscription: async () =>
      Response.json({
        code: 200,
        data: [{ productId: "coding-pro", status: "VALID", inCurrentPeriod: true }],
      }),
  };
  let teamCreated = false;
  const apiClient = createNodeApiClient({
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const { pathname } = url;
      if (pathname.endsWith("/access_tokens")) return transport.issue(pathname.includes("/team/"));
      if (pathname === subscriptionPath) return transport.subscription();
      const ok = (data: unknown) => Response.json({ code: 200, data });
      if (pathname.endsWith("/customer/getCustomerInfo"))
        return ok({
          organizations: [
            {
              organizationId: "org",
              projects: [{ projectId: "team", projectType: " 2 " }, { projectId: "me" }],
            },
          ],
        });
      if (pathname === `${keyPrefix}me/api_keys`) return transport.personalKeys();
      if (pathname === `${keyPrefix}team/api_keys`) {
        const key = { name: "zcode-team-api-key", keyType: 2, apiKey: "id-team" };
        if (method === "GET") return ok(teamCreated ? [key] : []);
        teamCreated = true;
        return ok(key);
      }
      if (pathname.endsWith("/enterprise/v2/pricing")) return transport.pricing();
      if (pathname.endsWith("/querySubscribeDetail"))
        return ok({
          hasSubscription: true,
          productId: team.productId,
          status: "EFFECTIVE",
          memberGrantStatus: "VALID",
        });
      if (pathname === quotaPath)
        return ok({ level: "pro", limits: [{ type: "TIME_LIMIT", remaining: 7 }] });
      return new Response("unexpected request", { status: 400 });
    },
  });
  const settings: AccountProviderConnectionSettings = {
    providerFamilyDomain: family,
    selections: {},
  };
  const readSettings = async () => settings;
  const auth = createHostAccountRequestAuthService({
    apiClient,
    credentialService,
    readSettings,
    oauthCredentialRepo: repo,
  });
  await login("alice");
  const record = JSON.parse(await readFile(filePath, "utf8"));
  record[legacy] = "enc:v1:bad";
  await writeFile(filePath, JSON.stringify(record));
  const resolveConnections = createAccountProviderConnectionResolver({
    readSettings,
    loadAccountIdentity: auth.loadAccountIdentity,
    loadPersonalProjectToken: auth.loadPersonalProjectToken,
    resolveFamilyAvailability: createCodingPlanFamilyAvailabilityResolver({
      apiClient,
      credentialService,
    }),
  });
  const access = new ZhipuAccountAccessConfig({
    accountType: family,
    mode: "individual-coding-plan",
  });
  const configuredProviders = new ProviderConfigMap([[providerId, new ProviderConfig({ access })]]);
  const connection = async () =>
    (await resolveConnections({ configRevision: "1", configuredProviders }))[0]!;
  const usage = createUsageStatsService({
    apiClient,
    credentialService,
    accountRequestAuthService: auth,
    env: {
      BIGMODEL_API_BASE_URL: resolveBigModelApiOrigin(process.env),
      ZAI_BUSINESS_BASE_URL: resolveZaiBusinessBaseUrl(process.env),
    },
    zcodeAgentService: { getAppUsageStats: () => assert.fail("套餐用量不得读本地统计") },
  });
  const entitlement = () =>
    usage.getEntitlementSnapshot({
      preferredProviderId: providerId,
      accountAccess: { type: "zhipu-account", family, planKind: "individual-coding-plan" },
    });
  const runtime = (
    mode: "individual-coding-plan" | "team-coding-plan" | "start-plan" = "individual-coding-plan",
  ) =>
    auth.resolveCurrent({
      providerId:
        mode === "team-coding-plan"
          ? spec.teamCodingPlanProviderId
          : mode === "start-plan"
            ? spec.startPlanProviderId
            : providerId,
      accountAccess: { type: "zhipu-account", accountType: family, mode, entitled: true },
      reason: "model-request",
    });
  return {
    apiClient,
    credentialService,
    connection,
    calls,
    spec,
    runtime,
    auth,
    login,
    entitlement,
    usage,
    filePath,
    cipher,
    settings,
    transport,
    legacy,
  };
}

for (const family of ["bigmodel", "zai"] as const) {
  test(`${family} 首登尚未选择套餐：订阅、额度与运行时共用完整项目令牌，旧密文不参与`, async (t) => {
    const h = await setup(t, family);
    const [state, entitlement] = await Promise.all([h.connection(), h.entitlement()]);
    assert.equal(state.status, "available");
    assert.equal(entitlement.subscription?.details[0]?.productId, "coding-pro");
    assert.equal(entitlement.remaining?.count, 7);
    h.settings.selections[family] = { kind: "individual-coding-plan" };
    assert.deepEqual(await h.runtime(), { apiKey: personalToken });
    assert.deepEqual(await h.runtime("start-plan"), { apiKey: "zcode-start" });
    const origin =
      family === "zai"
        ? resolveZaiBusinessBaseUrl(process.env)
        : resolveBigModelApiOrigin(process.env);
    assert.ok(
      h.calls.every(({ url }) => url.origin === origin && !url.pathname.includes("/copy/")),
    );
    const issues = h.calls.filter(({ url }) => url.pathname.endsWith("/access_tokens"));
    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.url.pathname, `${keyPrefix}me/api_keys/id%2Fme/access_tokens`);
    assert.equal(issues[0]?.headers.get("authorization"), "Bearer business-alice");
    assert.deepEqual(issues[0]?.body, { clientType: "zcode", clientVersion: ZCODE_VERSION });
    assert.deepEqual(
      h.calls
        .filter(({ url }) => [subscriptionPath, quotaPath].includes(url.pathname))
        .map(({ headers }) => headers.get("authorization")),
      [personalToken, personalToken, personalToken],
    );
    const record = JSON.parse(await readFile(h.filePath, "utf8"));
    assert.equal(record[h.legacy], "enc:v1:bad");
    const positions = Object.keys(record).filter((key) => key.startsWith("project-key-location:"));
    assert.equal(positions.length, 1);
    assert.deepEqual(JSON.parse((await h.credentialService.load(positions[0]!))!), {
      organizationId: "org",
      projectId: "me",
      apiKeyId: "id/me",
    });
    assert.ok(!JSON.stringify(entitlement).includes(personalToken));
  });

  test(`${family} 团队预热只创建套餐 ID；用量携带团队项目头，个人与团队分别签发`, async (t) => {
    const h = await setup(t, family);
    h.settings.selections[family] = { kind: "team-coding-plan", ...team };
    const subscription = createCodingPlanSubscriptionService(h);
    const pricing = await subscription.getEnterprisePricing({ family });
    assert.equal(pricing.productList[0]?.apiKeyStatus, "available");
    const created = h.calls.filter(
      ({ url, method }) => method === "POST" && url.pathname.endsWith("/api_keys"),
    );
    assert.deepEqual(
      created.map((call) => call.body),
      [{ name: "zcode-team-api-key", keyType: 2, usageScene: 1 }],
    );
    assert.equal(created[0]?.headers.get("authorization"), "business-alice");
    assert.equal(
      h.calls.some(({ url }) => url.pathname.endsWith("/access_tokens")),
      false,
    );
    const snapshot = await h.usage.getEntitlementSnapshot({
      preferredProviderId: h.spec.teamCodingPlanProviderId,
      accountAccess: { type: "zhipu-account", family, planKind: "team-coding-plan", ...team },
    });
    assert.equal(snapshot.subscription?.details[0]?.productId, team.productId);
    assert.equal(snapshot.remaining?.count, 7);
    assert.deepEqual(await h.runtime("team-coding-plan"), { apiKey: teamToken });
    const quota = h.calls.find(({ url }) => url.pathname === quotaPath)!;
    assert.equal(quota.headers.get("authorization"), teamToken);
    assert.equal(quota.headers.get("bigmodel-organization"), team.organizationId);
    assert.equal(quota.headers.get("bigmodel-project"), team.projectId);
    assert.equal(quota.url.searchParams.get("type"), "2");
    assert.equal((await h.connection()).status, "available");
    assert.equal(h.calls.filter(({ url }) => url.pathname.endsWith("/access_tokens")).length, 2);
    assert.ok(h.calls.every(({ url }) => !url.pathname.includes("/copy/")));
  });
}

test("Agent 私有请求头通道：Host 在首个模型请求上按当前连接换证，完整响应不交给渲染层", async (t) => {
  const h = await setup(t);
  h.settings.selections.bigmodel = { kind: "individual-coding-plan" };
  const lifecycle = createZCodeAgentRuntimeHeadersLifecycle(
    h.auth,
    { emit: () => assert.fail("非 Start 不能转交 UI"), hasSubscriber: () => false },
    createServiceLogger("account-runtime-test"),
  );
  const replies = Promise.withResolvers<ZCodeProtocolMessage>();
  const incoming = new Emitter<ZCodeProtocolMessage>();
  const client = new ZCodeProtocolClient({
    kind: "memory",
    onMessage: incoming.event,
    onClose: Event.None,
    async send(message) {
      replies.resolve(message);
    },
    dispose: () => incoming.dispose(),
  });
  t.after(() => {
    lifecycle.dispose();
    client.dispose();
  });
  const workspace = { workspacePath: "/test", workspaceKey: "/test" };
  const providerId = h.spec.individualCodingPlanProviderId;
  client.onRequest((request) => lifecycle.acceptRequest(client, workspace, request));
  incoming.fire({
    id: 1,
    method: "interaction/requestProviderRuntimeHeaders",
    params: {
      requestId: "model-auth",
      sessionId: "session",
      workspace,
      providerId,
      modelSelection: { providerId, modelId: "glm-test" },
      accountAccess: {
        type: "zhipu-account",
        mode: "individual-coding-plan",
        accountType: "bigmodel",
        entitled: true,
      },
      reason: "model-request",
    },
  });
  const reply = await replies.promise;
  assert.ok("result" in reply);
  assert.deepEqual(zcodeProviderRuntimeHeadersResponseSchema.parse(reply.result), {
    headersApplied: true,
    requestAuth: { apiKey: personalToken },
  });
});

test("换证的业务凭据边界：BigModel 不得下发旧 JWT 镜像，ZAI 无需读取损坏的 JWT", async (t) => {
  const local = await setup(t);
  await local.login("alice", "Bearer zcode-start");
  assert.equal((await local.connection()).status, "unknown");
  assert.equal(local.calls.length, 0);
  const zai = await setup(t, "zai");
  const values = JSON.parse(await readFile(zai.filePath, "utf8"));
  values.zcodejwttoken = "enc:v1:bad";
  await writeFile(zai.filePath, JSON.stringify(values));
  assert.equal((await zai.connection()).status, "available");
});

test("同一账号重登后，旧个人订阅响应和团队 pricing 不能更新当前连接或预热项目", async (t) => {
  const h = await setup(t);
  const external = new OAuthCredentialRepo(createCredentialService({ cipher: h.cipher }));
  const { subscription, pricing } = h.transport;
  h.transport.subscription = async () => {
    await h.login("alice", "business-alice", external);
    return subscription();
  };
  await assert.rejects(h.connection(), /project_token_scope_invalidated/);
  h.transport.pricing = async () => {
    await h.login("alice", "business-alice", external);
    return pricing();
  };
  await assert.rejects(
    createCodingPlanSubscriptionService(h).getEnterprisePricing({ family: "bigmodel" }),
    /project_token_scope_invalidated/,
  );
  assert.ok(h.calls.every(({ url }) => !url.pathname.includes("/team/")));
});

test("签发后跨窗口换号：另一账号的订阅结果不能回填当前用量", async (t) => {
  const h = await setup(t);
  h.transport.subscription = async () => {
    await h.login(
      "bob",
      "business-bob",
      new OAuthCredentialRepo(createCredentialService({ cipher: h.cipher })),
    );
    return Response.json({
      code: 200,
      data: [{ productId: "coding-old", status: "VALID", inCurrentPeriod: true }],
    });
  };
  await assert.rejects(h.entitlement(), /project_token_scope_invalidated/);
});

test("团队预热查询失败不新建、不暴露响应；签发失败仍保留已独立确认的团队订阅", async (t) => {
  const h = await setup(t);
  const apiClient = createNodeApiClient({
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/api_keys") && init?.method === "GET") {
        return new Response("sensitive", { status: 503 });
      }
      return h.apiClient.request(String(input), init);
    },
  });
  const result = await createCodingPlanSubscriptionService({
    apiClient,
    credentialService: h.credentialService,
  }).getEnterprisePricing({ family: "bigmodel" });
  assert.equal(result.productList[0]?.apiKeyStatus, "unavailable");
  assert.ok(!JSON.stringify(result).includes("sensitive"));
  assert.equal(
    h.calls.some(({ method }) => method === "POST"),
    false,
  );
  h.transport.issue = async () => new Response(null, { status: 403 });
  const snapshot = await h.usage.getEntitlementSnapshot({
    preferredProviderId: h.spec.teamCodingPlanProviderId,
    accountAccess: {
      type: "zhipu-account",
      family: "bigmodel",
      planKind: "team-coding-plan",
      ...team,
    },
  });
  assert.equal(snapshot.subscription?.details[0]?.productId, team.productId);
  assert.equal(snapshot.quota, null);
  assert.equal(
    h.calls.some(({ url }) => url.pathname === quotaPath || url.pathname.includes("/copy/")),
    false,
  );
});

test("另一窗口登出重登同账号且 access 不变：新代必须重新签发", async (t) => {
  const h = await setup(t);
  const external = createCredentialService({ cipher: h.cipher });
  h.settings.selections.bigmodel = { kind: "individual-coding-plan" };
  assert.deepEqual(await h.runtime(), { apiKey: personalToken });
  await new OAuthService(external, { apiClient: h.apiClient }).logout();
  await h.login("alice", "business-alice", new OAuthCredentialRepo(external));
  h.transport.issue = async () => signed("new.login.signature");
  assert.deepEqual(await h.runtime(), { apiKey: "new.login.signature" });
});

test("定位返回前另一窗口重登：旧代不得落盘或接着签发", async (t) => {
  const h = await setup(t);
  h.settings.selections.bigmodel = { kind: "individual-coding-plan" };
  h.transport.personalKeys = async () => {
    await h.login(
      "alice",
      "business-alice",
      new OAuthCredentialRepo(createCredentialService({ cipher: h.cipher })),
    );
    return Response.json({ code: 200, data: [{ name: "zcode-api-key", apiKey: "stale-id" }] });
  };
  await assert.rejects(h.runtime(), /project_token_scope_invalidated/);
  const record = JSON.parse(await readFile(h.filePath, "utf8"));
  assert.equal(
    Object.keys(record).some((key) => key.startsWith("project-key-location:")),
    false,
  );
  assert.equal(
    h.calls.some(({ url }) => url.pathname.endsWith("/access_tokens")),
    false,
  );
});

test("签发期间换号，或登出后用同一业务凭据重新登录：旧结果失效，旧 Key 不删", async (t) => {
  const h = await setup(t);
  h.settings.selections.bigmodel = { kind: "individual-coding-plan" };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>();
  h.transport.issue = () => {
    started.resolve();
    return pending.promise;
  };
  const stale = h.runtime();
  await started.promise;
  await h.login("bob");
  pending.resolve(signed(personalToken));
  await assert.rejects(stale, /project_token_scope_invalidated/);
  h.transport.issue = async () => signed("first.bob.signature");
  assert.deepEqual(await h.runtime(), { apiKey: "first.bob.signature" });
  const oauth = new OAuthService(h.credentialService, { apiClient: h.apiClient });
  await oauth.logout();
  await assert.rejects(h.runtime(), /unavailable/);
  await h.login("bob");
  h.transport.issue = async () => signed("second.bob.signature");
  assert.deepEqual(await h.runtime(), { apiKey: "second.bob.signature" });
  assert.equal(JSON.parse(await readFile(h.filePath, "utf8"))[h.legacy], "enc:v1:bad");
});

test("签发期间切换团队：旧项目的请求不能拿到成功材料", async (t) => {
  const h = await setup(t);
  h.settings.selections.bigmodel = { kind: "team-coding-plan", ...team };
  h.transport.issue = async () => {
    h.settings.selections.bigmodel = { kind: "team-coding-plan", ...team, projectId: "other" };
    return signed(teamToken);
  };
  await assert.rejects(h.runtime("team-coding-plan"), /project_token_scope_invalidated/);
});

test("身份缺失、旧 JWT 镜像不得发往业务端；签发失败和无权益不能混淆", async (t) => {
  const h = await setup(t);
  await h.login("alice", "zcode-start");
  assert.equal((await h.connection()).status, "unknown");
  await h.login("unknown");
  await assert.rejects(h.entitlement());
  assert.equal(h.calls.length, 0);
  await h.login("alice");
  h.transport.issue = async () => Response.json({ msg: "private response" }, { status: 403 });
  assert.equal((await h.connection()).status, "unknown");
  await assert.rejects(h.entitlement(), { message: "project_token_http_403" });
  assert.equal(
    h.calls.some(({ url }) => url.pathname === subscriptionPath),
    false,
  );
  h.transport.issue = async () => signed(personalToken);
  h.transport.subscription = async () => Response.json({ code: 500, data: [] });
  assert.equal((await h.connection()).status, "unknown");
  await assert.rejects(h.entitlement(), /entitlement refresh failed/);
  h.transport.subscription = async () => Response.json({ code: 200, data: [] });
  const inactive = await h.connection();
  assert.equal(inactive.status, "unavailable");
  assert.equal(inactive.unavailableReason, "not-entitled");
  assert.equal((await h.entitlement()).unavailableReason, "no_plan");
});

test("长 Retry-After 不提前重试，临时 503 只重试签发，损坏响应不重试", async (t) => {
  const h = await setup(t);
  h.settings.selections.bigmodel = { kind: "individual-coding-plan" };
  h.transport.issue = async () =>
    new Response("sensitive", { status: 429, headers: { "Retry-After": "60" } });
  await assert.rejects(h.runtime(), { message: "project_token_http_429" });
  h.transport.issue = async () => new Response("sensitive");
  await assert.rejects(h.runtime(), { message: "project_token_invalid_response" });
  let attempts = 0;
  h.transport.issue = async () =>
    ++attempts === 1 ? new Response(null, { status: 503 }) : signed(personalToken);
  assert.deepEqual(await h.runtime(), { apiKey: personalToken });
  assert.equal(h.calls.filter(({ url }) => url.pathname.endsWith("/access_tokens")).length, 4);
  assert.equal(h.calls.filter(({ url }) => url.pathname.endsWith("/api_keys")).length, 1);
});
