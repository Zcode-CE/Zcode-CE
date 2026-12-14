// Modified by ZCode: 从 modelRequestText.test.ts 提取 CE 测试注册表，供本机 HTTP 用例共用。
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ModelInputFormat } from "@zcode/contracts";
import {
  ApiKeyAccessConfig,
  createRegistryModelConfig,
  createRegistryProviderConfig,
  ModelConfig,
  ProviderApiConfig,
  ProviderConfig,
  ZhipuAccountAccessConfig,
} from "@zcode/provider";
import { AiSdkModelAdapter, type AiSdkModelAdapterOptions } from "../src/model/runner.js";

export const API_TYPES = [
  "anthropic-messages",
  "openai-responses",
  "openai-chat-completions",
] as const;
type ApiType = (typeof API_TYPES)[number];

export async function createTestModel(
  t: TestContext,
  type: ApiType,
  baseUrl: string,
  {
    media,
    nativeSearch = false,
    account,
    ...options
  }: Pick<AiSdkModelAdapterOptions, "logger" | "runtime" | "retry"> & {
    media?: Partial<ModelInputFormat>;
    nativeSearch?: boolean;
    account?: "bigmodel" | "zai";
  } = {},
) {
  // Anthropic 的请求元数据会读取设备标识，始终隔离到用例自己的目录。
  const dir = await mkdtemp(join(tmpdir(), "zcode-model-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = createRegistryProviderConfig(
    new ProviderConfig({
      group: account ? `${account}-family` : "standard-personal",
      access: account
        ? new ZhipuAccountAccessConfig({
            mode: "individual-coding-plan",
            accountType: account,
            entitled: true,
          })
        : new ApiKeyAccessConfig({ apiKey: "test-only-key" }),
      api: new ProviderApiConfig({ type, baseUrl }),
    }),
  );
  const config = createRegistryModelConfig(
    ModelConfig.fromData({
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: {
          supportsText: true,
          supportsImage: true,
          supportsPdf: false,
          supportsVideo: false,
          supportsAudio: false,
          ...media,
        },
        outputFormat: { supportsText: true },
        supportsToolCall: true,
        supportsJsonSchemaOutput: true,
        supportsNativeWebSearch: nativeSearch,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        maxOutputTokens: { max: 1024, map: "{}" },
        reasoningLevel: { values: ["none"], map: "{}" },
      },
    }),
  );
  assert.ok(provider.ok && config.ok);
  return new AiSdkModelAdapter({
    env: { ZCODE_RUNTIME_ENV: "test", ZCODE_DATA_BASE_DIR: dir },
    retry: { maxAttempts: 1 },
    ...options,
  }).createModel({
    modelId: "fixture",
    providerId: account ? `account:${account}-individual-coding-plan` : "fixture",
    modelConfig: config.config,
    providerConfig: provider.config,
    options: { maxOutputTokens: 512, reasoningLevel: "none" },
  });
}

// 真实 SDK 通过回环 HTTP 收发；每次请求只消费一个预定响应，数组按 SSE 发送。
export async function wire(
  t: TestContext,
  type: ApiType,
  replies: object[],
  media?: Partial<ModelInputFormat>,
) {
  const requests: { messages?: unknown[]; input?: unknown[] }[] = [];
  const server = createServer(async (req, res) => {
    const reply = replies[requests.length];
    requests.push((await json(req)) as (typeof requests)[number]);
    if (!reply) return res.writeHead(400).end();
    if (Array.isArray(reply)) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const frame of reply) res.write(`data: ${JSON.stringify(frame)}\r\n\r\n`);
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const model = await createTestModel(t, type, `http://127.0.0.1:${address.port}/v1`, {
    media,
    nativeSearch: type === "anthropic-messages",
  });
  return { model, requests };
}

const usage = { input_tokens: 8, output_tokens: 5 };

export function anthropicReply(...content: object[]) {
  return { type: "message", role: "assistant", content, stop_reason: "end_turn", usage };
}

export function anthropicStream(...blocks: [object, ...object[]][]) {
  return [
    { type: "message_start", message: { id: "msg_1", model: "fixture", usage } },
    ...blocks.flatMap(([content_block, ...deltas], index) => [
      { type: "content_block_start", index, content_block },
      ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
    { type: "message_stop" },
  ];
}

export function completionStream(type: ApiType) {
  if (type === "anthropic-messages") {
    return anthropicStream([
      { type: "text", text: "" },
      { type: "text_delta", text: "ok" },
    ]);
  }
  if (type === "openai-chat-completions") {
    return [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }];
  }
  const item = { type: "message", id: "msg_1", role: "assistant" };
  return [
    { type: "response.created", response: { id: "resp_1", created_at: 1, model: "fixture" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: item.id, delta: "ok" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { usage } },
  ];
}
