// Modified by ZCode: 对照 zai-org/ZCode 82a618d4 的请求用例，以 CE 的 Registry 和 node:test 截获 SDK 出站请求。
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  type Logger,
  ModelErrorCode,
  type ModelInputMessage,
  type ModelRequest,
  runWithModelInvocationContext,
} from "@zcode/contracts";
import { API_TYPES, createTestModel } from "./modelTestFixture.js";
import { getStatusCode } from "../src/model/failure-inspection.js";
import { toWellFormedModelRequest } from "../src/model/request-text-normalization.js";
import { defaultRuntime } from "../src/model/runner-runtime.js";
import {
  createModelRequestAttributionHeaders,
  type ModelStatusContext,
} from "../src/model/runner-status.js";

const VALID = "中文 e\u0301 \u{20000} \u{1F680}";
const HIGH = "\ud83d";
const LOW = "\ude80";
const REPLACEMENT = "\ufffd";
const EVENT = "model.request.lone_surrogate_sanitized";

function recordWarnings(t: TestContext) {
  const warn = t.mock.fn<Logger["warn"]>();
  const logger: Logger = {
    debug: t.mock.fn(),
    info: t.mock.fn(),
    warn,
    error: t.mock.fn(),
    child: () => logger,
  };
  return {
    logger,
    warnings: () =>
      warn.mock.calls.map(({ arguments: args }) => args[1]).filter((c) => c?.event === EVENT),
  };
}

test("合法 Unicode、字面转义和非发送字段不触发复制或告警", (t) => {
  const { logger, warnings } = recordWarnings(t);
  const request = {
    messages: [{ role: "user" as const, content: `${VALID} \\ud83d` }],
    tools: [{ name: "read", inputSchema: {}, outputSchema: { description: HIGH } }],
    metadata: { note: LOW },
    providerOptions: { note: HIGH },
  };
  assert.equal(toWellFormedModelRequest(request, logger), request);
  assert.deepEqual(warnings(), []);
});

test("多部件、工具及推理只复制变动路径；共享文本每处修复，二进制和类实例不展开", (t) => {
  const { logger, warnings } = recordWarnings(t);
  const image = {
    type: "image" as const,
    mediaType: "image/png",
    dataUrl: "data:image/png;base64,AQID",
  };
  const shared = { type: "text" as const, text: `${LOW}${VALID}${HIGH}` };
  const bytes = new Uint8Array([0xd8, 0x00]);
  const opaque = new (class {
    note = HIGH;
  })();
  const input = { bytes, opaque, [HIGH]: LOW };
  const messages: ModelInputMessage[] = [
    { role: "system", content: VALID },
    { role: "user", content: [image, shared] },
    {
      role: "assistant",
      content: [{ type: "reasoning", text: HIGH }],
      toolCalls: [{ id: "call", name: "read", input }],
    },
    { role: "tool", toolCallId: "call", toolName: "read", content: [shared] },
  ];
  const tool = {
    name: `read${LOW}`,
    inputSchema: {},
    outputSchema: { title: HIGH },
    execute: () => bytes,
  };
  const request = { messages, tools: [tool], abortSignal: new AbortController().signal };
  const result = toWellFormedModelRequest(request, logger);
  assert.equal(result.messages[0], messages[0]);
  const user = result.messages[1]!.content;
  assert.ok(Array.isArray(user));
  assert.equal(user[0], image);
  const expected = { type: "text", text: `${REPLACEMENT}${VALID}${REPLACEMENT}` };
  assert.deepEqual(user[1], expected);
  assert.deepEqual(result.messages[3]!.content, [expected]);
  assert.deepEqual(result.messages[2]!.content, [{ type: "reasoning", text: REPLACEMENT }]);
  const projected = result.messages[2]!.toolCalls![0]!.input as typeof input;
  assert.equal(projected[HIGH], REPLACEMENT);
  assert.equal(projected.bytes, bytes);
  assert.equal(projected.opaque, opaque);
  assert.equal(opaque.note, HIGH);
  assert.equal(input[HIGH], LOW);
  assert.equal(shared.text, `${LOW}${VALID}${HIGH}`);
  assert.equal(result.tools![0]!.name, `read${REPLACEMENT}`);
  assert.equal(result.tools![0]!.execute, tool.execute);
  assert.equal(result.tools![0]!.outputSchema, tool.outputSchema);
  assert.equal(result.abortSignal, request.abortSignal);
  assert.deepEqual(warnings(), [{ event: EVENT, replacedStrings: 5 }]);
  assert.equal(toWellFormedModelRequest(result), result);
});

