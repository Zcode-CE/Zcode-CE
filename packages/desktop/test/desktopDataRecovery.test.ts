import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

async function runProcess(home: string, base: string, boundary: string) {
  const child = fork(
    new URL("./fixtures/data-maintenance-recovery.ts", import.meta.url),
    [boundary, base],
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
      timeout: 30_000,
    },
  );
  let observed: unknown;
  child.once("message", (value) => {
    observed = value;
    if (boundary !== "restart") child.kill("SIGKILL");
  });
  const [code, signal] = await once(child, "exit");
  if (boundary === "restart") assert.equal(code, 0);
  else {
    assert.equal(observed, boundary);
    assert.equal(signal, "SIGKILL");
  }
  return observed;
}

for (const boundary of ["partial", "before", "after"]) {
  test(`切换子进程中断后由全新桌面引导进程重开：${boundary}`, async (t) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "zcode-recovery-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    const home = join(root, "profile");
    const base = join(root, "destination");
    const source = join(home, ".zcode", "v2");
    const target = join(base, ".zcode", "v2");
    const settings = join(source, "setting.json");
    await mkdir(source, { recursive: true });
    await mkdir(base);
    await writeFile(settings, JSON.stringify({ dataBaseDir: home, locale: "en-US" }));
    await writeFile(join(source, "config.json"), "{}");
    // 制造未 checkpoint 的离线库：一行只在主库里，后两次提交只在 WAL 里。
    const db = join(source, "tasks-index.sqlite");
    const seed = join(root, "seed");
    const connection = new DatabaseSync(seed);
    try {
      connection.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE tasks (id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES (1);
        PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO tasks VALUES (2); INSERT INTO tasks VALUES (4)`);
      await copyFile(seed, db);
      await copyFile(`${seed}-wal`, `${db}-wal`);
    } finally {
      connection.close();
    }
    const original = await readFile(db);
    const wal = await readFile(`${db}-wal`);
    await runProcess(home, base, boundary);
    assert.deepEqual(await readFile(db), original);
    assert.deepEqual(await readFile(`${db}-wal`), wal);
    await assert.rejects(readFile(`${db}-shm`), { code: "ENOENT" });
    const published = await readdir(target);
    if (boundary === "partial") {
      assert.equal(published.length, 1);
      const stage = (await readdir(join(base, ".zcode"))).find((name) =>
        name.startsWith(".v2-migration-"),
      );
      assert.ok(stage);
      const remaining = await readdir(join(base, ".zcode", stage));
      assert.deepEqual([...published, ...remaining].sort(), ["config.json", "tasks-index.sqlite"]);
    } else {
      assert.deepEqual(published.sort(), ["config.json", "tasks-index.sqlite"]);
    }
    const selected = boundary === "after" ? base : home;
    assert.equal(JSON.parse(await readFile(settings, "utf8")).dataBaseDir, selected);
    assert.deepEqual(await runProcess(home, base, "restart"), {
      selected,
      root: boundary === "after" ? target : source,
    });
    const current = JSON.parse(await readFile(settings, "utf8"));
    assert.equal(current.locale, "zh-CN");
    assert.equal(current.dataBaseDir, selected);
    assert.deepEqual(await readFile(db), original);
    assert.deepEqual(await readFile(`${db}-wal`), wal);
  });
}
