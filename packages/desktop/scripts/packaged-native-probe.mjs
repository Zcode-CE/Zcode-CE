// 由目标包自己的 Electron 以 ELECTRON_RUN_AS_NODE 启动。不要从脚本目录 import 原生依赖。
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { json } from "node:stream/consumers";
import {
  KEYRING_PACKAGE_NAME,
  keyringNativeFileName,
  keyringPlatformPackageName,
} from "./keyring-package-assets.mjs";

class ProbeFailure extends Error {}

export function requirePackagedModule(root, entry, name) {
  const load = createRequire(entry);
  const path = load.resolve(name);
  // dist 目录位于工作区里面。只要准许向上回溯，包内缺依赖也会在 CI 上成功。
  if (!path.startsWith(join(root, "node_modules", name) + sep)) {
    throw new ProbeFailure(`${name} 解析到了包外`);
  }
  return { binding: load(name), cache: load.cache };
}

async function checkNativeBinding(cache, root, modulePath) {
  // Electron 的 require.cache 记录 asar 虚拟路径，而动态库必须来自 unpacked 目录。
  const physical = root.endsWith(".asar") ? `${root}.unpacked` : root;
  const file = join(physical, "node_modules", modulePath);
  if (!cache[join(root, "node_modules", modulePath)] || relative(file, await realpath(file))) {
    throw new ProbeFailure("未从包内目标目录加载原生模块");
  }
}

async function checkTerminal(root, entry, target) {
  const { binding, cache } = requirePackagedModule(root, entry, "node-pty");
  const windows = process.platform === "win32";
  const marker = randomUUID();
  const terminal = binding.spawn(
    windows ? process.env.ComSpec : "/bin/sh",
    windows ? ["/d", "/q"] : [],
    {
      cwd: process.cwd(),
      env: { ...process.env, ZCODE_SMOKE_ECHO: marker },
      cols: 120,
      rows: 24,
    },
  );
  let output = "";
  let exited = false;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    terminal.kill();
  }, 10_000);
  try {
    terminal.onData((data) => {
      output = (output + data).slice(-4096);
    });
    const result = new Promise((done) => terminal.onExit(done));
    // 输入不含随机值本身，PTY 行回显不会误命中。
    terminal.write(
      windows ? "echo %ZCODE_SMOKE_ECHO%\rexit 0\r" : 'echo "$ZCODE_SMOKE_ECHO"\rexit 0\r',
    );
    await checkNativeBinding(
      cache,
      root,
      join("node-pty", "prebuilds", target, windows ? "conpty.node" : "pty.node"),
    );
    const { exitCode, signal } = await result;
    exited = true;
    if (timedOut) throw new ProbeFailure("终端交互超时");
    if (exitCode !== 0 || signal || !output.includes(marker)) {
      throw new ProbeFailure("终端未返回正确输出或未正常退出");
    }
  } finally {
    clearTimeout(timeout);
    if (!exited) terminal.kill();
  }
}

async function probe({ operation, target, electron, resourcesDir, account, secret }) {
  if (
    process.versions.electron !== electron ||
    `${process.platform}-${process.arch}` !== target ||
    relative(process.resourcesPath, resourcesDir)
  ) {
    throw new ProbeFailure("Electron 版本、目标架构或资源目录不符");
  }
  const agent = operation === "read";
  const root = join(resourcesDir, agent ? "glm" : "app.asar");
  const entry = join(root, agent ? "zcode.cjs" : "out/host/index.js");
  const info = await stat(entry);
  if (!info.isFile() || !info.size) throw new ProbeFailure("缺少包内入口");
  if (operation === "pty") return checkTerminal(root, entry, target);

  const { binding, cache } = requirePackagedModule(root, entry, KEYRING_PACKAGE_NAME);
  await checkNativeBinding(
    cache,
    root,
    join(keyringPlatformPackageName(target), keyringNativeFileName(target)),
  );
  const keyring = new binding.AsyncEntry("ZCode CE desktop package smoke", account, {
    linux: { store: "secret-service" },
  });
  switch (operation) {
    case "empty":
      if ((await keyring.getPassword()) !== null) throw new ProbeFailure("测试账户已有条目");
      break;
    case "write":
      await keyring.setPassword(secret);
      break;
    case "read":
      if ((await keyring.getPassword()) !== secret) throw new ProbeFailure("Agent 读回值不匹配");
      break;
    case "remove": {
      const deleted = await keyring.deleteCredential();
      if ((await keyring.getPassword()) !== null || !deleted) {
        throw new ProbeFailure("未确认删除测试条目");
      }
      break;
    }
    default:
      throw new ProbeFailure("未知探测操作");
  }
}

if (import.meta.main) {
  try {
    const options = await json(process.stdin);
    await probe(options);
    // Windows ConPTY 的后台句柄可能在终端退出后继续存活。
    process.stdout.write("ok", () => process.exit(0));
  } catch (error) {
    // 原生错误可能含账户信息，不能把错误对象或输入原样传出。
    const reason =
      error instanceof ProbeFailure
        ? error.message
        : ["MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ENOENT"].includes(error.code)
          ? `加载包内原生模块失败：${error.code}`
          : "调用包内原生模块失败";
    process.stdout.write(`error:${reason}`, () => process.exit(1));
  }
}
