import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertPackagedBuild,
  assertSmokeRunner,
  createSmokeEnvironment,
  verifyCredentialRoundTrip,
} from "../scripts/packaged-smoke.mjs";
import { requirePackagedModule } from "../scripts/packaged-native-probe.mjs";

test("不能在其他系统、转译架构或日常账户上把桌面验收标为通过", () => {
  const options = { os: "mac", arch: "x64", isolatedAccount: true };
  const runner = { platform: "darwin", arch: "x64", env: {} };
  assert.throws(() => assertSmokeRunner({ ...options, os: "win" }, runner), /win32-x64/);
  assert.throws(() => assertSmokeRunner({ ...options, arch: "arm64" }, runner), /darwin-arm64/);
  assert.throws(() => assertSmokeRunner({ ...options, os: "other" }, runner), /other/);
  assert.throws(
    () =>
      assertSmokeRunner(
        { ...options, os: "win" },
        { platform: "win32", arch: "x64", env: { PROCESSOR_ARCHITEW6432: "ARM64" } },
      ),
    /转译/,
  );
  assert.throws(
    () => assertSmokeRunner({ ...options, isolatedAccount: false }, runner),
    /isolated-account/,
  );
  assert.throws(
    () =>
      assertSmokeRunner(
        { ...options, isolatedAccount: false },
        { ...runner, env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" } },
      ),
    /isolated-account/,
  );
});

test("不能把同目录下的旧包、同版本其他提交或不同产品身份当成候选包", () => {
  const expected = {
    version: "4.2.0-alpha.ce.1",
    commit: "12345678".padEnd(40, "a"),
    flavor: "preview",
  };
  const manifest = { version: expected.version, zcodeProductFlavor: expected.flavor };
  const metadata = { appVersion: expected.version, buildCommitId: "12345678" };
  assert.throws(
    () => assertPackagedBuild({ ...manifest, version: "3.17.2-ce.1" }, metadata, expected),
    /版本/,
  );
  assert.throws(
    () => assertPackagedBuild(manifest, { ...metadata, appVersion: "4.0.0-ce.1" }, expected),
    /版本/,
  );
  for (const buildCommitId of ["", "123", "unknown", "1234567b"]) {
    assert.throws(
      () => assertPackagedBuild(manifest, { ...metadata, buildCommitId }, expected),
      /提交/,
    );
  }
  assert.throws(
    () => assertPackagedBuild(manifest, metadata, { ...expected, flavor: "production" }),
    /身份/,
  );
});

test("测试进程不继承正式配置、模块覆盖、密钥或登录 shell", () => {
  const dir = join(tmpdir(), "test-home");
  const env = createSmokeEnvironment(dir, {
    HOME: "real-home",
    XDG_CONFIG_HOME: "real-config",
    APPDATA: "real-data",
    NODE_PATH: "external",
    NODE_OPTIONS: "--require external",
    NAPI_RS_NATIVE_LIBRARY_PATH: "external",
    ZCODE_CREDENTIAL_SECRET: "inherited",
    ZCODE_CREDENTIAL_SECRET_FILE: "external",
    ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA: "1",
    ZCODE_SESSION_DB_PATH: "external",
    SHELL: "external",
    GITHUB_TOKEN: "inherited",
  });
  assert.equal(env.HOME, dir);
  assert.equal(env.USERPROFILE, dir);
  assert.ok(env.XDG_CONFIG_HOME.startsWith(dir));
  assert.ok(env.APPDATA.startsWith(dir));
  assert.ok(!Object.values(env).some((value) => /inherited|real-|external/.test(value)));
  assert.equal(env.ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA, undefined);
});

test("Agent 缺包时不得向上解析到宿主的 node_modules，目录链接也不能绕过", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "packaged-module-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const agent = join(root, "glm");
  const moduleDir = join(root, "node_modules", "leak");
  await mkdir(moduleDir, { recursive: true });
  await mkdir(join(agent, "node_modules"), { recursive: true });
  const entry = join(agent, "zcode.cjs");
  await writeFile(entry, "");
  await writeFile(join(moduleDir, "index.js"), "throw new Error('executed outside package')");
  const load = () => requirePackagedModule(agent, entry, "leak");
  assert.throws(load, /包外/);
  await symlink(
    moduleDir,
    join(agent, "node_modules", "leak"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(load, /包外/);
});

test("有冲突时不碰已有条目，写入中断或读回失败时必须清除本次条目", async () => {
  for (const fault of ["empty", "write", "read", "remove"]) {
    const store = new Map();
    await assert.rejects(
      verifyCredentialRoundTrip(async (operation, { account, secret }) => {
        if (operation === "empty" && fault === "empty") store.set(account, "existing");
        if (operation === "write") store.set(account, secret);
        if (operation === "read") assert.ok(secret && store.get(account) === secret);
        if (operation === fault) throw new Error(fault);
        if (operation === "remove") store.delete(account);
      }),
      { message: fault },
    );
    if (fault === "empty") assert.deepEqual([...store.values()], ["existing"]);
    else assert.equal(store.size, fault === "remove" ? 1 : 0);
  }
});

test("清理失败不能掩盖原生写入失败，两个阶段都应有诊断", async () => {
  await assert.rejects(
    verifyCredentialRoundTrip(async (operation) => {
      if (operation === "write") throw new Error("write failed");
      if (operation === "remove") throw new Error("remove failed");
    }),
    /write failed.*remove failed/,
  );
});