test("深层工具入参不会耗尽调用栈；保留稀疏数组和循环引用的序列化错误", () => {
  const sparse = [HIGH];
  sparse.length = 3;
  const leaf: Record<string, unknown> = { sparse };
  leaf.self = leaf;
  let input = leaf;
  for (let i = 0; i < 5_000; i++) input = { child: input };
  const { messages } = toWellFormedModelRequest({
    messages: [{ role: "assistant", content: "", toolCalls: [{ id: "call", name: "read", input }] }],
  });
  let current = messages[0]!.toolCalls![0]!.input as typeof leaf;
  while (current.child) current = current.child as typeof leaf;
  assert.equal(current.self, leaf);
  assert.throws(() => JSON.stringify(current), /circular/i);
  const array = current.sparse as string[];
  assert.equal(array.length, 3);
  assert.equal(array[0], REPLACEMENT);
  assert.equal(1 in array, false);
  assert.equal(sparse[0], HIGH);
});

function replayRequest(): ModelRequest {
  return {
    messages: [
      { role: "system", content: `system ${HIGH}` },
      {
        role: "user",
        content: [
          { type: "text", text: `${VALID} ${LOW}` },
          { type: "image", mediaType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" },
        ],
      },
      {
        role: "assistant",
        content: "reading",
        toolCalls: [{ id: "call_1", name: "read", input: { nested: [`file ${HIGH}`] } }],
      },
      {
        role: "tool",
        toolCallId: "call_1",
        toolName: "read",
        content: [{ type: "text", text: `result ${LOW}` }],
      },
      { role: "user", content: "summarize" },
    ],
    tools: [
      {
        name: "read",
        description: `read ${HIGH}`,
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: `path ${LOW}` } },
        },
      },
    ],
  };
}

function retryThenReject(attempt: number) {
  return Response.json(
    { error: { type: "invalid_request_error", message: "wire captured" } },
    { status: attempt === 1 ? 503 : 400 },
  );
}

async function captureRequests(
  t: TestContext,
  type: (typeof API_TYPES)[number],
  baseUrl = "https://wire.example.test/v1",
  respond = retryThenReject,
) {
  const { logger, warnings } = recordWarnings(t);
  const requests: Request[] = [];
  const streamErrors: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return respond(requests.length);
  });
  const model = await createTestModel(t, type, baseUrl, {
    logger,
    retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    runtime: {
      ...defaultRuntime,
      // 记录预期的流错误供断言，避免 SDK 默认回调把测试请求全文写到 stderr。
      streamText: (options) =>
        defaultRuntime.streamText({
          ...options,
          onError: ({ error }) => {
            streamErrors.push(error);
          },
        }),
    },
  });
  return { model, requests, streamErrors, warnings };
}

