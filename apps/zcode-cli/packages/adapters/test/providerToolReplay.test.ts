import assert from "node:assert/strict";
import test from "node:test";
import {
  createModelProviderId,
  type ModelInputMessage,
  type ModelToolCall,
} from "@zcode/contracts";
import { toAiSdkMessages } from "../src/model/transform.js";
import { anthropicReply, completionStream, wire } from "./modelTestFixture.js";

const text = (value: string) => ({ type: "text" as const, text: value });
const user = (content: string) => ({ role: "user" as const, content });
const otherProvider = createModelProviderId("other");
const search = (id: string): ModelToolCall => ({
  id,
  name: "WebSearch",
  input: { query: id },
  providerExecuted: true,
});

test("Anthropic：同名的本地和服务端搜索分开，逆序的成功、失败结果按各自块序重放", async (t) => {
  const { model, requests } = await wire(t, "anthropic-messages", [anthropicReply(text("ok"))]);
  const hit = {
    type: "web_search_result",
    url: "https://example.org/",
    title: "Example",
    pageAge: null,
    encryptedContent: "opaque",
  };
  const error = { type: "web_search_tool_result_error", errorCode: "max_uses_exceeded" };
  const local = { id: "local", name: "WebSearch", input: { query: "client" } };
  const messages: ModelInputMessage[] = [
    user("start"),
    {
      role: "assistant",
      providerId: model.providerId,
      content: [
        { ...text("after"), blockIndex: 6 },
        { ...text("before"), blockIndex: 0 },
        { ...text("between"), blockIndex: 4 },
      ],
      toolCalls: [
        { ...search("srv_a"), blockIndex: 1, providerResult: { output: [hit], blockIndex: 5 } },
        {
          ...search("srv_b"),
          blockIndex: 2,
          providerResult: { output: error, isError: true, blockIndex: 3 },
        },
        search("unfinished"),
        { ...local, blockIndex: 7 },
      ],
    },
    { role: "tool", toolCallId: local.id, toolName: local.name, content: "client result" },
    user("continue"),
  ];
  const original = structuredClone(messages);
  await model.generateText({
    messages,
    tools: [{ name: local.name, inputSchema: { type: "object" } }],
  });
  assert.deepEqual(messages, original);
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: [text("start")] },
    {
      role: "assistant",
      content: [
        text("before"),
        { type: "server_tool_use", id: "srv_a", name: "web_search", input: { query: "srv_a" } },
        { type: "server_tool_use", id: "srv_b", name: "web_search", input: { query: "srv_b" } },
        {
          type: "web_search_tool_result",
          tool_use_id: "srv_b",
          content: { type: error.type, error_code: error.errorCode },
        },
        text("between"),
        {
          type: "web_search_tool_result",
          tool_use_id: "srv_a",
          content: [
            {
              type: hit.type,
              url: hit.url,
              title: hit.title,
              page_age: null,
              encrypted_content: "opaque",
            },
          ],
        },
        text("after"),
        { type: "tool_use", ...local },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: local.id, content: "client result" },
        text("continue"),
      ],
    },
  ]);
});

test("Anthropic：无序号时正文在前，原生空数组可重放，异源或不可表示的记录不留空轮次", async (t) => {
  const type = "anthropic-messages";
  const { model, requests } = await wire(t, type, [completionStream(type)]);
  const native = { ...search("srv_old"), name: "web_search", providerResult: { output: [] } };
  await Array.fromAsync(
    model.streamText({
      messages: [
        user("start"),
        { role: "assistant", providerId: otherProvider, content: "foreign", toolCalls: [native] },
        user("next"),
        { role: "assistant", providerId: model.providerId, content: "prefix", toolCalls: [native] },
        user("continue"),
        {
          role: "assistant",
          providerId: model.providerId,
          content: [],
          toolCalls: [
            search("incomplete"),
            { ...search("mismatch"), providerResult: { output: null } },
            { ...search("unknown"), name: "not_a_native_tool", providerResult: { output: [] } },
          ],
        },
        user("finish"),
      ],
    }),
  );
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: [text("start")] },
    { role: "assistant", content: [text("foreign")] },
    { role: "user", content: [text("next")] },
    {
      role: "assistant",
      content: [
        text("prefix"),
        { type: "server_tool_use", id: native.id, name: native.name, input: native.input },
        { type: "web_search_tool_result", tool_use_id: native.id, content: [] },
      ],
    },
    { role: "user", content: [text("continue"), text("finish")] },
  ]);
});

