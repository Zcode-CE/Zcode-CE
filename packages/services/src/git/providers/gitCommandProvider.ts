// Modified by ZCode: 只读命令使用共享 filter 策略，探测与执行复用同一进程边界。
import { spawn, type ChildProcess } from "node:child_process";
import {
  buildGitFilterOverrides,
  GIT_FILTER_DISCOVERY_ARGS,
  parseGitFilterDrivers,
} from "@zcode/shared/gitReadPolicy";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_OUTPUT_BYTES } from "../config.js";
import {
  createGitEnvironmentProvider,
  type GitEnvironmentProvider,
} from "./gitEnvironmentProvider.js";

export interface GitCommandExecutionOptions {
  cwd: string;
  args: string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface GitCommandExecutionResult {
  binaryPath: string;
  cwd: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  timedOut: boolean;
  timeoutMs?: number;
  timeoutElapsedMs?: number;
  timeoutCloseDelayMs?: number;
  forceKillAttempted?: boolean;
  orphaned?: boolean;
  outputTruncated: boolean;
}

export interface GitCommandProvider {
  resolveGitBinary(): Promise<string | null>;
  run(options: GitCommandExecutionOptions): Promise<GitCommandExecutionResult>;
}

// Git 即使只是读取索引也可能运行仓库指定的 fsmonitor；产品查询不是用户的终端命令。
const GIT_CONFIG_ARGS = ["-c", "core.fsmonitor="] as const;
const PATCH_COMMANDS = ["diff", "diff-files", "diff-index", "diff-tree", "show", "log"];

const DEFAULT_TIMEOUT_KILL_GRACE_MS = 2_000;
const DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS = 2_000;
const WINDOWS_TASKKILL_TIMEOUT_MS = 2_000;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function forceKillChildProcess(child: ChildProcess, platform: NodeJS.Platform): void {
  if (platform === "win32" && typeof child.pid === "number") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      killer.kill();
    }, WINDOWS_TASKKILL_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
    };
    killer.once("error", cleanup);
    killer.once("close", cleanup);
    return;
  }

  child.kill("SIGKILL");
}

