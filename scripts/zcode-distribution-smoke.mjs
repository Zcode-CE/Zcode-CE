// 在仓库外验证发行包，避免开发机 node_modules 掩盖缺失的 TUI/native/worker 依赖。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { extractTarGz } from "./tar-extract.mjs";

const exec = promisify(execFile);
const archive = process.argv[2];
assert.ok(archive, "Usage: node scripts/zcode-distribution-smoke.mjs <archive.tar.gz>");
const directory = await realpath(await mkdtemp(join(tmpdir(), "zcode-release-smoke-")));
const root = join(directory, "zcode");
const runner = join(root, "bin/zcode.mjs");
const workspace = join(directory, "workspace");
// 会话库相对主目录解析，单设服务数据根仍会打开宿主数据库。
const home = join(directory, "home");
const env = {
  HOME: home,
  USERPROFILE: home,
  ZCODE_DATA_BASE_DIR: home,
  ZCODE_CREDENTIAL_SECRET: randomBytes(32).toString("hex"),
  TERM: "xterm-256color",
};
for (const key of ["PATH", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
  if (process.env[key]) env[key] = process.env[key];
}
let web;
let version;
const webToken = randomBytes(32).toString("hex");
try {
  // 固定解包权限；Node 实现在 Windows 不会把盘符当作远程归档。
  process.umask(0o022);
  await extractTarGz(resolve(archive), directory);
  assert.ok(!(await readdir(join(root, "server"))).includes("remote"), "无头包不分发独立远端载荷");
  const binDir = join(root, "bin");
  const sidecarNames = (await readdir(binDir)).filter((name) => /^runner-.+\.mjs$/u.test(name));
  assert.ok(
    sidecarNames.length > 0,
    "bin/ 下没有 runner-*.mjs 旁路模块：runner.mjs 拆分后的结构依赖缺失（打包拷贝清单漏了？）",
  );
  // Windows 不提供 POSIX 执行位。
  const posixPermissions = process.platform !== "win32";
  if (posixPermissions) {
    const runnerEntryMode = await assertMode(join(binDir, "zcode.mjs"), 0o755);
    for (const name of sidecarNames) await assertMode(join(binDir, name), 0o644);
    console.log(
      `permissions: zcode.mjs=${runnerEntryMode.toString(8)}, sidecars=${sidecarNames.length}x644`,
    );
  } else {
    console.log(
      `permissions: SKIPPED on ${process.platform} —— 该平台没有执行位概念，` +
        `stat().mode 对普通文件恒为 666；这一项在本平台未验证（不是通过）`,
    );
  }
  await Promise.all([mkdir(home), mkdir(workspace)]);
  // 容器坏掉时不能靠启动业务运行时来修复它，也不能让非交互进程重置它。
  const offlineHome = join(directory, "offline");
  const credentialsDir = join(offlineHome, ".zcode", "v2");
  const credentialsFile = join(credentialsDir, "credentials.json");
  await mkdir(credentialsDir, { recursive: true });
  const damaged = `{"private-entry":"${randomBytes(16).toString("hex")}"`;
  await writeFile(credentialsFile, damaged, { mode: 0o600 });
  const offline = {
    cwd: workspace,
    env: { ...env, HOME: offlineHome, USERPROFILE: offlineHome, ZCODE_DATA_BASE_DIR: offlineHome },
  };
  const inspection = await exec(process.execPath, [runner, "credentials", "inspect"], offline);
  assert.ok(inspection.stdout.includes(JSON.stringify(credentialsFile)));
  assert.ok(!(inspection.stdout + inspection.stderr).includes("private-entry"));
  await assert.rejects(exec(process.execPath, [runner, "credentials", "recover"], offline), {
    code: 1,
  });
  assert.equal(await readFile(credentialsFile, "utf8"), damaged);
  assert.deepEqual(await readdir(credentialsDir), ["credentials.json"]);
  await exec(process.execPath, [runner, "--help"], { cwd: workspace, env });
  // --version 的首行必须是**纯版本号**且等于分发包 package.json 的版本（第二行是身份标注，不参与比较）。
  const { version: packagedVersion } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const versionOutput = (
    await exec(process.execPath, [runner, "--version"], { cwd: workspace, env })
  ).stdout.trim();
  const [reportedVersion, ...versionIdentityLines] = versionOutput
    .split("\n")
    .map((line) => line.trim());
  version = reportedVersion;
  assert.equal(
    version,
    packagedVersion,
    `--version 首行必须是分发包版本（期望 ${packagedVersion}，实际 ${version}）`,
  );
  assert.match(
    versionIdentityLines.join("\n"),
    /zcode-agent/u,
    "--version 第二行应标注内置 agent 版本",
  );
  // 从安装后 Agent 实际查找的路径读取技能，避免仅验证构建中间目录。
  const bundledSkillRoot = join(root, "agent", "packages", "bundled-skills");
  const bundledSkillsDir = join(bundledSkillRoot, "skills");
  // 用 stat 判存在而不是直接 readdir：目录缺席时要给可操作原因（哪个路径、为什么重要），
  // 而不是一条裸 ENOENT —— 这条断言的价值就在于让后来者一眼看懂漏了什么。
  const bundledSkillsDirStat = await stat(bundledSkillsDir).catch(() => null);
  assert.ok(
    bundledSkillsDirStat?.isDirectory(),
    `内置技能包不在解包产物里：${bundledSkillsDir}` +
      "（build-zcode 的 stageBundledSkillPack 漏了？运行时 resolveBundledSkillRoots 的候选目录第一顺位就是" +
      " agent/，这里没有它 ⇒ /workflow 要求模型读的技能不存在，技能门会把调用拒死）",
  );
  const bundledSkillNames = await readdir(bundledSkillsDir);
  assert.ok(
    bundledSkillNames.length > 0,
    `内置技能包没有任何技能目录：${bundledSkillsDir}（stage 了空目录？）`,
  );
  for (const skillName of bundledSkillNames) {
    const skillFile = join(bundledSkillRoot, "skills", skillName, "SKILL.md");
    const skillStat = await stat(skillFile).catch(() => null);
    assert.ok(
      skillStat?.isFile(),
      `内置技能正文不在解包产物里：${skillFile}` +
        "（build-zcode 的 stageBundledSkillPack 漏了？运行时找不到它，/workflow 会被技能门拒死）",
    );
    assert.ok(skillStat.size > 0, `内置技能正文为空：${skillFile}`);
  }
  console.log(
    `bundled skills: ${bundledSkillNames.length} pack(s) = ${bundledSkillNames.join(", ")}`,
  );

  const require = createRequire(join(root, "package.json"));
  // node-pty 优先查找 build/，宿主编译物不能遮住已校验的跨平台载荷。
  await assert.rejects(stat(join(root, "node_modules/node-pty/build")), { code: "ENOENT" });
  for (const platform of ["linux", "darwin", "win32"]) {
    for (const arch of ["x64", "arm64"]) {
      const native = join(root, `node_modules/node-pty/prebuilds/${platform}-${arch}/pty.node`);
      assert.ok((await stat(native)).size > 0, `原生终端文件为空：${native}`);
    }
  }
  const runtimeCheck = join(root, "agent/check-tui.mjs");
  await writeFile(
    runtimeCheck,
    'import { runTui } from "@zcode/tui"; if (typeof runTui !== "function") throw new Error("Missing TUI export"); console.log("tui-runtime-ok");',
  );
  const imported = await exec(process.execPath, [runtimeCheck], { cwd: workspace, env });
  assert.match(imported.stdout, /tui-runtime-ok/);

  // conpty.node 会一直锁到加载它的进程退出，不能在负责删除目录的进程里加载。
  const tui = await exec(
    process.execPath,
    [join(import.meta.dirname, "zcode-distribution/smoke-tui.mjs"), runner],
    { cwd: workspace, env, timeout: 45_000 },
  );
  process.stdout.write(tui.stdout);

  const base = await startWeb();
  const { hostname, port } = new URL(base);
  const { assertPortFree } = await import(pathToFileURL(join(binDir, "runner-web.mjs")).href);
  // 安全不变式 ①：无令牌 401、带令牌 200（面板壳本身仍可匿名取到，见下面的 `/` 200）
  const unauthenticated = await fetch(new URL("api/server-info", base));
  assert.equal(unauthenticated.status, 401, "server-info must be 401 without a token");
  const authenticated = await fetch(new URL("api/server-info?token=" + webToken, base));
  assert.equal(authenticated.status, 200, "server-info must be 200 with a token");
  const html = await fetch(base);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /<html/i);
  const { default: WebSocket } = await import(pathToFileURL(require.resolve("ws")).href);
  const webSocketBase = base.replace("http:", "ws:");
  // 安全不变式 ①（续）：/ws 也必须鉴权 —— 无令牌升级被判 401，而不是静默放行。
  const unauthenticatedSocket = new WebSocket(new URL("ws", webSocketBase));
  const upgradeRejection = await new Promise((done) => {
    unauthenticatedSocket.once("error", (error) => done(String(error)));
    unauthenticatedSocket.once("open", () => done("unexpected-open"));
  });
  assert.match(upgradeRejection, /401/u);
  const socket = new WebSocket(new URL("ws?token=" + webToken, webSocketBase));
  await once(socket, "open");
  socket.close();
  await once(socket, "close");
  const exited = once(web, "exit", { signal: AbortSignal.timeout(20_000) });
  web.kill("SIGTERM");
  const webExit = await exited;
  if (process.platform === "win32") {
    assert.ok(
      typeof webExit[0] === "number" || webExit[1] !== null,
      `web 未被干净终止：exit=${JSON.stringify(webExit)}`,
    );
    console.log(
      `web exit: SKIPPED the POSIX [0, null] assertion on win32 (got ${JSON.stringify(webExit)})`,
    );
  } else {
    assert.deepEqual(webExit, [0, null]);
  }
  web = undefined;
  await assertPortFree(hostname, Number(port));

  // 不能只看启动器 exit：强杀不会转发信号，残留的 HTTP 进程会继续占用端口。
  assert.equal(await startWeb(port), base);
  const forcedExit = once(web, "exit", { signal: AbortSignal.timeout(20_000) });
  assert.ok(web.kill("SIGKILL"));
  await forcedExit;
  web = undefined;
  await assertPortFree(hostname, Number(port));

  // 安全不变式 ②：非回环 + 无令牌必须**拒绝启动**（退出码非 0 的数字），且日志给出可操作原因。
  // 真起服务而被超时杀掉时 exit code 是 null（signal）⇒ 下面的 typeof 断言会把这种情况判红，不会假通过。
  const refusal = await runToExit([
    runner,
    "--web",
    "--workspace",
    workspace,
    "--no-open",
    "--host",
    "0.0.0.0",
    "--no-token",
  ]);
  assert.ok(
    typeof refusal.code === "number" && refusal.code !== 0,
    `non-loopback without a token must refuse to start, got exit=${String(refusal.code)}\n${refusal.output}`,
  );
  assert.match(refusal.output, /Refusing to start|拒绝启动/u);
  assert.match(refusal.output, /token|令牌/u);
} finally {
  if (web && web.exitCode === null && web.signalCode === null) {
    const exited = once(web, "exit", { signal: AbortSignal.timeout(20_000) });
    web.kill("SIGKILL");
    await exited;
  }
  // 递归 rm 会在每层目录重新计算重试次数；必须先释放句柄，不能用嵌套重试等文件解锁。
  await rm(directory, { recursive: true, force: true });
}

