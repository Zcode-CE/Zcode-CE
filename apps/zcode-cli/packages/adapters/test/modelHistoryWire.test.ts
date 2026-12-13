import assert from "node:assert/strict";
import test from "node:test";
import {
  ModelErrorCode,
  runWithModelInvocationContext,
  type ModelInputMessage,
  type ModelRequest,
} from "@zcode/contracts";
import { AiSdkModelAdapterError } from "../src/model/errors.js";
import { toModelStreamEvent } from "../src/model/runner.js";
import {
  API_TYPES,
  anthropicReply,
  anthropicStream,
  completionStream,
  wire,
} from "./modelTestFixture.js";

const image = {
  type: "image",
  mediaType: "image/png",
  dataUrl: "data:image/png;base64,iVBORw0KGgo=",
} as const;
const pdf = {
  type: "file",
  name: "page.pdf",
  mediaType: "Application/PDF; version=1.7",
  dataUrl: "data:application/pdf;version=1.7;base64,JVBERi0=",
} as const;
const video = {
  type: "video",
  mediaType: "video/mp4",
  dataUrl: "data:video/mp4;base64,AQID",
} as const;
const read = { name: "Read", inputSchema: { type: "object" } };
const webSearch = {
  name: "WebSearch",
  inputSchema: {},
  providerNative: {
    kind: "provider_native",
    logicalName: "WebSearch",
    providerToolName: "web_search",
    fallback: "disabled",
  },
} as const;
const text = (value: string) => ({ type: "text" as const, text: value });

function mixedHistory(): ModelRequest {
  return {
    messages: [
      { role: "user", content: [text("start"), image, pdf, text("end")] },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "plan",
            blockIndex: 0,
            providerOptions: { anthropic: { signature: "signed" }, openai: { itemId: "rs_old" } },
          },
          { ...text("before"), blockIndex: 1 },
          { ...text("between"), blockIndex: 3 },
        ],
        toolCalls: [
          { id: "call_a", name: "Read", input: { page: 1 }, blockIndex: 2 },
          { id: "call_b", name: "Read", input: { page: 2 }, blockIndex: 4 },
        ],
      },
      { role: "tool", toolCallId: "call_b", toolName: "Read", content: [text("second"), pdf] },
      { role: "tool", toolCallId: "call_a", toolName: "Read", content: [image, text("first")] },
      { role: "user", content: "summarize" },
    ],
    tools: [read],
  };
}

