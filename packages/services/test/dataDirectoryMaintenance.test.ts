import assert from "node:assert/strict";
import fs, {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFsFaultInjector, setFsFaultInjectorForTests } from "../src/fs/fsFaultInjection.js";
import { setDataBaseDir } from "../src/paths.js";
import {
  createSettingService,
  createSettingServiceWithMigrations,
} from "../src/setting/settingService.js";
import { prepareDataDirectoryMaintenance } from "../src/setting/dataDirectoryMaintenance.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), "zcode-directory-"));
  const home = join(root, "home");
  const baseDir = join(root, "new");
  const source = join(home, ".zcode", "v2");
  const target = join(baseDir, ".zcode", "v2");
  const settings = join(source, "setting.json");
  const previous = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  setDataBaseDir(home);
  t.after(async () => {
    setFsFaultInjectorForTests(null);
    setDataBaseDir(null);
    if (previous === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previous;
    await rm(root, { force: true, recursive: true });
  });
  await mkdir(source, { recursive: true });
  await mkdir(baseDir);
  await writeFile(settings, JSON.stringify({ dataBaseDir: home, locale: "en-US" }));
  await writeFile(join(source, "config.json"), "{}");
  const move = () => prepareDataDirectoryMaintenance({ kind: "move", baseDir });
  return { root, home, baseDir, source, target, settings, move };
}

test("启动指针最后提交，重开保留最新偏好、原件和主目录的唯一设置文件", async (t) => {
  const { baseDir, settings, source, target, move } = await fixture(t);
  const pending = await move();
  const oldSettings = JSON.parse(await readFile(settings, "utf8"));
  await writeFile(settings, JSON.stringify({ ...oldSettings, locale: "zh-CN", extra: "kept" }));
  await pending.execute();
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {
    dataBaseDir: baseDir,
    locale: "zh-CN",
    extra: "kept",
  });
  assert.equal((await createSettingService().get()).dataBaseDir, baseDir);
  assert.equal(await readFile(join(source, "config.json"), "utf8"), "{}");
  assert.deepEqual(await readdir(target), ["config.json"]);
});

test("提交时空间不足：旧指针和配置未变，可换目标或直接重试", async (t) => {
  const { settings, source, target, move } = await fixture(t);
  const before = await readFile(settings, "utf8");
  setFsFaultInjectorForTests(
    createFsFaultInjector([
      { id: "no-space", operations: ["rename"], pathEndsWith: "setting.json", code: "ENOSPC" },
    ]),
  );
  await assert.rejects((await move()).execute(), { code: "ENOSPC" });
  assert.equal(await readFile(settings, "utf8"), before);
  assert.equal(await readFile(join(source, "config.json"), "utf8"), "{}");
  setFsFaultInjectorForTests(null);
  await (await move()).execute();
  assert.equal(await readFile(join(target, "config.json"), "utf8"), "{}");
});

// 只拦截指定目录句柄的真正同步操作。替换前失败仍可撤回；替换后只能报告不确定，
// 不能再把新指针所指的数据当作临时副本清除。Windows 的 Node 不能同步目录句柄。
for (const boundary of ["nested", "v2", ".zcode", "base", "settings"] as const) {
  test(`目录同步故障：${boundary}`, { skip: process.platform === "win32" }, async (t) => {
    const { source, target, settings, baseDir, move } = await fixture(t);
    await mkdir(join(source, "nested"));
    await writeFile(join(source, "nested", "record"), "retained");
    const before = await readFile(settings, "utf8");
    const paths = {
      v2: target,
      ".zcode": join(baseDir, ".zcode"),
      base: baseDir,
      settings: source,
    };
    const open = fs.open;
    let failed = false;
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      const file = await open(...args);
      const path = String(args[0]);
      const match =
        boundary === "nested"
          ? path.startsWith(baseDir) && path.endsWith("nested")
          : path === paths[boundary];
      if (!failed && match) {
        t.mock.method(file, "sync", async () => {
          failed = true;
          throw Object.assign(new Error("Cannot flush directory"), { code: "EIO" });
        });
      }
      return file;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const plan = await move();
    if (boundary === "settings") {
      await assert.rejects(plan.execute(), { code: "DATA_DIRECTORY_COMMIT_UNCERTAIN" });
    } else {
      await assert.rejects(plan.execute(), { code: "EIO" });
      assert.equal(await readFile(settings, "utf8"), before);
      await assert.rejects(readFile(join(target, "nested", "record")), { code: "ENOENT" });
      await (await move()).execute();
    }
    assert.equal(JSON.parse(await readFile(settings, "utf8")).dataBaseDir, baseDir);
    assert.equal(await readFile(join(target, "nested", "record"), "utf8"), "retained");
    assert.equal(await readFile(join(source, "nested", "record"), "utf8"), "retained");
  });
}

