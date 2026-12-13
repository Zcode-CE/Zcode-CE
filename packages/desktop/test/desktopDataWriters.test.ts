import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { UtilityProcess } from "electron";
import { stubUtilityProcess } from "./support/electronStub.mjs";
import { runHostShutdownPhases } from "../src/host/hostShutdownPhases.js";
import { createDesktopDataMaintenance } from "../src/main/desktopDataMaintenance.js";

// 只替换 Electron 加载器和 IPC 传输。每个窗口及调度器独占真实进程和 SQLite 连接。
register(new URL("./support/stubResolver.mjs", import.meta.url));
function writer(home: string, database: string, role: string) {
  const child = fork(
    new URL("./fixtures/data-maintenance-writer.ts", import.meta.url),
    [database, role],
    {
      execArgv: ["--import", "tsx"],
      env: {
        HOME: home,
        USERPROFILE: home,
        ZCODE_DESKTOP_HOME_DIR: home,
        PATH: process.env.PATH,
        TMPDIR: tmpdir(),
        TEMP: tmpdir(),
      },
      timeout: 20_000,
    },
  );
  const utility = Object.assign(child, {
    postMessage: child.send.bind(child),
  }) as unknown as UtilityProcess;
  const exit = once(child, "exit");
  const next = () => Promise.race([once(child, "message"), exit]);
  return { child, utility, exit, next };
}

test("停写超时须阻断维护，仍释放窗口服务", async () => {
  let disposed = false;
  const drain = Promise.withResolvers<void>();
  const result = await runHostShutdownPhases(
    [
      {
        name: "service-dispose",
        async run() {
          disposed = true;
        },
      },
    ],
    { phaseTimeoutMs: 1, stopWritesForShutdown: () => drain.promise, log() {} },
  );
  drain.resolve();
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.timedOutPhases, ["settings-drain"]);
  assert.ok(disposed);
});

for (const action of ["move", "clear", "failed"] as const) {
  test(`已关窗 Host、在用窗口和调度器并行停写：${action}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "zcode-writers-"));
    const home = join(root, "profile");
    const baseDir = join(root, "new");
    const source = join(home, ".zcode", "v2");
    const db = join(source, "tasks-index.sqlite");
    const cli = join(home, ".zcode", "cli");
    const env = process.env;
    process.env = {
      HOME: home,
      USERPROFILE: home,
      ZCODE_DESKTOP_HOME_DIR: home,
      PATH: env.PATH,
      TMPDIR: tmpdir(),
      TEMP: tmpdir(),
    };
    const writers: { child: ChildProcess; exit: Promise<unknown[]> }[] = [];
    t.after(async () => {
      process.env = env;
      for (const { child, exit } of writers) {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
        await exit;
      }
      await rm(root, { force: true, recursive: true });
    });
    // 这些模块只可在私有 HOME 和 Electron 解析钩子就位后加载，不能静态导入。
    const { prepareDataDirectoryMaintenance, setDataBaseDir } =
      await import("@zcode/services/node");
    const { disposeHostProcess, disposeHostProcessAndWait, listDisposingHostProcesses } =
      await import("../src/main/desktopHostProcess.js");
    const { spawnCronScheduler } = await import("../src/main/desktopCronScheduler.js");
    setDataBaseDir(home);
    t.after(() => setDataBaseDir(null));
    await mkdir(source, { recursive: true });
    await mkdir(cli);
    await mkdir(baseDir);
    await writeFile(join(cli, "keep"), "separate");
    await writeFile(join(source, "setting.json"), JSON.stringify({ dataBaseDir: home }));
    const seed = new DatabaseSync(db);
    seed.exec("PRAGMA journal_mode = WAL; CREATE TABLE writers (name TEXT PRIMARY KEY)");
    seed.close();
    const closing = writer(home, db, "closing");
    const active = writer(home, db, action === "failed" ? "failed" : "active");
    const scheduler = writer(home, db, "scheduler");
    writers.push(closing, active, scheduler);
    const logger = { info() {}, warn() {}, error() {} };
    const dispatch = t.mock.fn(() => active.utility);
    t.mock.method(stubUtilityProcess, "fork", () => scheduler.utility);
    const cron = spawnCronScheduler({
      hostProcessLocalEnv: {},
      logger,
      resolveDispatchHost: dispatch,
    });
    const ready = await Promise.all([closing.next(), active.next(), scheduler.next()]);
    for (const [message] of ready) assert.equal(message, "ready");
    const timers = new WeakMap<UtilityProcess, NodeJS.Timeout>();
    const draining = closing.next();
    disposeHostProcess(closing.utility, "closing", timers, logger);
    assert.equal((await draining)[0], "draining");
    const errors: string[] = [];
    let cleared = false;
    const maintenance = createDesktopDataMaintenance({
      locale: () => "zh-CN",
      isBusy: async () => false,
      prepare: prepareDataDirectoryMaintenance,
      show: async (box) => {
        if (box.type === "error") errors.push(box.message);
        return 1;
      },
      stopWriters: async () => {
        const writers = [active.utility, ...listDisposingHostProcesses()];
        const pending = active.next();
        const waits = writers.map((host) =>
          disposeHostProcessAndWait(host, "maintenance", timers, logger, {
            requireCleanExit: true,
            waitTimeoutMs: 5_000,
          }),
        );
        const settled = Promise.allSettled([...waits, cron.dispose()]);
        assert.equal((await pending)[0], "draining");
        active.child.send("finish");
        await Promise.all([active.exit, scheduler.exit]);
        closing.child.send("finish");
        for (const result of await settled) if (result.status === "rejected") throw result.reason;
      },
      clearSessions: async () => {
        cleared = true;
      },
      relaunch() {},
    });
    await maintenance.run(action === "move" ? { kind: "move", baseDir } : { kind: "clear" });
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(cleared, action === "clear");
    assert.equal(await readFile(join(cli, "keep"), "utf8"), "separate");
    if (action === "clear") {
      assert.deepEqual(errors, []);
      await assert.rejects(readFile(db), { code: "ENOENT" });
      return;
    }
    const settings = JSON.parse(await readFile(join(source, "setting.json"), "utf8"));
    assert.equal(settings.locale, "zh-CN");
    assert.equal(settings.dataBaseDir, action === "move" ? baseDir : home);
    if (action === "failed") assert.match(errors[0]!, /未更改/);
    else assert.deepEqual(errors, []);
    const paths =
      action === "move" ? [db, join(baseDir, ".zcode", "v2", "tasks-index.sqlite")] : [db];
    for (const path of paths) {
      const restored = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = restored.prepare("SELECT name FROM writers ORDER BY name").all();
        assert.deepEqual(
          rows.map((row) => row.name),
          action === "move"
            ? ["active", "closing", "scheduler"]
            : ["closing", "failed", "scheduler"],
        );
      } finally {
        restored.close();
      }
    }
  });
}
