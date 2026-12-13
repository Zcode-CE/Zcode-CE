import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createInMemorySessionEventStore,
  createModelId,
  createModelProviderId,
  createSessionId,
  type Model,
  type ModelRequest,
  type ModelStreamEvent,
} from "@zcode/contracts";
import { AgentRuntime } from "@zcode/core";

for (const mode of ["on", "off"] as const) {
  test(`服务端工具：同名逆序结果与本地工具混合，实时与 SQLite 恢复一致（stream=${mode}）`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "provider-tools-"));
    const sessionId = createSessionId("provider-tools");
    const store = createSqliteSessionStore({
      dbPath: join(root, "session.sqlite"),
      backupRootDir: join(root, "backup"),
    });
    t.after(async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    });
    const requests: ModelRequest[] = [];
    const calls = ["a", "b", "missing"].map((id, i) => ({
      name: "WebSearch",
      id,
      input: { query: id },
      providerExecuted: true,
      blockIndex: i + 1,
    }));
    const local = {
      name: "Read",
      id: "local",
      input: { file_path: join(root, "absent") },
      blockIndex: 7,
    };
    const results = [
      { ...calls[1]!, output: { code: "denied" }, isError: true, blockIndex: 4 },
      { ...calls[0]!, output: null, blockIndex: 5 },
      { ...calls[0]!, output: "duplicate", blockIndex: 8 },
      { ...calls[0]!, id: "orphan", output: "unmatched", blockIndex: 9 },
    ];
    const usage = { inputTokens: 100, outputTokens: 20 };
    // 第二次响应只有一个同名原生工具，没有本地调用，也不应触发下一次请求。
    const nativeOnly = { ...local, id: "native-read", providerExecuted: true, blockIndex: 0 };
    const nativeOnlyResult = { ...nativeOnly, output: "null", blockIndex: 1 };
    const model: Model = {
      providerId: createModelProviderId("test"),
      modelId: createModelId("native"),
      properties: {
        requiresMfjsToolSchema: false,
        contextWindow: 128000,
        inputFormat: {
          supportsText: true,
          supportsImage: false,
          supportsVideo: false,
          supportsAudio: false,
          supportsPdf: false,
        },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: true,
        supportsMidConversationSystem: false,
      },
      options: {},
      optionSpecs: {
        reasoningLevel: { values: ["off"], map: "{}" },
        maxOutputTokens: { max: 4096, map: "{}" },
      },
      bind: () => model,
      async generateText(request) {
        requests.push(request);
        if (requests.length === 2)
          return {
            text: "",
            textBlocks: [],
            toolCalls: [nativeOnly],
            toolResults: [nativeOnlyResult],
            finishReason: "tool-calls",
            usage,
          };
        if (requests.length > 2) return { text: "ok", finishReason: "stop", usage };
        return {
          text: "beforeafter",
          textBlocks: [
            { type: "text", text: "before", blockIndex: 0 },
            { type: "text", text: "after", blockIndex: 6 },
          ],
          toolCalls: [...calls, local],
          toolResults: results,
          finishReason: "tool-calls",
          usage,
        };
      },
      async *streamText(request): AsyncGenerator<ModelStreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "text_delta", text: "before" };
          for (const toolCall of calls) {
            if (toolCall.id === "a") {
              yield {
                type: "tool_input_start",
                id: toolCall.id,
                toolName: toolCall.name,
                providerExecuted: true,
              };
              yield { type: "tool_call", toolCall: { ...toolCall, providerExecuted: undefined } };
            } else yield { type: "tool_call", toolCall };
          }
          for (const toolResult of results) yield { type: "tool_result", toolResult };
          yield { type: "text_delta", text: "after" };
          yield { type: "tool_call", toolCall: local };
        } else if (requests.length === 2) {
          yield { type: "tool_call", toolCall: nativeOnly };
          yield { type: "tool_result", toolResult: nativeOnlyResult };
        } else yield { type: "text_delta", text: "ok" };
        yield { type: "finish", finishReason: requests.length <= 2 ? "tool-calls" : "stop", usage };
      },
    };
    const open = () =>
      new AgentRuntime(
        sessionId,
        {
          workingDirectory: root,
          modelStreaming: mode,
          titleGeneration: { enabled: false },
          modelSelection: { providerId: model.providerId, modelId: model.modelId },
          toolAllowlist: ["Read"],
        },
        {
          eventStore: createInMemorySessionEventStore(),
          sessionStore: store,
          modelFactory: () => model,
        },
      );
    const runtime = open();
    await runtime.executeTurn("First");
    assert.equal(requests.length, 2, "only the local call requests a continuation");
    const messages = await store.messages({ sessionID: sessionId });
    const parts = messages.flatMap((m) => m.parts).filter((p) => p.type === "tool");
    assert.deepEqual(
      parts.map((p) => [p.callID, p.providerExecuted, p.state.status]),
      [
        ["a", true, "completed"],
        ["b", true, "error"],
        ["missing", true, "error"],
        ["local", undefined, "error"],
        ["native-read", true, "completed"],
      ],
    );
    const history = (request: ModelRequest) => {
      assert.deepEqual(
        request.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId),
        ["local"],
      );
      const assistant = request.messages.find((m) => m.role === "assistant" && m.toolCalls?.length);
      assert.ok(assistant);
      assert.deepEqual(
        assistant.toolCalls?.map((c) => c.id),
        ["a", "b", "local"],
      );
      assert.deepEqual(
        assistant.toolCalls
          ?.filter((c) => c.providerExecuted)
          .map((c) => [c.id, c.blockIndex, c.providerResult]),
        [
          ["a", 1, { output: null, blockIndex: 5 }],
          ["b", 2, { output: { code: "denied" }, isError: true, blockIndex: 4 }],
        ],
      );
      assert.deepEqual(assistant.content, [
        { type: "text", text: "before", blockIndex: 0 },
        { type: "text", text: "after", blockIndex: 6 },
      ]);
      return assistant;
    };
    const live = history(requests[1]!);
    const cold = open();
    await cold.resumeFromStore();
    await cold.executeTurn("Resume");
    assert.deepEqual(history(requests.at(-1)!), live);
    const restored = requests
      .at(-1)!
      .messages.flatMap((m) => m.toolCalls ?? [])
      .find((c) => c.id === "native-read");
    assert.deepEqual(restored?.providerResult, { output: "null", blockIndex: 1 });
  });
}
