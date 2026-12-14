import assert from "node:assert/strict";
import test from "node:test";
import {
  ProjectAccessTokenClient,
  ProjectAccessTokenHttpStatusError,
  ProjectAccessTokenTransientError,
  projectAccessTokenFingerprint,
  type ProjectAccessTokenInput,
} from "../src/index.js";

const input: ProjectAccessTokenInput = {
  family: "bigmodel",
  origin: "https://example.test",
  accountId: "user-a",
  loginToken: "Bearer login-a",
};
const team = { organizationId: "org", projectId: "team" };
const customer = {
  code: "200",
  data: {
    organizations: [
      {
        organizationId: "org",
        projects: [
          { projectId: "team", projectType: "2" },
          { projectId: "personal", projectType: 1 },
        ],
      },
    ],
  },
};
const existing = { code: 0, data: [{ name: "zcode-api-key", apiKey: "key/id" }] };
function issued(token: string) {
  return {
    code: "0",
    // 服务端时钟与本地不一致，签发后应按相对寿命使用。
    data: { accessToken: token, tokenType: "Bearer", expiresIn: 300, expiresAt: 1 },
  };
}

test("个人及团队按项目创建专用 Key；只保存位置，重启后必须重新签发", async () => {
  for (const [family, selection] of [
    ["bigmodel", undefined],
    ["zai", undefined],
    ["bigmodel", team],
  ] as const) {
    const options = { ...input, family, team: selection };
    const projectId = selection?.projectId ?? "personal";
    const list = `/api/biz/v1/organization/org/projects/${projectId}/api_keys`;
    const calls: { path: string; auth: string | null; project: string | null; body?: unknown }[] =
      [];
    const locations = new Map<string, string>();
    const client = () =>
      new ProjectAccessTokenClient({
        locationStore: {
          load: async (key) => locations.get(key) ?? null,
          save: async (key, value) => {
            locations.set(key, value);
          },
          delete: async (key) => {
            locations.delete(key);
          },
        },
        request: async (url, init) => {
          const headers = new Headers(init.headers);
          const path = new URL(url).pathname;
          const body = init.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({
            path,
            auth: headers.get("authorization"),
            project: headers.get("bigmodel-project"),
            body,
          });
          if (path.endsWith("getCustomerInfo")) return customer;
          if (path === list && init.method === "GET")
            return { code: 200, data: [null, { name: "other" }] };
          if (path === list && init.method === "POST")
            return { code: 200, data: { ...body, apiKey: "key/id" } };
          if (path === `${list}/key%2Fid/access_tokens` && init.method === "POST")
            return issued(`a.b.${calls.length}`);
          throw new Error("unexpected request");
        },
      });
    const first = client();
    const values = await Promise.all([first.resolve(options), first.resolve(options)]);
    assert.deepEqual(values[0], values[1]);
    assert.equal(values[0].token, "a.b.4");
    assert.equal((await client().resolve(options)).token, "a.b.5");
    assert.deepEqual(
      calls.map((entry) => entry.auth),
      [
        "login-a",
        family === "zai" ? "Bearer login-a" : "login-a",
        family === "zai" ? "Bearer login-a" : "login-a",
        "Bearer login-a",
        "Bearer login-a",
      ],
    );
    assert.equal(calls[1].project, selection?.projectId ?? null);
    assert.deepEqual(
      calls[2].body,
      selection
        ? { name: "zcode-team-api-key", keyType: 2, usageScene: 1 }
        : { name: "zcode-api-key", usageScene: 1 },
    );
    assert.deepEqual(JSON.parse([...locations.values()][0]), {
      organizationId: "org",
      projectId,
      apiKeyId: "key/id",
    });
    assert.doesNotMatch(JSON.stringify([...locations]), /login-a|a\.b\./);
  }
});

function existingClient(issue: () => Promise<unknown>, now = Date.now) {
  return new ProjectAccessTokenClient({
    now,
    random: () => 0,
    request: async (url, init) => {
      if (url.endsWith("getCustomerInfo")) return customer;
      if (url.endsWith("api_keys") && init.method === "GET") return existing;
      if (url.endsWith("access_tokens")) return issue();
      throw new Error("unexpected request");
    },
  });
}

test("刷新遇到短暂断网只能复用未过期令牌，权限拒绝不得回退", async () => {
  let now = 1_000_000;
  let attempts = 0;
  let failure: Error | undefined;
  const client = existingClient(
    async () => {
      attempts++;
      if (failure) throw failure;
      return issued(`token-${attempts}`);
    },
    () => now,
  );
  assert.equal((await client.resolve(input)).token, "token-1");
  failure = new ProjectAccessTokenTransientError({ kind: "network" });
  now += 190_000;
  assert.equal((await client.resolve(input)).token, "token-1");
  assert.equal(attempts, 2);
  now += 110_000;
  await assert.rejects(client.resolve(input), { code: "project_token_network_error" });
  assert.equal(attempts, 4);
  failure = undefined;
  assert.equal((await client.resolve(input)).token, "token-5");
  now += 190_000;
  failure = new ProjectAccessTokenHttpStatusError(403);
  await assert.rejects(client.resolve(input), { code: "project_token_http_403" });
  assert.equal(attempts, 6);
});

test("迟到的拒绝只淘汰被拒的那一代，退出或切换登录必须作废在途签发", async () => {
  let serial = 0;
  const client = existingClient(async () => issued(`token-${++serial}`));
  const rejectedProjectTokenFingerprint = await projectAccessTokenFingerprint(
    (await client.resolve(input)).token,
  );
  const retry = { ...input, rejectedProjectTokenFingerprint };
  assert.equal((await client.resolve(retry)).token, "token-2");
  assert.equal((await client.resolve(retry)).token, "token-2");
  for (const action of ["clear", "switch"]) {
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<unknown>();
    const pending = existingClient(async () => {
      started.resolve();
      return late.promise;
    });
    const old = pending.resolve(input);
    await started.promise;
    if (action === "clear") pending.clear();
    else
      await assert.rejects(
        pending.resolve({
          ...input,
          loginToken: "login-b",
          accountId: "user-b",
          team: { ...team, projectId: "absent" },
        }),
        { code: "project_token_project_unavailable" },
      );
    late.resolve(issued("obsolete"));
    await assert.rejects(old, { code: "project_token_scope_invalidated" });
  }
});

test("禁用、格式错误或服务端异常均不能返回缓存密钥或泄漏响应", async () => {
  for (const [response, code] of [
    [{ code: 200, data: { enable: false } }, "project_token_disabled"],
    [
      { code: 200, data: { ...issued("sensitive").data, expiresIn: 0 } },
      "project_token_invalid_response",
    ],
    [{ code: 403, data: issued("sensitive").data }, "project_token_invalid_response"],
    [new Error("sensitive"), "project_token_request_failed"],
  ] as const) {
    const client = existingClient(async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    await assert.rejects(client.resolve(input), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, code);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /sensitive|login-a/);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