console.log(
  JSON.stringify({
    version,
    platform: process.platform,
    arch: process.arch,
    tui: "native import, isolated session DB, initialized render, SIGTERM exit passed",
    web: "HTML, server-info, workspace, WebSocket, shutdown and forced restart on the same port passed",
    security: "401 without token, 200 with token, non-loopback without token refused",
    isolated: true,
    cleanup: "removed",
  }),
);

async function startWeb(port) {
  const args = [runner, "--web", "--workspace", workspace, "--no-open", "--token", webToken];
  if (port) args.push("--port", port);
  web = spawn(process.execPath, args, { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk) => {
    output += chunk;
  };
  web.stdout.on("data", collect);
  web.stderr.on("data", collect);
  const diagnostic = () => output.replaceAll(webToken, "[redacted]");
  let base;
  await until(
    async () => {
      if (web.exitCode !== null || web.signalCode !== null) {
        throw new Error(`Web exited before ready: ${diagnostic()}`);
      }
      base = output.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      if (!base) return false;
      const response = await fetch(new URL("api/server-info?token=" + webToken, base), {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (!response?.ok) return false;
      const info = await response.json();
      assert.equal(info.workspaces[0].path, workspace);
      return true;
    },
    "Web readiness",
    diagnostic,
  );
  return base;
}

/**
 * 断言文件权限位等于期望值，失败时给出「期望/实际 mode + 文件 + 为什么重要」。
 * 权限位错在单用户机器上不可见，只会在「root 安装、普通用户运行」时以启动失败的形式暴露 ⇒ 必须钉住。
 */
async function assertMode(file, expectedMode) {
  const actualMode = (await stat(file)).mode & 0o777;
  assert.equal(
    actualMode,
    expectedMode,
    `${file} 的权限位应为 ${expectedMode.toString(8)}，实际 ${actualMode.toString(8)}` +
      "（包内入口需可执行、旁路模块需普通用户可读：root 安装后非 root 用户 import 失败会表现为启动即崩）",
  );
  return actualMode;
}

/** 跑一个必然退出的子进程并回收输出（用于断言"拒绝启动"这类 fail-closed 行为）。 */
async function runToExit(args, timeoutMs = 10_000) {
  const child = spawn(process.execPath, args, {
    cwd: workspace,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  child.stderr.on("data", (data) => {
    output += data;
  });
  // 注意：本文件从 `node:timers/promises` 导入了 `setTimeout`（签名是 (ms)），
  // 这里必须用全局定时器，否则会把回调当成 delay 传进去（ERR_INVALID_ARG_TYPE）。
  const timer = globalThis.setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const [code] = await once(child, "exit");
  globalThis.clearTimeout(timer);
  return { code, output };
}

async function until(check, label, diagnostic) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await setTimeout(100);
  }
  throw new Error(`${label} timed out:\n${diagnostic()}`);
}
