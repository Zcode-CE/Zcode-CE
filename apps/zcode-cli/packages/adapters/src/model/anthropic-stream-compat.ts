type ProviderFetch = typeof globalThis.fetch;

const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;

export function createAnthropicCompatFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    const response = await baseFetch(input, applyAnthropicRequestBodyCompatibility(init));
    return rewriteAnthropicJsonThinkingResponse(filterAnthropicStream(response));
  };
}

function applyAnthropicRequestBodyCompatibility(
  init: RequestInit | undefined,
): RequestInit | undefined {
  if (typeof init?.body !== "string") return init;

  const body = safeParseRecord(init.body);
  if (!body) return init;
  const restoredSystemBody = restoreMidConversationSystemStringContent(body);
  if (restoredSystemBody === body) return init;

  return {
    ...init,
    body: JSON.stringify(restoredSystemBody),
  };
}

function restoreMidConversationSystemStringContent(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body;

  let changed = false;
  const messages = body.messages.map((value) => {
    const message = safeRecord(value);
    if (message?.role !== "system") return value;
    const text = singlePlainTextBlock(message.content);
    if (text === undefined) return value;

    changed = true;
    return { ...message, content: text };
  });

  // 在最终 messages[] 中保留 string content；
  // AI SDK 会将同一纯文本扩成单元素 block array。这里只恢复该 wire shape，顶层
  // system[]、带 cache_control 的 block 和其他 message role 均保持原样。
  return changed ? { ...body, messages } : body;
}

function singlePlainTextBlock(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const block = safeRecord(value[0]);
  if (block?.type !== "text" || typeof block.text !== "string") return undefined;
  if (Object.keys(block).some((key) => key !== "type" && key !== "text")) return undefined;
  return block.text;
}

function shouldFilterAnthropicStream(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true;
}

function filterAnthropicStream(response: Response): Response {
  if (!shouldFilterAnthropicStream(response)) {
    return response;
  }

  const body = response.body;
  if (!body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body.pipeThrough(createAnthropicStreamCompatTransform()), {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

async function rewriteAnthropicJsonThinkingResponse(response: Response): Promise<Response> {
  if (!shouldRewriteAnthropicJson(response)) {
    return response;
  }

  const text = await response.clone().text();
  const parsed = safeParseRecord(text);
  if (!parsed) {
    return response;
  }

  const sanitized = sanitizeJsonThinkingBlocks(parsed);
  if (!sanitized.changed) {
    return response;
  }

  return cloneTextResponse(response, JSON.stringify(sanitized.value));
}

function shouldRewriteAnthropicJson(response: Response): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return contentType.includes("application/json") || contentType.includes("+json");
}

function cloneTextResponse(response: Response, body: string): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function sanitizeJsonThinkingBlocks(value: Record<string, unknown>): {
  changed: boolean;
  value: Record<string, unknown>;
} {
  if (!Array.isArray(value.content)) {
    return { changed: false, value };
  }

  let content: unknown[] | undefined;
  for (const [index, item] of value.content.entries()) {
    const block = safeRecord(item);
    if (block?.type !== "thinking" || typeof block.signature === "string") {
      content?.push(item);
      continue;
    }

    // SDK 要求 JSON thinking 必须带字符串签名；直接删掉整块会使工具前后的顺序
    // 与 SSE 不一致。与请求投影一样用空串表示无签名，空壳不进入历史。
    content ??= value.content.slice(0, index);
    if (typeof block.thinking === "string" && block.thinking.length > 0) {
      content.push({ ...block, signature: "" });
    }
  }
  return content ? { changed: true, value: { ...value, content } } : { changed: false, value };
}

interface AnthropicStreamCompatState {
  pendingThinkingSignatures: Map<number, string>;
  suppressedIndexes: Set<number>;
}

function createAnthropicStreamCompatTransform(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state: AnthropicStreamCompatState = {
    pendingThinkingSignatures: new Map(),
    suppressedIndexes: new Set(),
  };
  let pending = "";

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      pending = emitCompleteFrames(pending, controller, encoder, state);
    },
    flush(controller) {
      pending += decoder.decode();
      pending = emitCompleteFrames(pending, controller, encoder, state);
      if (pending.length > 0) {
        emitFrame(pending, "", controller, encoder, state);
      }
    },
  });
}

