import { StringDecoder } from "node:string_decoder";
import { ChannelClient, SocketProtocol } from "@zcode/rpc";
import {
  ZCODE_VERSION,
  formatZodError,
  helloMessageSchema,
  type HelloMessage,
  type HelloAckMessage,
} from "@zcode/shared";
import type { StdioStream } from "./backend.js";
import { wrapStdioStream } from "./stdio-socket.js";

const MAX_HANDSHAKE_DIAGNOSTIC_CHARS = 2048;

export interface HandshakeResult {
  hello: HelloMessage;
  /** Hello 行之后同一块内的原始数据。接管方装好 RPC 监听后再恢复 stdout。 */
  remaining: Buffer | null;
}

/** 只交换 Hello/ACK，不代表服务已就绪。 */
export function performHandshake(
  stream: StdioStream,
  clientId: string,
  timeoutMs = 10_000,
): Promise<HandshakeResult> {
  return exchangeHello(stream, clientId, AbortSignal.timeout(timeoutMs));
}

function exchangeHello(
  stream: StdioStream,
  clientId: string,
  signal: AbortSignal,
): Promise<HandshakeResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const decoder = new StringDecoder();
    let pending = "";
    let stdoutText = "";
    let stderrText = "";
    function cleanup() {
      signal.removeEventListener("abort", onAbort);
      stream.stdout.off("data", onData);
      stream.stdout.off("end", onEnd);
      stream.stderr.off("data", onStderr);
      close.dispose();
    }
    function fail(message: string) {
      cleanup();
      // 远端初始化失败时，进程输出常是唯一可用的诊断。只保留有界的文本尾部。
      const details = [];
      if (stderrText.trim()) details.push(`stderr: ${JSON.stringify(stderrText.trim())}`);
      const output = (stdoutText + pending).slice(-MAX_HANDSHAKE_DIAGNOSTIC_CHARS).trim();
      if (output) details.push(`stdout: ${JSON.stringify(output)}`);
      reject(new Error(details.length ? `${message} (${details.join("; ")})` : message));
    }
    function onAbort() {
      if (signal.reason?.name === "TimeoutError") {
        fail("Handshake timeout: no zcode-hello received within timeout");
      } else if (
        signal.reason instanceof Error &&
        signal.reason.name !== "AbortError" &&
        (stderrText || stdoutText || pending)
      ) {
        fail(signal.reason.message);
      } else {
        cleanup();
        reject(signal.reason);
      }
    }
    function onEnd() {
      fail("Stream ended before handshake completed");
    }
    function onStderr(chunk: Buffer) {
      stderrText = (stderrText + chunk.toString()).slice(-MAX_HANDSHAKE_DIAGNOSTIC_CHARS);
    }
    function onData(chunk: Buffer) {
      // 只对完整的文本行解码。Hello 与首帧可能粘包，首帧不一定是合法 UTF-8。
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(10, start);
        if (newline < 0) {
          if (start < chunk.length) pending += decoder.write(chunk.subarray(start));
          return;
        }
        const line = (pending + decoder.write(chunk.subarray(start, newline + 1))).trim();
        pending = "";
        start = newline + 1;
        stdoutText = (stdoutText + line + "\n").slice(-MAX_HANDSHAKE_DIAGNOSTIC_CHARS);
        if (!line.startsWith("{")) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue; // SSH banner
        }
        if (!raw || typeof raw !== "object" || !("type" in raw) || raw.type !== "zcode-hello")
          continue;
        const result = helloMessageSchema.safeParse(raw);
        if (!result.success) {
          fail(`Invalid zcode-hello: ${formatZodError(result.error)}`);
          return;
        }
        // 旧服务端可能在收到 ACK 后立即回写。读端交接前不能让 Node 丢掉下一块。
        stream.stdout.pause();
        cleanup();
        const ack: HelloAckMessage = { type: "zcode-hello-ack", version: ZCODE_VERSION, clientId };
        stream.stdin.write(JSON.stringify(ack) + "\n");
        resolve({
          hello: result.data,
          remaining: start < chunk.length ? chunk.subarray(start) : null,
        });
        return;
      }
    }
    const close = stream.onClose((code) =>
      fail(`Stream closed before handshake completed (exit code ${code})`),
    );
    signal.addEventListener("abort", onAbort, { once: true });
    stream.stderr.on("data", onStderr);
    stream.stdout.on("end", onEnd);
    stream.stdout.on("data", onData);
  });
}

/** 旧服务端在 ACK 后才异步安装退出监听；不能在 Initialize 前交付一个可立即关闭的连接。 */
export async function openStdioRpc(
  stream: StdioStream,
  clientId: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
) {
  const deadline = new AbortController();
  const startup = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Handshake timeout", "TimeoutError")),
    timeoutMs,
  );
  try {
    const { hello, remaining } = await exchangeHello(stream, clientId, startup);
    startup.throwIfAborted();
    const rpc = await initializeRpc(stream, remaining, startup);
    return { hello, ...rpc };
  } finally {
    clearTimeout(timer);
  }
}

async function initializeRpc(stream: StdioStream, remaining: Buffer | null, startup: AbortSignal) {
  const socket = wrapStdioStream(stream);
  const protocol = new SocketProtocol(socket);
  const client = new ChannelClient(protocol);
  function dispose() {
    client.dispose();
    protocol.dispose();
    socket.dispose();
  }
  try {
    await new Promise<void>((resolve, reject) => {
      function cleanup() {
        ready.dispose();
        ended.dispose();
        startup.removeEventListener("abort", onAbort);
      }
      function onAbort() {
        cleanup();
        reject(
          startup.reason?.name === "TimeoutError"
            ? new Error("Handshake timeout: no RPC Initialize received")
            : startup.reason,
        );
      }
      const ready = client.onDidInitialize(() => {
        cleanup();
        resolve();
      });
      const ended = socket.onEnd(() => {
        cleanup();
        reject(new Error("Stream ended before RPC Initialize"));
      });
      startup.addEventListener("abort", onAbort, { once: true });
      if (remaining)
        (stream.stdout as NodeJS.ReadableStream & { unshift(chunk: Buffer): void }).unshift(
          remaining,
        );
      stream.stdout.resume();
    });
    startup.throwIfAborted();
    return { client, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
