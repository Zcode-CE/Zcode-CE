import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { createPrivateKeyRedactionState, sanitizeSensitiveLogChunk } from "@zcode/shared";
import {
  parseZCodeProcessDiagnostic,
  ZCODE_PROCESS_DIAGNOSTIC_PREFIX,
  type ZCodeProcessDiagnostic,
} from "@zcode/shared/process-diagnostic";

export const EXIT_STDERR_DRAIN_MS = 250;
const AGENT_STDERR_TAIL_MAX_LINES = 20;
const AGENT_STDERR_LINE_MAX_CHARS = 1_000;

interface ProcessDiagnosticSummary {
  errorId: string;
  kind: ZCodeProcessDiagnostic["kind"];
  name?: string;
  location?: string;
}

function summarizeProcessDiagnostic(frame: ZCodeProcessDiagnostic): ProcessDiagnosticSummary {
  const { errorId, kind, name, stack } = frame;
  // 异常正文、函数名、目录都可能夹带用户数据；只提取标准错误名与首个 JS/TS 源码位置。
  const location = stack?.match(
    /^[ \t]*at (?:[^\r\n]*?[/\\( ])?([\w.-]{1,128}\.[cm]?[jt]sx?:\d+:\d+)\)?$/m,
  )?.[1];
  return {
    errorId,
    kind,
    ...(/^(?:Eval|Range|Reference|Syntax|Type|URI|Aggregate)?Error$/.test(name) ? { name } : {}),
    ...(location
      ? { location: sanitizeSensitiveLogChunk(location, createPrivateKeyRedactionState()) }
      : {}),
  };
}

/** 每个子进程独有；只在 stderr 排空后读取，避免重启时把旧进程归给新实例。 */
export function createAgentStderrTail(debugLog: (line: string) => void) {
  const tail: string[] = [];
  const privacy = createPrivateKeyRedactionState();
  let lineCount = 0;
  let diagnostic: ProcessDiagnosticSummary | undefined;
  return {
    append(line: string) {
      // 致命帧后是旧 Host 需要的同一错误的可读副本，包含未脱敏的多行正文和栈。
      // 合法帧只取一次摘要；损坏帧也不能退化为普通文本，否则 JSON 会原样落盘。
      if (diagnostic) return;
      if (line.includes(ZCODE_PROCESS_DIAGNOSTIC_PREFIX)) {
        const parsed = parseZCodeProcessDiagnostic(line);
        if (parsed) diagnostic = summarizeProcessDiagnostic(parsed);
        return;
      }
      lineCount++;
      if (/^\s*at\s+/.test(line)) return;
      const redacted = sanitizeSensitiveLogChunk(line, privacy).replace(
        /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
        "$1 <redacted>",
      );
      const bounded =
        redacted.length > AGENT_STDERR_LINE_MAX_CHARS
          ? `${redacted.slice(0, AGENT_STDERR_LINE_MAX_CHARS)}…[truncated]`
          : redacted;
      tail.push(bounded);
      if (tail.length > AGENT_STDERR_TAIL_MAX_LINES) tail.shift();
      debugLog(bounded);
    },
    snapshot() {
      return { lineCount, tail, diagnostic };
    },
  };
}

/** stderr 的寿命独立于协议；child exit 时管道中仍可能有最后一行诊断。 */
export class AgentStderrCollector {
  private readonly reader;
  private readonly drained: Promise<void>;
  private resolveDrained!: () => void;
  private done = false;
  private deadlineAt = Infinity;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(input: Readable, onLine?: (line: string) => void) {
    this.drained = new Promise((resolve) => {
      this.resolveDrained = resolve;
    });
    this.reader = createInterface({ input });
    this.reader.on("line", (line) => onLine?.(line));
    this.reader.once("close", this.finish);
    this.reader.on("error", this.finish);
    // 只有诊断出口不可用，不能因此撤销仍然健康的 stdin/stdout 协议。
    input.on("error", this.finish);
    input.once("close", this.finish);
    if (input.destroyed || input.readableEnded) this.finish();
  }

  waitForDrain(timeoutMs = EXIT_STDERR_DRAIN_MS): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    if (!this.done && deadline < this.deadlineAt) {
      this.deadlineAt = deadline;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(this.finish, Math.max(0, timeoutMs));
    }
    return this.drained;
  }

  private readonly finish = (): void => {
    if (this.done) return;
    this.done = true;
    if (this.timer) clearTimeout(this.timer);
    this.reader.close();
    this.resolveDrained();
  };
}