for (const type of API_TYPES) {
  test(`${type}：压缩重放混合附件，同名工具逆序完成不串号、重复或打断工具结果`, async (t) => {
    const { model, requests } = await wire(t, type, [completionStream(type)], {
      supportsPdf: true,
    });
    const request = mixedHistory();
    const events = await runWithModelInvocationContext(
      { metadata: { querySource: "compact" }, preserveProviderStreamBoundaries: true },
      () => Array.fromAsync(model.streamText(request)),
    );
    assert.deepEqual(
      events.filter((e) => e.type === "text_delta").map((e) => e.text),
      ["ok"],
    );
    assert.deepEqual(request, mixedHistory());
    assert.equal(requests.length, 1);
    const { input, messages } = requests[0]!;
    if (type === "anthropic-messages") {
      const raster = {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
      };
      const file = {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" },
      };
      assert.deepEqual(messages, [
        {
          role: "user",
          content: [text("start"), raster, { ...file, title: "page.pdf" }, text("end")],
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", signature: "signed" },
            text("before"),
            { type: "tool_use", id: "call_a", name: "Read", input: { page: 1 } },
            text("between"),
            { type: "tool_use", id: "call_b", name: "Read", input: { page: 2 } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_b", content: [text("second"), file] },
            { type: "tool_result", tool_use_id: "call_a", content: [raster, text("first")] },
            text("summarize"),
          ],
        },
      ]);
    } else if (type === "openai-responses") {
      const raster = { type: "input_image", image_url: image.dataUrl };
      const file = {
        type: "input_file",
        filename: pdf.name,
        file_data: "data:application/pdf;base64,JVBERi0=",
      };
      const prompt = (text: string) => ({ type: "input_text", text });
      const answer = (text: string) => ({
        role: "assistant",
        content: [{ type: "output_text", text }],
      });
      assert.deepEqual(input, [
        { role: "user", content: [prompt("start"), raster, file, prompt("end")] },
        answer("before"),
        { type: "function_call", call_id: "call_a", name: "Read", arguments: '{"page":1}' },
        answer("between"),
        { type: "function_call", call_id: "call_b", name: "Read", arguments: '{"page":2}' },
        { type: "function_call_output", call_id: "call_b", output: [prompt("second"), file] },
        { type: "function_call_output", call_id: "call_a", output: [raster, prompt("first")] },
        { role: "user", content: [prompt("summarize")] },
      ]);
    } else {
      const raster = { type: "image_url", image_url: { url: image.dataUrl } };
      const file = {
        type: "file",
        file: { filename: pdf.name, file_data: "data:application/pdf;base64,JVBERi0=" },
      };
      assert.deepEqual(messages, [
        { role: "user", content: [text("start"), raster, file, text("end")] },
        {
          role: "assistant",
          content: "beforebetween",
          reasoning_content: "plan",
          tool_calls: [
            { type: "function", id: "call_a", function: { name: "Read", arguments: '{"page":1}' } },
            { type: "function", id: "call_b", function: { name: "Read", arguments: '{"page":2}' } },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_b",
          content: `second\n\n[Attached ${pdf.mediaType}: page.pdf]`,
        },
        { role: "tool", tool_call_id: "call_a", content: "[Attached image/png]\n\nfirst" },
        {
          role: "user",
          content: [
            text("Tool result media from Read (call_b):"),
            file,
            text("Tool result media from Read (call_a):"),
            raster,
          ],
        },
        { role: "user", content: "summarize" },
      ]);
    }
  });
}

test("仅文本 PDF 与历史文件引用不要求 PDF 能力，真实二进制和两种视频表示在请求前拒绝", async (t) => {
  const { model, requests } = await wire(t, "anthropic-messages", [anthropicReply(text("ok"))]);
  const document = { ...pdf, mediaType: "application/pdf", text: "extracted" };
  const ref = { type: "file", mediaType: "application/pdf", name: "old.pdf" } as const;
  await model.generateText({ messages: [{ role: "user", content: [document, ref, image] }] });
  assert.partialDeepStrictEqual(requests[0], {
    messages: [
      {
        role: "user",
        content: [
          text("extracted"),
          text("[Attached application/pdf: old.pdf]"),
          { type: "image" },
        ],
      },
    ],
  });
  assert.ok(!JSON.stringify(requests).includes("JVBERi0="));
  for (const block of [pdf, video, { ...video, type: "file" } as const]) {
    await assert.rejects(model.generateText({ messages: [{ role: "user", content: [block] }] }), {
      code: ModelErrorCode.InvalidModelRequest,
      context: { retryable: false, reason: "invalid_request", source: "runtime" },
    });
  }
  assert.equal(requests.length, 1);
});

test("Anthropic：工具返回视频文件仍能投递，延后到工具引用结果之后", async (t) => {
  const { model, requests } = await wire(t, "anthropic-messages", [anthropicReply(text("ok"))], {
    supportsVideo: true,
  });
  const messages: ModelInputMessage[] = [
    { role: "user", content: "start" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "v", name: "Read", input: {} },
        { id: "s", name: "ToolSearch", input: {} },
      ],
    },
    {
      role: "tool",
      toolCallId: "v",
      toolName: "Read",
      content: [text("movie"), { ...video, type: "file" }],
    },
    {
      role: "tool",
      toolCallId: "s",
      toolName: "ToolSearch",
      content: [{ type: "tool_reference", toolName: "Read" }],
    },
  ];
  const original = structuredClone(messages);
  await model.generateText({
    messages,
    toolSearchEnabled: true,
    tools: [
      { ...read, deferLoading: true },
      { ...read, name: "ToolSearch" },
    ],
  });
  assert.deepEqual(requests[0]?.messages?.at(-1), {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "v", content: "movie\n\n[Attached video/mp4]" },
      {
        type: "tool_result",
        tool_use_id: "s",
        content: [{ type: "tool_reference", tool_name: "Read" }],
      },
      text("Tool result media from Read (v):"),
      { type: "video", source: { type: "base64", media_type: "video/mp4", data: "AQID" } },
    ],
  });
  assert.deepEqual(messages, original);
});

