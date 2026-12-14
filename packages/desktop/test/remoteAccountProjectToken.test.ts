import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ICredentialService, IUsageStatsService, type IServiceAccessor } from "@zcode/services";
import { disposeServiceResourcesAndWait, setDataBaseDir } from "@zcode/services/node";
import { BUILTIN_MODEL_PROVIDER_IDS } from "@zcode/shared";
import { createRemoteWorkspaceServiceCollection } from "../src/host/remoteWorkspaceServiceCollection.js";

test("旧远程附加入口没有 source Host：本机独立签发项目令牌，HTTP 限流不提前重试，退出登录后不再复用", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zcode-remote-plan-"));
  setDataBaseDir(root);
  const calls: { path: string; auth?: string }[] = [];
  const token = "testHead1.testPayload2.testSignature3";
  let limited = true;
  const server = createServer((request, response) => {
    const path = request.url!;
    calls.push({ path, auth: request.headers.authorization });
    const ok = (data: unknown) => response.end(JSON.stringify({ code: 200, data }));
    if (path.endsWith("/customer/getCustomerInfo"))
      return ok({
        organizations: [{ organizationId: "org", projects: [{ projectId: "personal" }] }],
      });
    if (path.endsWith("/api_keys")) return ok([{ name: "zcode-api-key", apiKey: "id" }]);
    if (path.endsWith("/id/access_tokens")) {
      if (limited) return response.writeHead(429, { "Retry-After": "60" }).end();
      return ok({ accessToken: token, tokenType: "Bearer", expiresIn: 3600, expiresAt: 1234 });
    }
    if (path.endsWith("/subscription/list"))
      return ok([{ productId: "coding-pro", status: "VALID", inCurrentPeriod: true }]);
    if (path.endsWith("/quota/limit"))
      return ok({ level: "pro", limits: [{ type: "TIME_LIMIT", remaining: 17 }] });
    return response.writeHead(400).end();
  });
  const previous = process.env;
  t.after(async () => {
    process.env = previous;
    setDataBaseDir(null);
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  process.env = {
    ...previous,
    ZCODE_CREDENTIAL_SECRET: "r".repeat(48),
    BIGMODEL_API_BASE_URL: origin,
    ZAI_BUSINESS_BASE_URL: origin,
  };
  for (const key of [
    "ZCODE_CREDENTIAL_SECRET_FILE",
    "ZCODE_BIGMODEL_USAGE_QUOTA_URL",
    "BIGMODEL_USAGE_QUOTA_URL",
  ])
    delete process.env[key];
  // 远端 RPC 只负责工作区服务，鉴权和用量不应向这些 channel 发请求。
  const connectionServices = new Proxy(
    {
      zcodeAgentService: { onDynamicSessionRuntimePreferencesRequest: () => () => undefined },
    },
    { get: (target, key) => Reflect.get(target, key) ?? {} },
  ) as unknown as IServiceAccessor;
  const services = createRemoteWorkspaceServiceCollection({
    clientConfigService: connectionServices.clientConfigService,
    connectionServices,
    parentPort: null,
    createReportingRemoteZCodeTaskService: (service) => service,
    createRemotePromptAttachmentTaskService: (service) => service,
    createRemotePromptAttachmentSessionService: (service) => service,
    promptAttachmentTransferService: connectionServices.promptAttachmentTransferService,
    runtimePreferencesBridge: { onError: (error) => assert.fail(String(error)) },
  });
  try {
    const credentials = services.get(ICredentialService);
    const usage = services.get(IUsageStatsService);
    await credentials.save("oauth:active_provider", "bigmodel");
    await credentials.save(
      "oauth:bigmodel:user_info",
      JSON.stringify({ id: "alice", username: "alice", displayName: "alice" }),
    );
    await credentials.save("oauth:bigmodel:access_token", "business");
    const snapshot = () =>
      usage.getEntitlementSnapshot({
        preferredProviderId: BUILTIN_MODEL_PROVIDER_IDS.bigmodelIndividualCodingPlan,
        accountAccess: {
          type: "zhipu-account",
          family: "bigmodel",
          planKind: "individual-coding-plan",
        },
        allowEnvApiKey: false,
      });
    await assert.rejects(snapshot(), { message: "project_token_http_429" });
    assert.equal(calls.filter(({ path }) => path.endsWith("/access_tokens")).length, 1);
    limited = false;
    assert.equal((await snapshot()).remaining?.count, 17);
    assert.deepEqual(
      calls.slice(-3).map(({ auth }) => auth),
      ["Bearer business", token, token],
    );
    assert.ok(calls.every(({ path }) => !path.includes("/copy/")));
    await credentials.delete("oauth:bigmodel:access_token");
    const count = calls.length;
    await assert.rejects(snapshot());
    assert.equal(calls.length, count);
  } finally {
    await disposeServiceResourcesAndWait(services);
  }
});
