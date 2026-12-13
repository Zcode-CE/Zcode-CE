import { Emitter, VSBuffer, type ISocket } from "@zcode/rpc";
import type { StdioStream } from "./backend.js";

/**
 * Wrap a StdioStream (from IRemoteBackend.exec()) as an ISocket
 * for use with SocketProtocol → ChannelClient → RemoteServiceAccess.
 *
 * Follows the same pattern as wrapWebSocket in packages/server/src/http.ts
 * and wrapBrowserWebSocket in packages/client/src/websocket.ts.
 */
export function wrapStdioStream(stream: StdioStream): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  const data = (chunk: Buffer) => onData.fire(VSBuffer.wrap(chunk));
  const end = () => onEnd.fire();
  stream.stdout.on("data", data);
  stream.stdout.on("end", end);
  const close = stream.onClose(() => {
    onClose.fire();
    end();
  });
  let disposed = false;

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      stream.stdin.write(buffer.buffer);
    },
    end() {
      stream.stdin.end();
    },
    drain() {
      const stdin = stream.stdin as NodeJS.WritableStream & {
        writableNeedDrain?: boolean;
        once(event: "drain", listener: () => void): unknown;
      };
      return new Promise<void>((resolve) => {
        if (stdin.writableNeedDrain) {
          stdin.once("drain", resolve);
        } else {
          resolve();
        }
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stream.stdout.off("data", data);
      stream.stdout.off("end", end);
      close.dispose();
      onData.dispose();
      onEnd.dispose();
      onClose.dispose();
      stream.stdin.end();
    },
  };
}
