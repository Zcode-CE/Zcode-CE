// Modified by ZCode: 统一 SSH、WSL、Docker 的中断及缺失退出码语义。
import { constants } from "node:os";
import { Emitter, type Event } from "@zcode/rpc";

// 远程下载、解包或更新被信号中断时没有 exit code，不能当作成功继续写版本标记。
export function resolveRemoteExitCode(
  code: number | null | undefined,
  signal: string | null | undefined,
): number {
  if (typeof code === "number") return code;
  const signalNumber = signal
    ? constants.signals[signal as keyof typeof constants.signals]
    : undefined;
  // 与 shell 的信号状态以及 OpenSSH 未收到 exit-status 时的返回码一致。
  return typeof signalNumber === "number" ? 128 + signalNumber : 255;
}

interface CloseEventController {
  event: Event<number>;
  fire(code: number): void;
}

export function createCloseEventController(): CloseEventController {
  const emitter = new Emitter<number>();
  let closed = false;
  let closeCode = 0;

  const event: Event<number> = (listener) => {
    // 远端命令可能在调用方订阅 onClose 之前就瞬间退出。
    // 如果事件只做“在线分发”不做补发，waitForClose 会永远等不到，表现为连接卡住。
    // 这里对晚订阅者补发最后一次 close code，避免竞态丢事件。
    if (closed) {
      queueMicrotask(() => {
        listener(closeCode);
      });
      return { dispose() {} };
    }

    return emitter.event(listener);
  };

  const fire = (code: number) => {
    if (closed) {
      return;
    }
    closed = true;
    closeCode = code;
    emitter.fire(code);
    emitter.dispose();
  };

  return { event, fire };
}
