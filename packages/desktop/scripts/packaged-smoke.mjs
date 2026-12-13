#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { extractFile } from "@electron/asar";
import { resolveNativeSearchBuildPlan } from "../../../scripts/native-search-tools-config.mjs";
import { verifyNativeSearchBinaryTarget } from "../../../scripts/native-search-tools-verify.mjs";
import desktop from "../package.json" with { type: "json" };
import { collectBuildMetadata } from "./build-metadata.mjs";
import { resolvePackagedDesktopPaths } from "./desktop-native-package-policy.mjs";

const exec = promisify(execFile);
const startup = resolve(import.meta.dirname, "../../../scripts/desktop-startup-smoke.mjs");
const nativeProbe = join(import.meta.dirname, "packaged-native-probe.mjs");

function isHostedRunner(env) {
  return env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted";
}

export function assertSmokeRunner({ os, arch, isolatedAccount }, runner = process) {
  const packaged = resolvePackagedDesktopPaths(os, arch, runner.env);
  const host = `${runner.platform}-${runner.arch}`;
  if (host !== packaged.targetPlatformKey) {
    throw new Error(`目标 ${packaged.targetPlatformKey} 必须在同架构系统运行，当前为 ${host}`);
  }
  if (runner.platform === "win32" && runner.env.PROCESSOR_ARCHITEW6432) {
    throw new Error("Windows 验收需要原生架构，不能使用转译进程");
  }
  if (!isHostedRunner(runner.env) && !isolatedAccount) {
    throw new Error("请在一次性系统账户执行并指定 --isolated-account，不要使用日常账户");
  }
  if (runner.platform === "linux" && !runner.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Linux 完整冒烟需要独立 D-Bus 会话和已解锁的 Secret Service");
  }
  return packaged;
}

export function assertPackagedBuild(manifest, metadata, { version, commit, flavor }) {
  if (manifest.version !== version || metadata.appVersion !== version) {
    throw new Error(`包内版本 ${manifest.version}/${metadata.appVersion} 与源码 ${version} 不符`);
  }
  if (
    !/^[a-f0-9]{8,40}$/u.test(metadata.buildCommitId) ||
    !commit.startsWith(metadata.buildCommitId)
  ) {
    throw new Error(`包内提交 ${metadata.buildCommitId} 与候选提交 ${commit} 不符`);
  }
  if (manifest.zcodeProductFlavor !== flavor) throw new Error(`包内产品身份不是 ${flavor}`);
}

export function createSmokeEnvironment(home, source = process.env) {
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    ZCODE_DESKTOP_APPLICATION_NAME: `ZCode Smoke ${randomUUID()}`,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
  };
  for (const key of [
    "PATH",
    "SystemRoot",
    "ComSpec",
    "WINDIR",
    "LANG",
    "LC_ALL",
    "DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
  ]) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

async function checkSearch(resourcesDir, cwd, env) {
  const plan = resolveNativeSearchBuildPlan({ outputDir: join(resourcesDir, "tools") });
  const file = "search probe.txt";
  const marker = randomUUID();
  const line = `probe:${marker}`;
  await writeFile(join(cwd, file), `ignored\n${line}\n`);
  for (const tool of plan.runtimeToolIds) {
    const binary = plan.binaries[tool];
    if (relative(binary, await realpath(binary))) throw new Error(`${tool} 不是随包文件`);
    verifyNativeSearchBinaryTarget(binary, plan);
    const args =
      tool === "bfs" ? [".", "-name", file, "-print"] : ["-P", `(?<=probe:)${marker}`, file];
    const { stdout } = await exec(binary, args, { cwd, env, timeout: 10_000 });
    if (stdout.trim() !== (tool === "bfs" ? `./${file}` : line)) {
      throw new Error(`${tool} 搜索结果不符`);
    }
    console.log(`[desktop] ${tool} 命中测试文件`);
  }
}