for (const api of API_TYPES) {
  for (const querySource of ["main_turn", "compact"]) {
    test(`${api}：${querySource} 重放旧历史和重试时，SDK 出站正文良构且只告警一次`, async (t) => {
      const { model, requests, streamErrors, warnings } = await captureRequests(t, api);
      const request = replayRequest();
      const compact = querySource === "compact";
      await assert.rejects(
        runWithModelInvocationContext(
          { metadata: { querySource, sessionId: "sess_demo" }, preserveProviderStreamBoundaries: compact },
          async () => {
            if (compact) await Array.fromAsync(model.streamText(request));
            else await model.generateText(request);
          },
        ),
        { code: ModelErrorCode.InvalidModelRequest },
      );
      assert.equal(requests.length, 2);
      if (compact) assert.deepEqual(streamErrors.map(getStatusCode), [503, 400]);
      for (const sent of requests) {
        assert.equal(sent.headers.get("x-session-id"), "demo");
        assert.equal(sent.headers.has("x-opencode-session"), false);
        const body = await sent.text();
        // 同时检查二次编码的工具 arguments，不能只看最外层 JSON 字符串是否合法。
        assert.doesNotMatch(body, /\\ud[89a-f][0-9a-f]{2}/iu);
        for (const text of ["system", VALID, "file", "result", "read", "path"]) {
          assert.ok(body.includes(`${text} ${REPLACEMENT}`), text);
        }
        assert.ok(body.includes("iVBORw0KGgo="));
      }
      assert.deepEqual(warnings(), [{ event: EVENT, querySource, replacedStrings: 6 }]);
      assert.deepEqual(request, replayRequest());
    });
  }
}

test("结构化生成的响应 schema 也在 SDK 序列化前修复", async (t) => {
  const { model, requests, warnings } = await captureRequests(t, "openai-chat-completions");
  const title = { type: "string", description: `title ${LOW}` };
  await assert.rejects(
    model.generateText({
      messages: [{ role: "user", content: VALID }],
      responseJsonSchema: { type: "object", properties: { title }, required: ["title"] },
    }),
    { code: ModelErrorCode.InvalidModelRequest },
  );
  assert.ok((await requests[0]!.text()).includes(`title ${REPLACEMENT}`));
  assert.equal(title.description, `title ${LOW}`);
  assert.deepEqual(warnings(), [{ event: EVENT, replacedStrings: 1 }]);
});

test("OpenCode Go 实际请求携带会话头，合法 Unicode 原样发出且不产生清洗告警", async (t) => {
  const { model, requests, warnings } = await captureRequests(
    t,
    "openai-chat-completions",
    "https://opencode.ai/inference/go",
    () =>
      Response.json({
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
  );
  const result = await runWithModelInvocationContext({ metadata: { sessionId: "sess_demo" } }, () =>
    model.generateText({ messages: [{ role: "user", content: VALID }] }),
  );
  assert.equal(result.text, "ok");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.headers.get("x-opencode-session"), "demo");
  assert.ok((await requests[0]!.text()).includes(VALID));
  assert.deepEqual(warnings(), []);
});

test("OpenCode Go 使用归一后的会话头，排除其他产品和相似域名", () => {
  function headers(baseURL?: string, sessionId?: string) {
    return createModelRequestAttributionHeaders({
      baseURL,
      sessionId,
      requestId: "request",
      traceId: "trace",
    } as ModelStatusContext);
  }
  const sessionId = "sess_subagent_agent_demo";
  for (const url of [
    "https://opencode.ai/zen/go/v1/",
    "https://opencode.ai/inference/go",
    " https://API.OPENCODE.AI/INFERENCE/GO/// ",
    "https://opencode.ai/inference/go/google/v1beta?model=test",
  ]) {
    const values = headers(url, sessionId);
    assert.equal(values["x-session-id"], "demo");
    assert.equal(values["x-opencode-session"], "demo", url);
    assert.equal(headers(url)["x-opencode-session"], undefined);
  }
  for (const url of [
    "https://opencode.ai/zen/v1",
    "https://opencode.ai/zen/go/v2",
    "https://opencode.ai/inference/google/v1beta",
    "https://opencode.ai/inference/gopher",
    "https://opencode.ai/inference/go/../other",
    "https://opencode.ai/?path=/inference/go",
    "https://opencode.ai.example.test/inference/go",
    "https://otheropencode.ai/inference/go",
    "https://opencode.ai@example.test/inference/go",
    "invalid",
    undefined,
  ]) {
    const values = headers(url, sessionId);
    assert.equal(values["x-session-id"], "demo");
    assert.equal(values["x-opencode-session"], undefined, url);
  }
});
