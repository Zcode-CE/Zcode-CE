import {
  SSEClientTransport,
  SseError,
  type FetchLike,
  type SSEClientTransportOptions,
} from "@modelcontextprotocol/client";

export function createMcpSseTransport(
  url: URL,
  options: Pick<SSEClientTransportOptions, "authProvider" | "requestInit"> & { fetch: FetchLike },
): SSEClientTransport {
  let closed = false;
  const transport = new SSEClientTransport(url, {
    ...options,
    fetch(resource, init) {
      // 401 触发的共享刷新可能晚于 close 完成。SDK 会另建 EventSource，它不继承旧流的
      // AbortSignal；禁止这次迟到重试真正发出请求，不能靠取消共享的令牌轮换来关流。
      if (closed) throw new Error("MCP SSE transport is closed");
      return options.fetch(resource, init);
    },
  });
  transport.onclose = () => {
    closed = true;
  };
  transport.onerror = (error) => {
    // 旧版 SSE 断流只报 SseError，且 EventSource 在错误回调返回后才登记自动重试。
    // 下一微任务关闭本代传输，清掉重试并走 SDK 的 onclose 和在途请求回收路径。
    if (SseError.isInstance(error)) queueMicrotask(() => void transport.close());
  };
  return transport;
}