test("Anthropic：仅原生块也能重放；无法编码的搜索错误不能留下孤立调用", async (t) => {
  const { model, requests } = await wire(t, "anthropic-messages", [anthropicReply(text("ok"))]);
  const output = {
    type: "code_execution_result",
    stdout: "3",
    stderr: "",
    return_code: 0,
    content: [],
  };
  await model.generateText({
    messages: [
      user("start"),
      {
        role: "assistant",
        providerId: model.providerId,
        content: "",
        toolCalls: [
          {
            id: "srv_code",
            name: "code_execution",
            providerExecuted: true,
            input: { type: "programmatic-tool-call", code: "print(1+2)" },
            providerResult: { output },
          },
          {
            id: "srv_lookup",
            name: "tool_search_tool_regex",
            providerExecuted: true,
            input: { pattern: "Read" },
            providerResult: {
              isError: true,
              output: { type: "tool_search_tool_result_error", errorCode: "invalid_pattern" },
            },
          },
        ],
      },
      user("continue"),
    ],
  });
  assert.deepEqual(requests[0]?.messages?.[1], {
    role: "assistant",
    content: [
      {
        type: "server_tool_use",
        id: "srv_code",
        name: "code_execution",
        input: { code: "print(1+2)" },
      },
      { type: "code_execution_tool_result", tool_use_id: "srv_code", content: output },
    ],
  });
});

for (const type of ["openai-responses", "openai-chat-completions"] as const) {
  test(`${type}：仅 Responses 引用同供应商确切结果，不把旧调用、跨供应商结果或残留回复当成本地工具`, async (t) => {
    const { model, requests } = await wire(t, type, [completionStream(type)]);
    const web = {
      ...search("ws_1"),
      name: "web_search",
      input: {},
      providerResult: { output: null },
    };
    const local = { id: "reused", name: "Read", input: {} };
    const messages: ModelInputMessage[] = [
      user("start"),
      {
        role: "assistant",
        providerId: otherProvider,
        content: "foreign",
        toolCalls: [{ ...web, id: local.id }],
      },
      { role: "tool", toolCallId: local.id, toolName: web.name, content: "stale" },
      user("next"),
      {
        role: "assistant",
        providerId: model.providerId,
        content: [
          { ...text("before"), blockIndex: 0 },
          { ...text("after"), blockIndex: 3 },
        ],
        toolCalls: [
          { ...web, blockIndex: 1, providerResult: { ...web.providerResult, blockIndex: 2 } },
          { ...web, id: "ws_missing", providerResult: undefined },
          {
            ...web,
            id: "ws_2",
            blockIndex: 4,
            providerResult: { output: { action: { type: "search", query: "q" } }, blockIndex: 5 },
          },
          { ...local, blockIndex: 6 },
        ],
      },
      { role: "tool", toolCallId: local.id, toolName: local.name, content: "local" },
      user("continue"),
    ];
    await Array.fromAsync(model.streamText({ messages }));
    if (type === "openai-responses") {
      const prompt = (value: string) => ({
        role: "user",
        content: [{ type: "input_text", text: value }],
      });
      const answer = (value: string) => ({
        role: "assistant",
        content: [{ type: "output_text", text: value }],
      });
      assert.deepEqual(requests[0]?.input, [
        prompt("start"),
        answer("foreign"),
        prompt("next"),
        answer("before"),
        { type: "item_reference", id: web.id },
        answer("after"),
        { type: "item_reference", id: "ws_2" },
        { type: "function_call", call_id: local.id, name: local.name, arguments: "{}" },
        { type: "function_call_output", call_id: local.id, output: "local" },
        prompt("continue"),
      ]);
    } else {
      assert.deepEqual(requests[0]?.messages, [
        user("start"),
        { role: "assistant", content: "foreign" },
        user("next"),
        {
          role: "assistant",
          content: "beforeafter",
          tool_calls: [
            { type: "function", id: local.id, function: { name: local.name, arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: local.id, content: "local" },
        user("continue"),
      ]);
    }
  });
}

test("Responses：未保存、来源不明或已有会话的请求不引用不确定的服务端项目", () => {
  const providerId = createModelProviderId("target");
  const toolCalls = [
    { ...search("ws_1"), name: "web_search", input: {}, providerResult: { output: {} } },
  ];
  const options = { providerKind: "openai" as const, apiFormat: "openai-responses", providerId };
  const assistant = { role: "assistant" as const, content: [], toolCalls };
  assert.deepEqual(toAiSdkMessages([assistant], options), []);
  for (const openai of [{ store: false }, { conversation: "conv_1" }]) {
    assert.deepEqual(
      toAiSdkMessages([{ ...assistant, providerId }], {
        ...options,
        providerOptions: { openai },
      }),
      [],
    );
  }
});
