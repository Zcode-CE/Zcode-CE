// Modified by ZCode: 从 zai-org/ZCode 82a618d4 的 runner.ts 提取请求文本投影，限 adapter 内部使用。
import type { Logger, ModelToolContract } from "@zcode/contracts";
import { stringMetadata } from "./runner-record.js";
import type { AiSdkModelTextRequest } from "./runner-runtime.js";

const SANITIZED_EVENT = "model.request.lone_surrogate_sanitized";

/**
 * 外部文本可能截断 UTF-16 代理对。JSON.stringify 会转义孤立的半对，严格网关仍会拒绝整包，
 * 导致同一份历史之后的每一轮和压缩都失败。只修复出站字符串值，不改键或写回会话与工具。
 */
export function toWellFormedModelRequest(
  request: AiSdkModelTextRequest,
  logger?: Logger,
): AiSdkModelTextRequest {
  let replacedStrings = 0;
  function normalize(value: string): string {
    if (value.isWellFormed()) return value;
    replacedStrings += 1;
    return value.toWellFormed();
  }

  const messages = projectStrings(request.messages, normalize);
  const tools = projectTools(request.tools, normalize);
  const responseJsonSchema = projectStrings(request.responseJsonSchema, normalize);
  if (replacedStrings === 0) return request;

  const querySource = stringMetadata(request.metadata?.querySource);
  logger?.warn("Model request contained unpaired UTF-16 surrogates; replaced with U+FFFD", {
    event: SANITIZED_EVENT,
    ...(querySource === undefined ? {} : { querySource }),
    replacedStrings,
  });
  return {
    ...request,
    messages,
    ...(tools === undefined ? {} : { tools }),
    ...(responseJsonSchema === undefined ? {} : { responseJsonSchema }),
  };
}

type Normalize = (value: string) => string;

/** 仅检查 tool-transform 发给模型的定义，不遍历执行函数、outputSchema 或原生工具配置。 */
function projectTools(
  tools: ModelToolContract[] | undefined,
  normalize: Normalize,
): ModelToolContract[] | undefined {
  if (!tools) return tools;
  let copy: ModelToolContract[] | undefined;
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index]!;
    const name = normalize(tool.name);
    const description = tool.description === undefined ? undefined : normalize(tool.description);
    const inputSchema = projectStrings(tool.inputSchema, normalize);
    if (name === tool.name && description === tool.description && inputSchema === tool.inputSchema) {
      continue;
    }
    copy ??= tools.slice();
    copy[index] = { ...tool, name, inputSchema, ...(description === undefined ? {} : { description }) };
  }
  return copy ?? tools;
}

type Container = Record<string | number, unknown>;

interface Frame {
  source: Container;
  keyInParent?: string | number;
  keys?: string[];
  size: number;
  next: number;
  copy?: Container;
}

function isContainer(value: unknown): value is Container {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return true;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function frameFor(source: Container, keyInParent?: string | number): Frame {
  if (Array.isArray(source)) return { source, keyInParent, size: source.length, next: 0 };
  const keys = Object.keys(source);
  return { source, keyInParent, keys, size: keys.length, next: 0 };
}

function replace(frame: Frame, key: string | number, value: unknown): void {
  // 数组按下标访问，用 slice 保留长度和空位；没有变化的分支始终复用原引用。
  frame.copy ??= Array.isArray(frame.source)
    ? (frame.source.slice() as unknown as Container)
    : { ...frame.source };
  frame.copy[key] = value;
}

/** 深层工具入参不能依赖 JS 调用栈。只跳过当前路径上的环，不漏掉其他位置复用的对象。 */
function projectStrings<T>(root: T, normalize: Normalize): T {
  if (!isContainer(root)) return root;
  const stack = [frameFor(root)];
  const onPath = new Set<Container>([root]);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next < frame.size) {
      const key = frame.keys ? frame.keys[frame.next]! : frame.next;
      frame.next += 1;
      const value = frame.source[key];
      if (typeof value === "string") {
        const next = normalize(value);
        if (next !== value) replace(frame, key, next);
      } else if (isContainer(value) && !onPath.has(value)) {
        stack.push(frameFor(value, key));
        onPath.add(value);
      }
      continue;
    }
    stack.pop();
    onPath.delete(frame.source);
    if (!frame.copy) continue;
    const parent = stack.at(-1);
    if (!parent) return frame.copy as T;
    replace(parent, frame.keyInParent!, frame.copy);
  }
  return root;
}