test("Anthropic：JSON 思考、文字、工具按块重放，区分空签名和已签名，保留 null 工具结果", async (t) => {
  const tool = { type: "tool_use", id: "call_1", name: "Read", input: {} };
  const signed = { type: "thinking", thinking: "checked", signature: "signed" };
  const { model, requests } = await wire(t, "anthropic-messages", [
    anthropicReply(
      { type: "thinking", thinking: "plan" },
      text("before"),
      tool,
      signed,
      text("after"),
    ),
    anthropicReply(text("ok")),
  ]);
  const prompt = { role: "user", content: "start" } as const;
  const result = await model.generateText({
    messages: [prompt],
    tools: [{ ...read, execute: () => null }],
  });
  assert.deepEqual(result.textBlocks, [
    { ...text("before"), blockIndex: 1 },
    { ...text("after"), blockIndex: 4 },
  ]);
  assert.equal(result.toolResults?.[0]?.id, tool.id);
  assert.equal(result.toolResults?.[0]?.output, null);
  const history: ModelInputMessage[] = [
    prompt,
    {
      role: "assistant",
      content: [...result.reasoning!, ...result.textBlocks!],
      toolCalls: result.toolCalls,
    },
    { role: "tool", toolName: "Read", toolCallId: tool.id, content: "null" },
  ];
  const original = structuredClone(history);
  await model.generateText({ messages: history, tools: [read] });
  assert.deepEqual(requests[1]?.messages?.[1], {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "plan", signature: "" },
      text("before"),
      tool,
      signed,
      text("after"),
    ],
  });
  assert.deepEqual(history, original);
});

test("Anthropic：预填消息按序号而非数组位置判断末尾的思考块", async (t) => {
  const { model, requests } = await wire(t, "anthropic-messages", [anthropicReply(text("ok"))]);
  const thought = {
    type: "reasoning",
    text: "plan",
    providerOptions: { anthropic: { signature: "signed" } },
  } as const;
  const messages: ModelInputMessage[] = [
    { role: "user", content: "start" },
    {
      role: "assistant",
      content: [
        { ...thought, blockIndex: 2, text: "unfinished" },
        { ...text("prefix"), blockIndex: 1 },
        { ...thought, blockIndex: 0 },
      ],
    },
  ];
  const original = structuredClone(messages);
  await model.generateText({ messages });
  assert.deepEqual(requests[0]?.messages?.at(-1), {
    role: "assistant",
    content: [{ type: "thinking", thinking: "plan", signature: "signed" }, text("prefix")],
  });
  assert.deepEqual(messages, original);
});

test("Anthropic：流起点自带正文不丢失，保留签名和工具边界，不把服务端调用变成本地调用", async (t) => {
  const call = {
    type: "server_tool_use",
    id: "srv_1",
    name: "web_search",
    input: { query: "test" },
  };
  const result = { type: "web_search_tool_result", tool_use_id: call.id, content: [] };
  const { model } = await wire(t, "anthropic-messages", [
    anthropicStream(
      [{ type: "thinking", thinking: "plan", signature: "sig" }],
      [text("be"), { type: "text_delta", text: "fore" }],
      [call],
      [result],
      [
        { type: "thinking", thinking: "", signature: "old" },
        { type: "thinking_delta", thinking: "verify" },
        { type: "signature_delta", signature: "final" },
      ],
      [text("after")],
    ),
    anthropicReply(text("before"), call, result, text("after")),
  ]);
  const request: ModelRequest = {
    messages: [{ role: "user", content: "start" }],
    tools: [webSearch],
  };
  const events = await Array.fromAsync(model.streamText(request));
  const observed = events.flatMap((event): unknown[] => {
    switch (event.type) {
      case "reasoning_delta":
        return [[event.id, event.text, event.providerMetadata]];
      case "text_delta":
        return [[event.id, event.text]];
      case "tool_call":
        return [event.toolCall];
      case "tool_result":
        return [event.toolResult];
      default:
        return [];
    }
  });
  const expectedCall = {
    id: call.id,
    name: "WebSearch",
    input: call.input,
    providerExecuted: true,
  };
  const expectedResult = { ...expectedCall, output: [], providerMetadata: undefined };
  assert.deepEqual(observed, [
    ["0", "plan", undefined],
    ["0", "", { anthropic: { signature: "sig" } }],
    ["1", "be"],
    ["1", "fore"],
    expectedCall,
    expectedResult,
    ["4", "verify", undefined],
    ["4", "", { anthropic: { signature: "final" } }],
    ["5", "after"],
  ]);
  const generated = await model.generateText(request);
  assert.deepEqual(generated.toolCalls, [{ ...expectedCall, blockIndex: 1 }]);
  assert.deepEqual(generated.toolResults, [{ ...expectedResult, blockIndex: 2 }]);
  assert.deepEqual(generated.textBlocks, [
    { ...text("before"), blockIndex: 0 },
    { ...text("after"), blockIndex: 3 },
  ]);
});

