import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { snapshotDataDirectory } from "../src/setting/dataDirectorySnapshot.js";

async function directories(t: TestContext) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "zcode-snapshot-"));
  t.after(async () => {
    await fs.rm(root, { force: true, recursive: true });
  });
  const source = join(root, "v2");
  const stage = join(root, "stage");
  await fs.mkdir(source);
  await fs.mkdir(stage, { mode: 0o700 });
  return { root, source, stage };
}

function walDatabase(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE tasks (id INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO tasks VALUES (1); INSERT INTO tasks VALUES (2);`);
  return db;
}

function assertStandalone(path: string, count: number) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, count);
  } finally {
    db.close();
  }
}

// 在真实的暂存文件创建边界触发并发写或磁盘故障，不依赖文件大小或调度时延。
function onCreate(t: TestContext, target: string, run: () => Promise<void>) {
  const open = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    if (args[0] === target) await run();
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("没有业务数据时不创建源目录，也不把启动设置带到目标", async (t) => {
  const { source, stage } = await directories(t);
  await fs.writeFile(join(source, "setting.json"), "{}");
  await snapshotDataDirectory(source, stage);
  assert.deepEqual(await fs.readdir(stage), []);
  await fs.rm(source, { recursive: true });
  await snapshotDataDirectory(source, stage);
  assert.deepEqual(await fs.readdir(stage), []);
  await assert.rejects(fs.lstat(source), { code: "ENOENT" });
});

test("保留私有凭据、嵌套设置和普通二进制，排除锁、写入中间态及仍在追加的诊断日志", async (t) => {
  const { source, stage } = await directories(t);
  for (const dir of [
    "locks",
    "credentials.json.keyring.lock",
    "nested",
    "logs",
    "runtime/provider",
  ]) {
    await fs.mkdir(join(source, dir), { recursive: true });
  }
  for (const name of [
    "setting.json",
    "setting.json.1.tmp",
    ".setting.json.2.tmp",
    "locks/owner",
    "telemetry-state.lock",
    "credentials.json.keyring.lock/owner.json",
    "credentials.json.keyring",
    ".credentials.json.1.2.3.tmp",
    "credential-secret.4.5.tmp",
    "runtime/provider/.zcode-builtin.json.1.2.3.tmp",
    "logs/today.log",
  ]) {
    await fs.writeFile(join(source, name), "transient");
  }
  const credentials = ["credential-secret", "credential-source", "credentials.json"];
  for (const name of credentials) {
    await fs.writeFile(join(source, name), `${name}\n`, { mode: 0o600 });
  }
  await fs.writeFile(join(source, "nested", "setting.json"), "nested");
  const data = Buffer.alloc(300_000, 0x7f);
  await fs.writeFile(join(source, "nested", "opaque.db"), data);
  if (process.platform !== "win32") await fs.chmod(join(source, "credential-secret"), 0o400);
  onCreate(t, join(stage, "credentials.json"), () =>
    fs.appendFile(join(source, "logs/today.log"), "+"),
  );
  await snapshotDataDirectory(source, stage);
  assert.deepEqual((await fs.readdir(stage)).sort(), [...credentials, "nested", "runtime"]);
  assert.deepEqual(await fs.readdir(join(stage, "runtime/provider")), []);
  assert.equal(await fs.readFile(join(stage, "nested/setting.json"), "utf8"), "nested");
  assert.deepEqual(await fs.readFile(join(stage, "nested/opaque.db")), data);
  for (const name of credentials) {
    const path = join(stage, name);
    assert.equal(await fs.readFile(path, "utf8"), `${name}\n`);
    if (process.platform !== "win32") {
      assert.equal(
        (await fs.stat(path)).mode & 0o777,
        name === "credential-secret" ? 0o400 : 0o600,
      );
    }
  }
});

test("SQLite 合入已提交的 WAL；不修改源的主库、WAL、SHM，也不为离线副本创建 SHM", async (t) => {
  const { source, stage } = await directories(t);
  const main = join(source, "tasks-index.sqlite");
  const db = walDatabase(main);
  try {
    const backup = join(source, "backup", "no-extension");
    await fs.mkdir(join(source, "backup"));
    await fs.copyFile(main, backup);
    await fs.copyFile(`${main}-wal`, `${backup}-wal`);
    const files = [main, `${main}-wal`, `${main}-shm`, backup, `${backup}-wal`];
    const before = await Promise.all(files.map((file) => fs.readFile(file)));
    await snapshotDataDirectory(source, stage);
    assert.deepEqual(await Promise.all(files.map((file) => fs.readFile(file))), before);
    assert.deepEqual((await fs.readdir(join(source, "backup"))).sort(), [
      "no-extension",
      "no-extension-wal",
    ]);
    assert.deepEqual((await fs.readdir(stage)).sort(), ["backup", "tasks-index.sqlite"]);
    assert.deepEqual(await fs.readdir(join(stage, "backup")), ["no-extension"]);
    db.exec("INSERT INTO tasks VALUES (3)");
    assertStandalone(join(stage, "tasks-index.sqlite"), 2);
    assertStandalone(join(stage, "backup", "no-extension"), 2);
  } finally {
    db.close();
  }
});

test("WAL 正常循环复用时不把旧一代尾页当作新提交或损坏", async (t) => {
  const { source, stage } = await directories(t);
  const db = walDatabase(join(source, "tasks-index.sqlite"));
  try {
    db.exec("PRAGMA wal_checkpoint(RESTART); INSERT INTO tasks VALUES (3)");
    await snapshotDataDirectory(source, stage);
    assertStandalone(join(stage, "tasks-index.sqlite"), 3);
  } finally {
    db.close();
  }
});

test("损坏的数据页不能因 SQLite 文件头正常而通过校验", async (t) => {
  const { source, stage } = await directories(t);
  const main = join(source, "tasks-index.sqlite");
  walDatabase(main).close();
  const corrupt = await fs.readFile(main);
  corrupt.fill(0, corrupt.readUInt16BE(16));
  await fs.writeFile(main, corrupt);
  await assert.rejects(snapshotDataDirectory(source, stage), /integrity|malformed|corrupt/i);
  assert.deepEqual(await fs.readFile(main), corrupt);
});

for (const [file, contents] of [
  ["tasks-index.sqlite", ""],
  ["tasks-index.sqlite", "invalid"],
  ["tasks-index.sqlite-wal", "orphan"],
] as const) {
  test(`拒绝未初始化、错误格式或缺主库的任务库：${file} (${contents.length})`, async (t) => {
    const { source, stage } = await directories(t);
    await fs.writeFile(join(source, file), contents);
    await assert.rejects(snapshotDataDirectory(source, stage), /SQLite/i);
    assert.equal(await fs.readFile(join(source, file), "utf8"), contents);
  });
}

for (const damage of ["truncate", "checksum"]) {
  test(`拒绝 SQLite 会静默忽略的 WAL 损坏末帧：${damage}`, async (t) => {
    const { root, source, stage } = await directories(t);
    const original = join(root, "original");
    const db = walDatabase(original);
    const main = join(source, "tasks-index.sqlite");
    try {
      await fs.copyFile(original, main);
      const wal = await fs.readFile(`${original}-wal`);
      wal[wal.length - 1] = wal[wal.length - 1]! ^ 1;
      await fs.writeFile(`${main}-wal`, damage === "truncate" ? wal.subarray(0, -1) : wal);
    } finally {
      db.close();
    }
    await assert.rejects(snapshotDataDirectory(source, stage), /WAL/i);
    await assert.rejects(fs.lstat(`${main}-shm`), { code: "ENOENT" });
  });
}

test("主库末页撕裂时不发布 SQLite 仍可打开的旧页", async (t) => {
  const { source, stage } = await directories(t);
  const main = join(source, "tasks-index.sqlite");
  walDatabase(main).close();
  await fs.appendFile(main, Buffer.from([1]));
  await assert.rejects(snapshotDataDirectory(source, stage), /SQLite/);
});

test("PERSIST 已清空的回滚日志不会被带到新目录", async (t) => {
  const { source, stage } = await directories(t);
  const main = join(source, "tasks-index.sqlite");
  const db = new DatabaseSync(main);
  try {
    db.exec("PRAGMA journal_mode = PERSIST; CREATE TABLE tasks (id); INSERT INTO tasks VALUES (1)");
  } finally {
    db.close();
  }
  assert.ok((await fs.stat(`${main}-journal`)).size > 0);
  await snapshotDataDirectory(source, stage);
  assert.deepEqual(await fs.readdir(stage), ["tasks-index.sqlite"]);
  assertStandalone(join(stage, "tasks-index.sqlite"), 1);
});

test("不能把目录当作任务库或将热回滚日志静默丢弃", async (t) => {
  const { source, stage } = await directories(t);
  const main = join(source, "tasks-index.sqlite");
  await fs.mkdir(main);
  await assert.rejects(snapshotDataDirectory(source, stage), /regular file/);
  await fs.rmdir(main);
  walDatabase(main).close();
  await fs.writeFile(`${main}-journal`, "unresolved");
  await assert.rejects(snapshotDataDirectory(source, stage), /journal/);
  assert.equal(await fs.readFile(`${main}-journal`, "utf8"), "unresolved");
});

test("源目录与嵌套目录的符号链接都拒绝，不复制链接外的文件", async (t) => {
  const { root, source, stage } = await directories(t);
  const external = join(root, "external");
  await fs.mkdir(external);
  await fs.writeFile(join(external, "outside"), "external");
  const link = join(source, "link");
  await fs.symlink(external, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(snapshotDataDirectory(source, stage), /symbolic link/i);
  await assert.rejects(snapshotDataDirectory(link, stage), /symbolic link/i);
  assert.deepEqual(await fs.readdir(stage), []);
});

test(
  "SQLite 副文件是符号链接时拒绝，不能借 SQLite 跟随链接",
  { skip: process.platform === "win32" },
  async (t) => {
    const { source, stage, root } = await directories(t);
    const main = join(source, "tasks-index.sqlite");
    walDatabase(main).close();
    const outside = join(root, "outside");
    await fs.writeFile(outside, "unrelated");
    await fs.symlink(outside, `${main}-wal`);
    await assert.rejects(snapshotDataDirectory(source, stage), /symbolic link/i);
    await fs.unlink(`${main}-wal`);
    onCreate(t, join(stage, "tasks-index.sqlite"), () =>
      fs.symlink(outside, join(stage, "tasks-index.sqlite-wal")),
    );
    await assert.rejects(snapshotDataDirectory(source, stage), /sidecar/i);
    assert.equal(await fs.readFile(outside, "utf8"), "unrelated");
  },
);

test(
  "不是普通文件的套接字不能被漏掉或当作文件读取",
  { skip: process.platform === "win32" },
  async (t) => {
    const { source, stage } = await directories(t);
    const server = createServer().listen(join(source, "sock"));
    try {
      await once(server, "listening");
      await assert.rejects(snapshotDataDirectory(source, stage), /unsupported|regular file/i);
    } finally {
      server.close();
    }
  },
);

test("不覆盖中断遗留的暂存文件，也不向源内嵌套复制", async (t) => {
  const { source, stage } = await directories(t);
  await fs.writeFile(join(source, "config.json"), "source");
  await fs.writeFile(join(stage, "config.json"), "prior");
  await assert.rejects(snapshotDataDirectory(source, stage), /empty|EEXIST/);
  assert.equal(await fs.readFile(join(stage, "config.json"), "utf8"), "prior");
  await fs.mkdir(join(source, "inside"));
  await assert.rejects(snapshotDataDirectory(source, join(source, "inside")), /overlap/);
  assert.deepEqual(await fs.readdir(join(source, "inside")), []);
});

test("暂存区已写入的文件被替换后不得继续发布", async (t) => {
  const { source, stage } = await directories(t);
  await fs.writeFile(join(source, "a"), "source");
  await fs.writeFile(join(source, "b"), "tail");
  onCreate(t, join(stage, "b"), async () => {
    await fs.writeFile(join(stage, "a"), "replaced");
  });
  await assert.rejects(snapshotDataDirectory(source, stage), /changed/);
  assert.equal(await fs.readFile(join(source, "a"), "utf8"), "source");
});

test("复制期间的业务写入会使整批失效，即使只是原地等长改写", async (t) => {
  const { source, stage } = await directories(t);
  const config = join(source, "config.json");
  await fs.writeFile(config, "old");
  await fs.utimes(config, 1, 1);
  onCreate(t, join(stage, "config.json"), () => fs.writeFile(config, "new"));
  await assert.rejects(snapshotDataDirectory(source, stage), /changed/);
  assert.equal(await fs.readFile(config, "utf8"), "new");
});

test("已复制完的主库再收到 WAL 提交也要拒绝整批快照", async (t) => {
  const { source, stage } = await directories(t);
  const db = walDatabase(join(source, "tasks-index.sqlite"));
  try {
    await fs.writeFile(join(source, "z-tail"), "tail");
    onCreate(t, join(stage, "z-tail"), async () => {
      db.exec("INSERT INTO tasks VALUES (3)");
    });
    await assert.rejects(snapshotDataDirectory(source, stage), /changed/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 3);
  } finally {
    db.close();
  }
});

test("空间不足保留 ENOSPC，原始凭据不动", async (t) => {
  const { source, stage } = await directories(t);
  await fs.writeFile(join(source, "credentials.json"), "original");
  onCreate(t, join(stage, "credentials.json"), async () => {
    throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
  });
  await assert.rejects(snapshotDataDirectory(source, stage), { code: "ENOSPC" });
  assert.equal(await fs.readFile(join(source, "credentials.json"), "utf8"), "original");
});