function emitCompleteFrames(
  input: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  state: AnthropicStreamCompatState,
): string {
  let pending = input;
  for (;;) {
    const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
    if (!match) {
      return pending;
    }

    const separator = match[0] ?? "";
    const frame = pending.slice(0, match.index);
    pending = pending.slice(match.index + separator.length);
    emitFrame(frame, separator, controller, encoder, state);
  }
}

function emitFrame(
  frame: string,
  separator: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  state: AnthropicStreamCompatState,
): void {
  const decision = decideFrame(frame, state);
  if (decision === false) {
    return;
  }

  if (decision === true) {
    controller.enqueue(encoder.encode(`${frame}${separator}`));
    return;
  }

  const delta = createDeltaFrame(decision, separator);
  // SDK 只从 delta 读取正文和签名。正文要紧跟块起点，签名则必须在块结束前补齐。
  const original = `${frame}${separator || "\n\n"}`;
  const frames = decision.delta.type === "signature_delta" ? delta + original : original + delta;
  controller.enqueue(encoder.encode(frames));
}

interface ExtraDelta {
  index: number;
  delta:
    | { type: "text_delta"; text: string }
    | { type: "thinking_delta"; thinking: string }
    | { type: "signature_delta"; signature: string };
}

function decideFrame(
  frame: string,
  state: AnthropicStreamCompatState,
): boolean | ExtraDelta {
  const data = readSseData(frame);
  if (data === undefined || data === "[DONE]") {
    return true;
  }

  const parsed = safeParseRecord(data);
  if (!parsed) {
    return true;
  }

  const type = typeof parsed.type === "string" ? parsed.type : undefined;
  if (type === "message_start") {
    state.pendingThinkingSignatures.clear();
    state.suppressedIndexes.clear();
    return true;
  }

  const index = typeof parsed.index === "number" ? parsed.index : undefined;
  if (index === undefined) {
    return true;
  }

  if (type === "content_block_start") {
    const block = safeRecord(parsed.content_block);
    if (
      block?.type === "thinking" &&
      typeof block.signature === "string" &&
      block.signature.length > 0
    ) {
      state.pendingThinkingSignatures.set(index, block.signature);
    }
    if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      return { index, delta: { type: "thinking_delta", thinking: block.thinking } };
    }
    if (block?.type === "text" && typeof block.text === "string" && block.text) {
      return { index, delta: { type: "text_delta", text: block.text } };
    }

    // Some Anthropic-compatible APIs expose provider-internal image tool results as
    // assistant-side bare tool_result blocks. AI SDK rejects that non-standard shape.
    if (block?.type === "tool_result") {
      state.suppressedIndexes.add(index);
      return false;
    }
  }

  if (type === "content_block_delta" && safeRecord(parsed.delta)?.type === "signature_delta") {
    state.pendingThinkingSignatures.delete(index);
  }

  let missingSignatureDelta: ExtraDelta | undefined;
  if (type === "content_block_stop") {
    const signature = state.pendingThinkingSignatures.get(index);
    state.pendingThinkingSignatures.delete(index);
    if (signature) {
      // 部分 Anthropic-compatible 服务把最终签名直接放在 thinking start，
      // 但 AI SDK 只从 signature_delta 读取签名；仅在缺少原生 delta 时补成标准事件。
      missingSignatureDelta = { index, delta: { type: "signature_delta", signature } };
    }
  }

  if (state.suppressedIndexes.has(index)) {
    if (type === "content_block_stop") {
      state.suppressedIndexes.delete(index);
    }
    return false;
  }

  return missingSignatureDelta ?? true;
}

function createDeltaFrame(value: ExtraDelta, separator: string): string {
  const frameSeparator = separator || "\n\n";
  const lineEnding =
    frameSeparator === "\r\n\r\n" ? "\r\n" : frameSeparator === "\r\r" ? "\r" : "\n";
  const data = JSON.stringify({
    type: "content_block_delta",
    index: value.index,
    delta: value.delta,
  });
  return `event: content_block_delta${lineEnding}data: ${data}${frameSeparator}`;
}

function readSseData(frame: string): string | undefined {
  const dataLines: string[] = [];
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (!rawLine.startsWith("data:")) {
      continue;
    }

    let value = rawLine.slice("data:".length);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    dataLines.push(value);
  }

  return dataLines.length === 0 ? undefined : dataLines.join("\n");
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return safeRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function safeRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
