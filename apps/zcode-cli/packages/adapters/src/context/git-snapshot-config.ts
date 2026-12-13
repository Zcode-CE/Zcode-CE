// Modified by ZCode: 快照子进程的固定配置与 PATH 策略独立于快照内容和动态 filter 规则。
import { posix, win32 } from "node:path";
import { splitWindowsPath } from "../exec/windows-executable.js";

const GIT_HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
] as const;

const GIT_CONTEXT_ENV = {
  GIT_ALLOW_PROTOCOL: "/",
  GIT_CONFIG_PARAMETERS: [
    "'alias.remote-none=version'",
    "'alias.remote-none.command=version'",
    "'alias.remote-/.command=version'",
    "'fetch.bundleURI='",
    "'help.autocorrect=0'",
  ].join(" "),
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_SSH_COMMAND: "false",
} as const;

// 继承来的这些变量会让 git 读另一个仓库、另一份配置；不分大小写去掉。
const INHERITED_GIT_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SHALLOW_FILE",
  "GIT_NAMESPACE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_REFERENCE_BACKEND",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG",
]);
const INHERITED_GIT_CONFIG_ENTRY = /^GIT_CONFIG_(KEY|VALUE)_\d+$/i;
const POSIX_NULL_DEVICE = "/dev/null";
const WINDOWS_NULL_DEVICE = "\\\\.\\NUL";

interface AutomaticGitConfig {
  /** 加在命令前的 `-c` 参数。 */
  args: readonly string[];
  /** 同一组配置的 GIT_CONFIG_COUNT / KEY / VALUE 镜像。 */
  env: Readonly<Record<string, string>>;
}

// 配置覆盖只与平台有关，每个平台只构建一次，不必每条命令重建两遍。
const automaticGitConfigs = new Map<NodeJS.Platform, AutomaticGitConfig>();

function automaticGitConfig(platform: NodeJS.Platform): AutomaticGitConfig {
  const cached = automaticGitConfigs.get(platform);
  if (cached) return cached;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["core.fsmonitor", ""],
    ["core.hooksPath", nullDevice(platform)],
    ["core.askPass", ""],
    ["protocol.ext.allow", "never"],
    ["submodule.recurse", "false"],
    ["log.showSignature", "false"],
    ["format.pretty", "medium"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ...GIT_HOOK_NAMES.map((hook) => [`hook.${hook}.enabled`, "false"] as const),
  ];
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  const config = { args: pairs.flatMap(([key, value]) => ["-c", `${key}=${value}`]), env };
  automaticGitConfigs.set(platform, config);
  return config;
}

function nullDevice(platform: NodeJS.Platform): string {
  return platform === "win32" ? WINDOWS_NULL_DEVICE : POSIX_NULL_DEVICE;
}

/** 自动 git 命令的完整参数：配置覆盖在前，命令在后。 */
export function automaticGitArgs(args: readonly string[]): string[] {
  return [...automaticGitConfig(process.platform).args, ...args];
}

/** 自动 git 命令的环境：去掉继承的仓库与配置选择变量，加上固定的安全变量和配置镜像。 */
export function automaticGitEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const mirrored = automaticGitConfig(platform).env;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase();
    // 大小写不同的同名变量也去掉，Windows 上它们是同一个变量。
    if (
      INHERITED_GIT_ENV.has(upper) ||
      INHERITED_GIT_CONFIG_ENTRY.test(key) ||
      Object.hasOwn(GIT_CONTEXT_ENV, upper)
    ) {
      continue;
    }
    env[key] = value;
  }
  Object.assign(env, GIT_CONTEXT_ENV, mirrored);
  env.GIT_PROXY_COMMAND = baseEnv.GIT_PROXY_COMMAND ?? "";
  // Windows 上变量名不分大小写；其他系统只处理名为 PATH 的变量。
  for (const key of Object.keys(env)) {
    const isPath = platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH";
    const value = env[key];
    if (isPath && value !== undefined) env[key] = absolutePathEntries(value, platform);
  }
  return env;
}

/**
 * PATH 只留绝对路径条目，git 不会从工作目录启动外部程序；一个都不剩时用空设备。
 * 修复原因：原来不分平台按 ":" 拆、只留 "/" 开头。桌面 host 在 Windows 上以大写 PATH 启动 Agent，
 * Windows 条目被全部丢掉，git 找不到 git-lfs 等外部程序，LFS 仓库的 status 失败，快照显示干净。
 */
function absolutePathEntries(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? win32 : posix;
  const entries = platform === "win32" ? splitWindowsPath(value) : value.split(posix.delimiter);
  const kept = entries.filter((entry) => isFullPathEntry(entry, platform));
  return kept.length > 0 ? kept.join(pathApi.delimiter) : nullDevice(platform);
}

/** 不依赖进程目录的 PATH 条目。Windows 只认盘符或 UNC 开头；`\dir` 按当前盘符解析，它的 root 只有一个字符。 */
export function isFullPathEntry(entry: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? win32.isAbsolute(entry) && win32.parse(entry).root.length > 1
    : posix.isAbsolute(entry);
}