test("启动指针临时文件落盘失败时不替换指针或发布新目录", async (t) => {
  const { settings, source, target, move } = await fixture(t);
  const before = await readFile(settings, "utf8");
  const original = fs.writeFile;
  t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
    const [path, , options] = args;
    if (String(path).startsWith(`${settings}.`) && typeof options === "object" && options?.flush) {
      throw Object.assign(new Error("Cannot flush bootstrap"), { code: "EIO" });
    }
    await original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects((await move()).execute(), { code: "EIO" });
  assert.equal(await readFile(settings, "utf8"), before);
  assert.equal(await readFile(join(source, "config.json"), "utf8"), "{}");
  assert.deepEqual(await readdir(target), []);
});

test("密文损坏导致迁移中止，旧凭据和选择不变，不向用户暴露原始值", async (t) => {
  const { source, target, settings, move } = await fixture(t);
  const credentials = join(source, "credentials.json");
  const invalid = '{"unreadable":';
  await writeFile(credentials, invalid);
  const before = await readFile(settings, "utf8");
  await assert.rejects((await move()).execute(), { code: "ZCODE_CREDENTIAL_COPY_FAILED" });
  assert.equal(await readFile(settings, "utf8"), before);
  assert.equal(await readFile(credentials, "utf8"), invalid);
  assert.deepEqual(await readdir(target), []);
});

test("确认后出现目标、源目录被替换或启动指针已切换，均不得覆盖", async (t) => {
  const { root, baseDir, source, target, settings, move } = await fixture(t);
  const pending = await move();
  await mkdir(target, { recursive: true });
  await writeFile(join(target, "config.json"), "other");
  await assert.rejects(pending.execute(), { code: "DATA_DIRECTORY_NOT_EMPTY" });
  assert.equal(await readFile(join(target, "config.json"), "utf8"), "other");
  await assert.rejects(move(), { code: "DATA_DIRECTORY_NOT_EMPTY" });
  await assert.rejects(prepareDataDirectoryMaintenance({ kind: "move", baseDir: source }), {
    code: "DATA_DIRECTORY_UNSAFE",
  });
  const clear = await prepareDataDirectoryMaintenance({ kind: "clear" });
  await rename(source, join(root, "original"));
  await mkdir(source);
  await writeFile(settings, JSON.stringify({ dataBaseDir: baseDir }));
  await assert.rejects(clear.execute(), { code: "DATA_DIRECTORY_UNSAFE" });
  await assert.rejects(prepareDataDirectoryMaintenance({ kind: "clear" }), {
    code: "DATA_DIRECTORY_UNSAFE",
  });
  assert.equal(JSON.parse(await readFile(settings, "utf8")).dataBaseDir, baseDir);
});

