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
import { promisify, stripVTControlCharacters } from "node:util";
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
let terminal;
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
  const [version, ...versionIdentityLines] = versionOutput.split("\n").map((line) => line.trim());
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
  const pty = require("node-pty");
  const runtimeCheck = join(root, "agent/check-tui.mjs");
  await writeFile(
    runtimeCheck,
    'import { runTui } from "@zcode/tui"; if (typeof runTui !== "function") throw new Error("Missing TUI export"); console.log("tui-runtime-ok");',
  );
  const imported = await exec(process.execPath, [runtimeCheck], { cwd: workspace, env });
  assert.match(imported.stdout, /tui-runtime-ok/);

  terminal = pty.spawn(process.execPath, [runner], { cwd: workspace, env, cols: 110, rows: 32 });
  let screen = "";
  let terminalExit;
  terminal.onData((data) => {
    screen += data;
  });
  const tuiExited = new Promise((done) =>
    terminal.onExit((event) => {
      terminalExit = event;
      done(event);
    }),
  );
  const diagnostic = () => stripVTControlCharacters(screen).replace(/\s+/g, " ").slice(-2000);
  await until(
    () => {
      if (
        terminalExit ||
        /SQLite migration initialization failed|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/.test(
          screen,
        )
      ) {
        throw new Error(`TUI 启动失败：${diagnostic()}`);
      }
      return /ZCode/.test(screen) && /(?:登录|\/login|输入提示词|Type a prompt)/i.test(screen);
    },
    "TUI initialized render",
    diagnostic,
  );
  assert.ok((await stat(join(home, ".zcode/cli/db/db.sqlite"))).size > 0);
  // 终端行规程可能截获按键。这里验收进程能被信号终止，不把它当作键盘退出测试。
  process.kill(terminal.pid, "SIGTERM");
  const tuiExit = await Promise.race([
    tuiExited,
    setTimeout(20_000).then(() => {
      throw new Error("TUI did not exit after SIGTERM (可能挂死)");
    }),
  ]);
  // Windows 的 TerminateProcess 不遵循 POSIX 的 128 + 信号号规则。
  if (process.platform === "win32") {
    assert.ok(
      typeof tuiExit.exitCode === "number" || tuiExit.signal !== undefined,
      `TUI 未被干净终止（exitCode=${String(tuiExit.exitCode)}, signal=${String(tuiExit.signal)}）\n${screen}`,
    );
    console.log(
      "tui exit code: SKIPPED the POSIX 143 assertion on win32 —— 该平台无 128+signal 语义；" +
        "「不挂死、无残留」仍由上面的超时与进程回收覆盖",
    );
  } else {
    assert.equal(tuiExit.exitCode, 143, screen);
  }
  terminal = undefined;

  let webOutput = "";
  const webToken = randomBytes(32).toString("hex");
  web = spawn(
    process.execPath,
    [runner, "--web", "--workspace", workspace, "--no-open", "--token", webToken],
    {
      cwd: workspace,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  web.stdout.on("data", (data) => {
    webOutput += data;
  });
  web.stderr.on("data", (data) => {
    webOutput += data;
  });
  let base;
  await until(
    () => {
      base = webOutput.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      return Boolean(base);
    },
    "Web URL",
    () => webOutput.replaceAll(webToken, "[redacted]"),
  );
  let info;
  await until(
    async () => {
      try {
        const response = await fetch(new URL("api/server-info?token=" + webToken, base), {
          signal: AbortSignal.timeout(1000),
        });
        if (!response.ok) return false;
        info = await response.json();
        return true;
      } catch {
        return false;
      }
    },
    "Web readiness",
    () => webOutput.replaceAll(webToken, "[redacted]"),
  );
  assert.equal(info.workspaces[0].path, workspace);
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

  console.log(
    JSON.stringify({
      version,
      platform: process.platform,
      arch: process.arch,
      tui: "native import, isolated session DB, initialized render, SIGTERM exit passed",
      web: "HTML, server-info, workspace, WebSocket, shutdown passed",
      security: "401 without token, 200 with token, non-loopback without token refused",
      isolated: true,
    }),
  );
} finally {
  terminal?.kill();
  web?.kill();
  // Windows 子进程退出后可能短暂持有原生模块，清理失败需报告路径，不覆盖首个错误。
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.warn(
      `[smoke] 临时目录清理失败（不影响本次判定）：${directory}\n        ${String(error)}`,
    );
  }
}

// Windows 的 ConPTY 句柄可能在子进程退出后仍留在事件循环中。
process.exit(0);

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
