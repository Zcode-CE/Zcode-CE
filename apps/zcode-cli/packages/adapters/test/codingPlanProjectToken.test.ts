import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import test from "node:test";
import {
  createHttpClientError,
  runWithModelInvocationContext,
  type HttpClientPort,
  type HttpClientResponse,
} from "@zcode/contracts";
import { ZCODE_VERSION } from "@zcode/shared";
import {
  createCodingPlanApiKeyResolver,
  exchangeZaiBusinessToken,
} from "../src/auth/coding-plan-api-key.js";
import { createNodeHttpClientAdapter } from "../src/http/index.js";
import { anthropicReply, createTestModel } from "./modelTestFixture.js";

const input = { family: "bigmodel", accountIdentity: "user-a", accessToken: "login-a" } as const;
const customer = {
  organizations: [
    { organizationId: "first", projects: [{ projectId: "first" }] },
    {
      organizationId: "org",
      organizationName: "默认机构",
      projects: [
        { projectId: "other" },
        { projectId: "proj", projectName: "默认项目", projectType: "2" },
      ],
    },
  ],
};
const key = { name: "zcode-api-key", apiKey: "key/id" };
const list = "/api/biz/v1/organization/org/projects/proj/api_keys";
const issue = `${list}/key%2Fid/access_tokens`;
const token = {
  accessToken: "short.project.token",
  tokenType: "Bearer",
  expiresIn: 3600,
  expiresAt: 1,
};

function reply(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): HttpClientResponse {
  const body = new TextEncoder().encode(JSON.stringify({ code: 0, data }));
  return {
    body,
    status,
    statusText: "",
    url: "https://example.test/",
    bytes: body.length,
    durationMs: 1,
    headers,
  };
}

for (const family of ["bigmodel", "zai"] as const) {
  test(`${family}：回环 HTTP 定位默认项目并创建套餐 Key，真实模型请求使用完整令牌且不写入正文`, async (t) => {
    const requests: { url: string; auth?: string; key?: string | string[]; body?: unknown }[] = [];
    const server = createServer(async (req, res) => {
      const url = req.url!;
      const body = req.method === "POST" ? await json(req) : undefined;
      requests.push({ url, auth: req.headers.authorization, key: req.headers["x-api-key"], body });
      const data = url.endsWith("getCustomerInfo")
        ? customer
        : url === list
          ? req.method === "POST"
            ? key
            : []
          : url === issue
            ? token
            : undefined;
      if (data === undefined && url !== "/v1/messages") return res.writeHead(400).end();
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            data === undefined
              ? anthropicReply({ type: "text", text: "ok" })
              : { code: "200", data },
          ),
        );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server[Symbol.asyncDispose]());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const resolver = createCodingPlanApiKeyResolver({
      httpClient: createNodeHttpClientAdapter({ env: {} }),
      env: { BIGMODEL_API_BASE_URL: origin, ZAI_BUSINESS_BASE_URL: origin },
    });
    const model = await createTestModel(t, "anthropic-messages", `${origin}/v1`, {
      account: family,
    });
    const result = await runWithModelInvocationContext(
      {
        async refreshRuntimeHeadersBeforeAttempt({ accountAccess, abortSignal }) {
          assert.equal(accountAccess?.accountType, family);
          return {
            headersApplied: true,
            requestAuth: {
              apiKey: await resolver.resolve({ ...input, family }, { signal: abortSignal }),
            },
          };
        },
      },
      () => model.generateText({ messages: [{ role: "user", content: "hi" }] }),
    );
    const keyAuth = family === "zai" ? "Bearer login-a" : "login-a";
    assert.deepEqual(
      requests.map(({ url, auth }) => [url, auth]),
      [
        ["/api/biz/customer/getCustomerInfo", "login-a"],
        [list, keyAuth],
        [list, keyAuth],
        [issue, "Bearer login-a"],
        ["/v1/messages", `Bearer ${token.accessToken}`],
      ],
    );
    assert.deepEqual(requests[2]!.body, { name: "zcode-api-key", usageScene: 1 });
    assert.deepEqual(requests[3]!.body, { clientType: "zcode", clientVersion: ZCODE_VERSION });
    assert.equal(requests[4]!.key, token.accessToken);
    assert.doesNotMatch(
      JSON.stringify([result, requests[4]!.body]),
      /short\.project\.token|login-a/,
    );
  });
}

test("并发请求共享签发，取消单个等待者不会传递给公共 HTTP，短寿命令牌下次请求重新签发", async () => {
  const issued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const resolver = createCodingPlanApiKeyResolver({
    httpClient: {
      async request(request, options) {
        assert.equal(options?.signal, undefined);
        assert.equal(options?.context?.abortSignal, undefined);
        assert.equal(request.timeoutMs, 15_000);
        if (request.url.endsWith("getCustomerInfo")) return reply(customer);
        if (request.url.endsWith(list)) return reply([key]);
        assert.ok(request.url.endsWith(issue));
        calls++;
        issued.resolve();
        await release.promise;
        return reply({
          ...token,
          accessToken: `token-${calls}`,
          expiresIn: calls === 1 ? 60 : 3600,
        });
      },
    },
  });
  const controller = new AbortController();
  const first = resolver.resolve(input, { signal: controller.signal });
  const second = resolver.resolve(input);
  await issued.promise;
  controller.abort(new Error("cancelled"));
  await assert.rejects(first, /cancelled/);
  release.resolve();
  assert.equal(await second, "token-1");
  assert.equal(await resolver.resolve(input), "token-2");
  assert.equal(await resolver.resolve(input), "token-2");
  assert.equal(calls, 2);
});

for (const [failure, expected, attempts] of [
  [401, "project_token_http_401", 1],
  [404, "project_token_invalid_response", 1],
  [429, "project_token_http_429", 1],
  [503, "project_token_http_503", 2],
  ["timeout", "project_token_timeout", 2],
  ["network_error", "project_token_network_error", 2],
  ["invalid", "project_token_invalid_response", 1],
  ["unknown", "project_token_request_failed", 1],
] as const) {
  test(`签发失败 ${failure}：按状态与 Retry-After 分类，不传播原始响应、异常或凭据`, async () => {
    let issued = 0;
    const httpClient: HttpClientPort = {
      async request(request) {
        if (request.url.endsWith("getCustomerInfo")) return reply(customer);
        if (request.url.endsWith(list)) return reply([key]);
        issued++;
        if (failure === "invalid")
          return { ...reply(null), body: new TextEncoder().encode("secret-body") };
        if (failure === "unknown") throw new Error("secret-failure");
        if (typeof failure === "string")
          throw createHttpClientError({ code: failure, message: "secret-error" });
        return reply("secret-content", failure, { "Retry-After": "60" });
      },
    };
    await assert.rejects(createCodingPlanApiKeyResolver({ httpClient }).resolve(input), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, expected);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(JSON.stringify(error), /secret|login-a/);
      return true;
    });
    assert.equal(issued, attempts);
  });
}

test("Z.AI 业务登录拒绝时不透传错误体，已取消的登录不继续交换", async () => {
  let calls = 0;
  const httpClient: HttpClientPort = {
    async request() {
      calls++;
      return reply({ access_token: "sensitive" }, 401);
    },
  };
  await assert.rejects(exchangeZaiBusinessToken(httpClient, "oauth"), {
    message: "project_token_login_failed",
  });
  await assert.rejects(exchangeZaiBusinessToken(httpClient, "oauth", AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(calls, 1);
});