test("发布后目标缺项或被替换，不提交到残缺目录，不撤回替代品", async (t) => {
  const { root, target, settings, source, move } = await fixture(t);
  const oldSettings = await readFile(settings, "utf8");
  const config = join(target, "config.json");
  const original = fs.rmdir;
  t.mock.method(fs, "rmdir", async (path: string) => {
    await original(path);
    if (!String(path).includes(".v2-migration-")) return;
    await rename(config, join(root, "parked"));
    await writeFile(config, "replacement");
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects((await move()).execute(), { code: "DATA_DIRECTORY_UNSAFE" });
  assert.equal(await readFile(settings, "utf8"), oldSettings);
  assert.equal(await readFile(config, "utf8"), "replacement");
  assert.equal(await readFile(join(source, "config.json"), "utf8"), "{}");
});

test("目标 .zcode 为链接时不写入链接指向的目录", async (t) => {
  const { root, baseDir, move } = await fixture(t);
  const other = join(root, "other");
  await mkdir(other);
  await symlink(other, join(baseDir, ".zcode"), "junction");
  await assert.rejects(move(), { code: "DATA_DIRECTORY_UNSAFE" });
  assert.deepEqual(await readdir(other), []);
});

test("切回主目录只允许保留引导设置；清除仅删除已确认的当前服务目录", async (t) => {
  const { home, baseDir, source, target, settings, move } = await fixture(t);
  await (await move()).execute();
  setDataBaseDir(baseDir);
  const back = { kind: "move", baseDir: home } as const;
  await assert.rejects(prepareDataDirectoryMaintenance(back), { code: "DATA_DIRECTORY_NOT_EMPTY" });
  await rm(join(source, "config.json"));
  await (await prepareDataDirectoryMaintenance(back)).execute();
  setDataBaseDir(home);
  const sibling = join(home, ".zcode", "cli");
  await mkdir(sibling);
  await writeFile(join(sibling, "keep"), "yes");
  assert.equal(JSON.parse(await readFile(settings, "utf8")).locale, "en-US");
  await (await prepareDataDirectoryMaintenance({ kind: "clear" })).execute();
  await assert.rejects(readdir(source), { code: "ENOENT" });
  assert.equal(await readFile(join(sibling, "keep"), "utf8"), "yes");
  assert.equal(await readFile(join(target, "config.json"), "utf8"), "{}");
});

test("设置 RPC 不能改写指针；停写屏障等待已提交的偏好，拒绝晚到写入", async (t) => {
  const { baseDir, home, settings } = await fixture(t);
  const owner = createSettingServiceWithMigrations();
  await assert.rejects(owner.service.update({ dataBaseDir: baseDir }), /dataBaseDir/);
  const pending = owner.service.update({ locale: "zh-CN" });
  await owner.stopWritesForShutdown();
  await pending;
  await assert.rejects(owner.service.update({ locale: "en-US" }), /shutting down/);
  const disk = JSON.parse(await readFile(settings, "utf8"));
  assert.equal(disk.dataBaseDir, home);
  assert.equal(disk.locale, "zh-CN");
});

test("停写排空期间有一项失败，后续成功也不能把屏障报告为成功", async (t) => {
  const { settings } = await fixture(t);
  const owner = createSettingServiceWithMigrations();
  setFsFaultInjectorForTests(
    createFsFaultInjector([
      { id: "full", operations: ["rename"], pathEndsWith: "setting.json", code: "ENOSPC" },
    ]),
  );
  const first = assert.rejects(owner.service.update({ locale: "zh-CN" }), { code: "ENOSPC" });
  const second = owner.service.update({ desktopZoomLevel: 1 });
  await assert.rejects(owner.stopWritesForShutdown(), /write/i);
  await Promise.all([first, second]);
  assert.equal(JSON.parse(await readFile(settings, "utf8")).desktopZoomLevel, 1);
});

test("停写前调用方已处理并成功重试的错误不阻断维护", async (t) => {
  const { settings } = await fixture(t);
  const owner = createSettingServiceWithMigrations();
  setFsFaultInjectorForTests(
    createFsFaultInjector([
      { id: "full", operations: ["rename"], pathEndsWith: "setting.json", code: "ENOSPC" },
    ]),
  );
  await assert.rejects(owner.service.update({ locale: "zh-CN" }), { code: "ENOSPC" });
  const retry = owner.service.update({ locale: "zh-CN" });
  await owner.stopWritesForShutdown();
  await retry;
  assert.equal(JSON.parse(await readFile(settings, "utf8")).locale, "zh-CN");
});