async function runNativeProbe(packaged, cwd, env, operation, credentials) {
  const run = exec(packaged.executable, [nativeProbe], {
    cwd,
    env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  // 子进程连入口都没能启动时 stdin 可能先断开。等退出后再开始清理，避免写删并发。
  let inputFailed = false;
  run.child.stdin.on("error", () => {
    inputFailed = true;
  });
  run.child.stdin.end(
    JSON.stringify({
      operation,
      resourcesDir: packaged.resourcesDir,
      target: packaged.targetPlatformKey,
      electron: desktop.devDependencies.electron,
      ...credentials,
    }),
  );
  let result;
  try {
    result = await run;
  } catch (error) {
    const reason = error.stdout?.startsWith("error:")
      ? error.stdout.slice(6)
      : error.killed
        ? "超时"
        : `进程异常退出 ${error.code ?? error.signal}`;
    throw new Error(`原生探测 ${operation} 失败：${reason}`);
  }
  if (inputFailed || result.stdout !== "ok") {
    throw new Error(`原生探测 ${operation} 缺少成功响应`);
  }
}

export async function verifyCredentialRoundTrip(probe) {
  const account = randomUUID();
  await probe("empty", { account });
  const secret = randomBytes(32).toString("base64url");
  let failure;
  try {
    await probe("write", { account, secret });
    await probe("read", { account, secret });
  } catch (error) {
    failure = error;
  }
  // 写进程可能在系统提交之后才超时；由父进程再开一份包内 Electron 删除并读空。
  try {
    await probe("remove", { account });
  } catch (error) {
    if (!failure) throw error;
    throw new AggregateError([failure, error], `${failure.message}；${error.message}`);
  }
  if (failure) throw failure;
}

async function verifyPackagedKeyring(packaged, cwd, env) {
  // macOS 按用户域查默认钥匙串。启动测试的空 HOME 没有登录钥匙串，凭据探测只使用一次性账户。
  const mac = process.platform === "darwin";
  const probeEnv = mac ? { ...env, HOME: process.env.HOME } : env;
  const probe = (operation, credentials) =>
    runNativeProbe(packaged, cwd, probeEnv, operation, credentials);
  if (!mac || !isHostedRunner(process.env)) return verifyCredentialRoundTrip(probe);

  // 仅托管 runner 可以切换默认钥匙串；不依赖镜像的登录钥匙串已解锁。
  const keychain = join(env.HOME, "smoke.keychain-db");
  const password = randomBytes(32).toString("hex");
  async function security(command, ...args) {
    try {
      await exec("/usr/bin/security", [command, ...args, keychain], {
        env: probeEnv,
        timeout: 10_000,
      });
    } catch {
      // execFile 的异常含完整参数，不能把临时口令带入 CI 日志。
      throw new Error(`测试钥匙串 ${command} 失败`);
    }
  }
  await security("create-keychain", "-p", password);
  try {
    await security("default-keychain", "-d", "user", "-s");
    await security("unlock-keychain", "-p", password);
    await verifyCredentialRoundTrip(probe);
  } finally {
    await security("delete-keychain");
  }
}

async function smokeDesktopPackage(packaged) {
  const home = await mkdtemp(join(tmpdir(), "zcode-packaged-smoke-"));
  try {
    const env = createSmokeEnvironment(home);
    const cwd = join(home, "workspace");
    await mkdir(cwd);
    const { stdout } = await exec(
      process.execPath,
      [
        startup,
        "--app-dir",
        packaged.appDir,
        "--executable",
        packaged.executable,
        "--data-dir",
        home,
      ],
      { cwd, env, timeout: 75_000 },
    );
    process.stdout.write(stdout);
    await checkSearch(packaged.resourcesDir, cwd, env);
    await runNativeProbe(packaged, cwd, env, "pty");
    console.log("[desktop] 包内终端输入、输出与退出正常");
    // Ctrl+C 可能同时终止写进程；父进程仍需启动删除进程并回收临时目录。
    let interrupted = false;
    const onSignal = () => {
      interrupted = true;
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      await verifyPackagedKeyring(packaged, cwd, env);
      if (interrupted) throw new Error("系统密钥库验收被中断");
    } finally {
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
    }
    console.log("[desktop] 系统密钥库 Host 写入、Agent 读回和删除验证正常");
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      os: { type: "string" },
      arch: { type: "string" },
      "isolated-account": { type: "boolean" },
    },
  });
  const { os, arch } = values;
  if (!os || !arch) throw new Error("需要 --os win|mac|linux --arch x64|arm64");
  const packaged = assertSmokeRunner({ os, arch, isolatedAccount: values["isolated-account"] });
  if (process.platform === "darwin" && arch === "x64") {
    // 在 Apple Silicon 上转译的 Node 也报告 x64，不是 Intel 实机证据。
    const { stdout } = await exec("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"]);
    if (stdout.trim() === "1") throw new Error("macOS x64 验收需要原生 Intel runner");
  }
  const archive = join(packaged.resourcesDir, "app.asar");
  const manifest = JSON.parse(extractFile(archive, "package.json"));
  const metadata = JSON.parse(extractFile(archive, join("out", "metadata", "build-meta.json")));
  const current = collectBuildMetadata();
  assertPackagedBuild(manifest, metadata, {
    version: current.appVersion,
    commit: process.env.GITHUB_SHA ?? current.buildCommitId,
    flavor: packaged.flavor,
  });
  console.log(
    `[desktop] ${packaged.targetPlatformKey} ${manifest.version} ${metadata.buildCommitId}`,
  );
  await smokeDesktopPackage(packaged);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`[desktop] FAIL: ${error.message}`);
    process.exitCode = 1;
  });
}