export function createGitCommandProvider(options?: {
  environmentProvider?: GitEnvironmentProvider;
  platform?: NodeJS.Platform;
  timeoutKillGraceMs?: number;
  timeoutForceKillGraceMs?: number;
}): GitCommandProvider {
  const environmentProvider = options?.environmentProvider ?? createGitEnvironmentProvider();
  const platform = options?.platform ?? process.platform;
  const timeoutKillGraceMs = options?.timeoutKillGraceMs ?? DEFAULT_TIMEOUT_KILL_GRACE_MS;
  const timeoutForceKillGraceMs =
    options?.timeoutForceKillGraceMs ?? DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS;

  const filterProbes = new Map<string, Promise<GitCommandExecutionResult>>();

  function spawnGit(
    binaryPath: string,
    command: GitCommandExecutionOptions,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    maxOutputBytes: number,
  ): Promise<GitCommandExecutionResult> {
    const startedAt = Date.now();
    const { promise, resolve } = Promise.withResolvers<GitCommandExecutionResult>();
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let timeoutElapsedMs: number | undefined;
    let forceKillAttempted = false;
    let orphaned = false;
    let outputTruncated = false;
    let settled = false;

    const child = spawn(binaryPath, args, {
      cwd: command.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    function buildResult(
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): GitCommandExecutionResult {
      const durationMs = Date.now() - startedAt;
      return {
        binaryPath,
        cwd: command.cwd,
        args: command.args,
        stdout,
        stderr,
        exitCode,
        signal,
        durationMs,
        timedOut,
        timeoutMs,
        timeoutElapsedMs,
        timeoutCloseDelayMs:
          timedOut && timeoutElapsedMs !== undefined
            ? Math.max(durationMs - timeoutElapsedMs, 0)
            : undefined,
        forceKillAttempted,
        orphaned,
        outputTruncated,
      };
    }

    function settle(result: GitCommandExecutionResult): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", appendStdoutChunk);
      child.stderr?.off("data", appendStderrChunk);
      child.removeAllListeners("error");
      child.removeAllListeners("close");
      if (result.orphaned) {
        // Windows 上 Git helper/filter 可能拖住 stdout/stderr 句柄，
        // 如果超时后仍未 close，先断开本进程对管道和子进程句柄的引用，避免 checkpoint 继续卡住主链路。
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
      resolve(result);
    }

    async function handleTimeout(): Promise<void> {
      if (settled) return;
      timedOut = true;
      timeoutElapsedMs = Date.now() - startedAt;
      child.kill();

      await wait(timeoutKillGraceMs);
      if (settled) return;

      forceKillAttempted = true;
      forceKillChildProcess(child, platform);

      await wait(timeoutForceKillGraceMs);
      if (settled) return;

      orphaned = true;
      settle(buildResult(null, null));
    }

    const timer = setTimeout(() => {
      void handleTimeout();
    }, timeoutMs);

    const appendChunk = (text: string, target: "stdout" | "stderr") => {
      if (outputTruncated) return;

      const byteLength = Buffer.byteLength(text);
      const currentBytes = target === "stdout" ? stdoutBytes : stderrBytes;
      if (currentBytes + byteLength > maxOutputBytes) {
        outputTruncated = true;
        child.kill();
        return;
      }

      if (target === "stdout") {
        stdout += text;
        stdoutBytes += byteLength;
      } else {
        stderr += text;
        stderrBytes += byteLength;
      }
    };

    // 按流解码，不能把跨 chunk 的 UTF-8 驱动名拆成替代字符，导致配置键与实际驱动不符。
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const appendStdoutChunk = (chunk: string) => appendChunk(chunk, "stdout");
    const appendStderrChunk = (chunk: string) => appendChunk(chunk, "stderr");

    child.once("error", (error) => {
      // cwd 被并发删除或瞬时缺失 git 时，按既有的命令失败结果处理，避免未捕获拒绝。
      stderr = error.message;
      settle(buildResult(-2, null));
    });
    child.stdout?.on("data", appendStdoutChunk);
    child.stderr?.on("data", appendStderrChunk);
    child.once("close", (exitCode, signal) => {
      settle(buildResult(exitCode, signal));
    });
    return promise;
  }

  function probeFilters(
    binaryPath: string,
    command: GitCommandExecutionOptions,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ): Promise<GitCommandExecutionResult> {
    // status 与两条 numstat 同时读取时共享一次进行中的探测。自定义环境可能改变配置来源，不参与共享。
    const { cwd } = command;
    if (!command.env) {
      const existing = filterProbes.get(cwd);
      if (existing) return existing;
    }
    const probe = spawnGit(
      binaryPath,
      command,
      [...GIT_CONFIG_ARGS, ...GIT_FILTER_DISCOVERY_ARGS],
      env,
      Math.min(timeoutMs, DEFAULT_GIT_COMMAND_TIMEOUT_MS),
      DEFAULT_GIT_OUTPUT_BYTES,
    );
    if (command.env) return probe;

    filterProbes.set(cwd, probe);
    const clear = () => filterProbes.delete(cwd);
    void probe.then(clear, clear);
    return probe;
  }

  return {
    async resolveGitBinary(): Promise<string | null> {
      return await environmentProvider.resolveGitBinary();
    },

    async run(command: GitCommandExecutionOptions): Promise<GitCommandExecutionResult> {
      const binaryPath = await environmentProvider.resolveGitBinary();
      if (!binaryPath) {
        throw new Error("Git binary is not available");
      }

      const timeoutMs = command.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;
      const maxOutputBytes = command.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_BYTES;
      const env = environmentProvider.createCommandEnv();
      if (command.env) {
        for (const [key, value] of Object.entries(command.env)) {
          // Windows 同名配置只能保留一个键，否则 Node 可能选中没有防护的那组。
          env[/^GIT_CONFIG_/i.test(key) ? key.toUpperCase() : key] = value;
        }
      }

      const args: string[] = [...GIT_CONFIG_ARGS];
      const subcommand = command.args[0]!;
      const patch = PATCH_COMMANDS.includes(subcommand);
      if (subcommand === "show" || subcommand === "log") {
        args.push("-c", "log.showSignature=false");
      }
      if (subcommand === "status" || patch) {
        const probe = await probeFilters(binaryPath, command, env, timeoutMs);
        const drivers =
          probe.timedOut || probe.outputTruncated
            ? null
            : parseGitFilterDrivers(probe.exitCode, probe.stdout);
        if (!drivers) {
          return {
            ...probe,
            args: command.args,
            stdout: "",
            exitCode: probe.exitCode === -2 ? -2 : -1,
            stderr: probe.stderr || "Failed to inspect Git filter configuration.",
          };
        }

        if (drivers.length > 0) {
          const overrides = buildGitFilterOverrides(
            drivers,
            environmentProvider.supportsConfigCount === true,
            env.GIT_CONFIG_COUNT,
          );
          if (!overrides) {
            return {
              ...probe,
              args: command.args,
              stdout: "",
              exitCode: -1,
              stderr: "Git 2.31 or newer is required to disable filter names containing '='.",
            };
          }
          args.push(...overrides.args);
          Object.assign(env, overrides.env);
        }
      }

      // --no-ext-diff 不包含 textconv；--binary 与 --no-index 也可以运行文本转换器。
      if (patch) {
        args.push(subcommand, "--no-ext-diff", "--no-textconv");
        for (let i = 1; i < command.args.length; i++) args.push(command.args[i]!);
      } else {
        args.push(...command.args);
      }
      return spawnGit(binaryPath, command, args, env, timeoutMs, maxOutputBytes);
    },
  };
}
