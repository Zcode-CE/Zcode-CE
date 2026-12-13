import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HostResponseTypes, hostResponseMessageSchema } from "@zcode/shared";
import { ZCodeAgentProcessManager, setDataBaseDir } from "@zcode/services/node";
import { shouldReportHostConsoleError, stringifyHostLogArg } from "../src/host/hostLog.js";
import { createHostLogRelay } from "../src/main/hostLogRelay.js";

const cli = new URL("../../../apps/zcode-cli/packages/cli/src/", import.meta.url);
const fatalBoundary = `
  import { installCliProcessErrorBoundary } from "${new URL("process-errors.ts", cli)}";
  import { createProtocolProcessLifecycle } from "${new URL("protocol-lifecycle.ts", cli)}";
  import { installProtocolStderrBoundary } from "${new URL("protocol-stderr.ts", cli)}";
  installProtocolStderrBoundary(process.stderr);
  const lifecycle = createProtocolProcessLifecycle();
  installCliProcessErrorBoundary({
    onFatal(reason) {
      lifecycle.requestShutdown(new Error("Uncaught process error", { cause: reason }));
      void lifecycle.complete(1);
    },
  });
`;

/** 真实子进程、stderr drain、Host 日志序列化和 Main 日志文件；进程内代接 Electron parentPort。 */
async function captureLogs(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "zcode-agent-diagnostics-"));
  const previous = process.env;
  const logDir = join(root, "logs");
  process.env = {
    ...previous,
    ZCODE_DATA_BASE_DIR: root,
    ZCODE_ENV: "test",
    ZCODE_RUNTIME_ENV: "production",
    ZCODE_E2E_RUNTIME_LOG_DIR: logDir,
    ZCODE_E2E_COVERAGE: "0",
  };
  t.after(async () => {
    process.env = previous;
    await rm(root, { recursive: true, force: true });
  });
  setDataBaseDir(root);
  t.after(() => setDataBaseDir(null));
  // logger 在首次模块求值时创建并清理日志目录，必须先设好隔离目录。
  const { logger } = await import("../src/main/logger.js");
  const relay = createHostLogRelay("local-test", logger);
  const errorLogged = Promise.withResolvers<void>();
  for (const method of ["log", "warn", "error"] as const) {
    t.mock.method(console, method, (...args: unknown[]) => {
      if (!String(args[0]).endsWith("[zcode-agent]")) return;
      const message = args.map(stringifyHostLogArg).join(" ");
      if (method === "error") {
        relay.onStderr(message);
        if (!shouldReportHostConsoleError(args)) return;
      } else {
        relay.onStdout(message);
      }
      const entry = hostResponseMessageSchema.parse({
        type: HostResponseTypes.Log,
        level: method === "log" ? "info" : method,
        source: "host",
        message,
      });
      assert.equal(entry.type, HostResponseTypes.Log);
      relay.onStructuredLog(entry);
      if (entry.level === "error") errorLogged.resolve();
    });
  }
  return {
    root,
    errorLogged: errorLogged.promise,
    async readLogs() {
      relay.flushRawLogs();
      const files = await readdir(logDir);
      const logs = await Promise.all(files.map((file) => readFile(join(logDir, file), "utf8")));
      return logs.join("\n");
    },
  };
}

async function runAgent(t: TestContext, source: string, close = false) {
  const { root, readLogs } = await captureLogs(t);
  const spawned = Promise.withResolvers<number>();
  const exited = Promise.withResolvers<{ pid: number }>();
  const manager = new ZCodeAgentProcessManager({
    commandResolver: () => ({
      command: process.execPath,
      args: [
        "--unhandled-rejections=strict",
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        source,
      ],
    }),
    processLifecycleReporter: {
      onSpawn: ({ pid }) => spawned.resolve(pid),
      onExit: exited.resolve,
    },
  });
  try {
    await manager.getClient({ workspacePath: root });
    const pid = await spawned.promise;
    if (close) await manager.disposeAllAndWait();
    assert.deepEqual(await exited.promise, { pid }, "进程登记只按 PID 注销，不携带诊断副本");
  } finally {
    await manager.disposeAllAndWait();
  }
  return readLogs();
}

for (const kind of ["uncaughtException", "unhandledRejection"]) {
  test(`${kind}：严格模式的 CLI 异常只在当天日志留下一个可定位的退出摘要`, async (t) => {
    const log = await runAgent(
      t,
      `${fatalBoundary}
      process.stderr.write('starting provider Authorization: Bearer private-fixture-key\\n');
      const error = new TypeError('private-fixture-message');
      error.stack += '\\n    at privateFunction (/private-fixture-path/cli.cjs:31:7)'.repeat(30);
      ${kind === "uncaughtException" ? "setImmediate(() => { throw error; });" : "Promise.reject(error);"}
    `,
    );
    assert.equal(log.match(/ZCode agent process exited/g)?.length, 1);
    assert.match(log, /\[error\].*ZCode agent process exited unexpectedly/);
    assert.match(log, /"code":1/);
    assert.match(log, new RegExp(`"kind":"${kind}"`));
    assert.match(log, /"errorId":"[\da-f-]{36}"/);
    assert.match(log, /TypeError/);
    assert.match(log, /cli\.cjs:31:7/);
    assert.match(log, /starting provider/);
    assert.doesNotMatch(
      log,
      /private-fixture|privateFunction|zcode-process-exception|\[zcode\] process error/,
    );
  });
}

test("旧版尾部不泄露损坏帧、栈或跨行私钥，保留退出前最后一行", async (t) => {
  const log = await runAgent(
    t,
    `
    process.stderr.write('[zcode-process-exception] {"stack":"private-frame"\\n');
    process.stderr.write('[zcode-process-exception] {"version":2,"message":"private-version"}\\n');
    process.stderr.write(' [zcode-process-exception] private-offset\\n');
    process.stderr.write('[zcode-process-exception] private-large' + 'x'.repeat(131072) + '\\n');
    process.stderr.write('-----BEGIN PRIVATE KEY-----\\nprivate-body\\n-----END PRIVATE KEY-----\\n');
    process.stderr.write('[zcode] process error kind=uncaughtException origin=uncaughtException\\n');
    process.stderr.write('    at privateMethod (/hidden/legacy.js:4:2)\\n');
    process.stderr.write('legacy-failure token=private-key');
    process.exitCode = 1;
  `,
  );
  assert.match(log, /legacy-failure/);
  assert.match(log, /uncaughtException/);
  assert.doesNotMatch(log, /private-|privateMethod|\/hidden\/|zcode-process-exception/);
});

test("Host 发起 EOF 回收只登记一次正常退出，不持久化尾部", async (t) => {
  const log = await runAgent(
    t,
    `process.stderr.write('ignored-tail'); process.stdin.resume();`,
    true,
  );
  assert.match(log, /\[info\].*ZCode agent process exited .*"terminationKind":"expected"/);
  assert.doesNotMatch(log, /\[error\]|ignored-tail/);
});

test("命令不存在时保留启动错误码，不记录参数、错误栈或伪退出", async (t) => {
  const { root, errorLogged, readLogs } = await captureLogs(t);
  const manager = new ZCodeAgentProcessManager({
    commandResolver: () => ({ command: join(root, "absent-agent"), args: ["private-arg"] }),
  });
  try {
    await manager.getClient({ workspacePath: root });
    await errorLogged;
  } finally {
    await manager.disposeAllAndWait();
  }
  const log = await readLogs();
  assert.match(log, /\[error\].*ZCode agent process error.*ENOENT/);
  assert.doesNotMatch(log, /private-arg|errorStack|ZCode agent process exited/);
});