test("Anthropic：同名服务端工具逆序完成，JSON 和 SSE 都保留失败内容，不混入 SDK 本地校验错误", async (t) => {
  const first = {
    type: "server_tool_use",
    id: "srv_a",
    name: "web_search",
    input: { query: "first" },
  };
  const second = { ...first, id: "srv_b", input: { query: "second" } };
  const local = { type: "tool_use", id: "local", name: "Unknown", input: { code: "local input" } };
  const failure = {
    type: "web_search_tool_result",
    tool_use_id: second.id,
    content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
  };
  const success = { type: "web_search_tool_result", tool_use_id: first.id, content: [] };
  const blocks = [first, second, local, failure, text("between"), success, text("after")];
  const { model } = await wire(t, "anthropic-messages", [
    anthropicReply(...blocks),
    anthropicStream(...blocks.map((block): [object] => [block])),
  ]);
  const request: ModelRequest = {
    messages: [{ role: "user", content: "start" }],
    tools: [webSearch],
  };
  const failed = {
    id: second.id,
    name: "WebSearch",
    input: second.input,
    providerExecuted: true,
    isError: true,
    output: { type: "web_search_tool_result_error", errorCode: "max_uses_exceeded" },
  };
  const succeeded = {
    id: first.id,
    name: "WebSearch",
    input: first.input,
    providerExecuted: true,
    output: [],
  };

  const generated = await model.generateText(request);
  assert.deepEqual(
    generated.toolCalls?.map(({ id, blockIndex }) => [id, blockIndex]),
    [
      [first.id, 0],
      [second.id, 1],
      [local.id, 2],
    ],
  );
  assert.deepEqual(
    generated.toolResults?.map(({ providerMetadata, ...result }) => result),
    [
      { ...failed, blockIndex: 3 },
      { ...succeeded, blockIndex: 5 },
    ],
  );
  assert.deepEqual(generated.textBlocks, [
    { ...text("between"), blockIndex: 4 },
    { ...text("after"), blockIndex: 6 },
  ]);

  const events = await Array.fromAsync(model.streamText(request));
  assert.deepEqual(
    events.flatMap((event): unknown[] => {
      if (event.type === "text_delta") return [event.text];
      if (event.type !== "tool_result") return [];
      const { providerMetadata, ...result } = event.toolResult;
      return [result];
    }),
    [failed, "between", succeeded, "after"],
  );
});

test("Anthropic：工具错误不覆盖响应顶层或深层的请求级错误", async (t) => {
  const call = { type: "server_tool_use", id: "srv", name: "web_search", input: { query: "test" } };
  const reply = anthropicReply(call, {
    type: "web_search_tool_result",
    tool_use_id: call.id,
    content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
  });
  const { model } = await wire(t, "anthropic-messages", [
    { ...reply, error_code: "request_failed" },
    { ...reply, extension: { details: { reason: { error_code: "nested_failure" } } } },
  ]);
  for (const code of ["request_failed", "nested_failure"]) {
    await assert.rejects(
      model.generateText({ messages: [{ role: "user", content: "start" }], tools: [webSearch] }),
      (error) => error instanceof AiSdkModelAdapterError && error.context?.providerCode === code,
    );
  }
});

test("SDK 服务端结果保留显式 null 和元数据；预览和本地错误不构成服务端终态", () => {
  const call = {
    toolCallId: "srv",
    toolName: "Search",
    input: { query: "q" },
    providerExecuted: true,
  };
  const providerMetadata = { anthropic: { source: "search" } };
  const result = { ...call, type: "tool-result", output: null, providerMetadata } as const;
  assert.equal(toModelStreamEvent({ ...result, preliminary: true }), undefined);
  assert.equal(
    toModelStreamEvent({ ...call, type: "tool-error", providerExecuted: false, error: "invalid" }),
    undefined,
  );
  assert.deepEqual(toModelStreamEvent(result), {
    type: "tool_result",
    toolResult: {
      id: "srv",
      name: "Search",
      input: call.input,
      output: null,
      providerExecuted: true,
      providerMetadata,
    },
  });
});
