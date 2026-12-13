import { lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ZCODE_PRODUCT_FLAVOR } from "@zcode/shared";
import { resolveLinuxDesktopFileNameForFlavor } from "../../scripts/desktop-product-identity.mjs";
import { installLinuxAppImageDesktopIconBestEffort } from "./desktopLinuxAppImageIcon.js";
import {
  runXdgCommand,
  XDG_COMMAND_TIMEOUT_MS,
  type LinuxDesktopCommandRunner,
  type LinuxDeepLinkRegistrationLogger,
} from "./desktopLinuxXdg.js";

// 协议共用 zcode://，桌面条目和图标必须与各自安装包的身份一致。
const LINUX_DEEP_LINK_DESKTOP_FILE = resolveLinuxDesktopFileNameForFlavor(ZCODE_PRODUCT_FLAVOR);
const LINUX_DEEP_LINK_MIME_TYPE = "x-scheme-handler/zcode";

type LinuxDesktopEnv = {
  APPIMAGE?: string;
  XDG_DATA_HOME?: string;
  XDG_DATA_DIRS?: string;
};

interface RegisterLinuxDeepLinkProtocolOptions {
  executablePath: string;
  homeDir: string;
  productName: string;
  iconSourcePath?: string;
  env?: LinuxDesktopEnv;
  argv?: string[];
  logger: LinuxDeepLinkRegistrationLogger;
  registerElectronProtocolClient: () => void;
  runCommand?: LinuxDesktopCommandRunner;
  systemApplicationDirs?: string[];
  /** 桌面条目文件名（含 .desktop 后缀）。缺省按编译期产品身份取；显式传入只用于测试。 */
  desktopFileName?: string;
}

interface LinuxDeepLinkCommand {
  executablePath: string;
  args: string[];
}

const APPIMAGE_DEEP_LINK_ARG_NAMES = new Set([
  "--no-sandbox",
  "--disable-gpu",
  "--disable-software-rasterizer",
]);

const APPIMAGE_DEEP_LINK_ARG_PREFIXES = [
  "--use-gl=",
  "--use-angle=",
  "--disable-features=",
  "--enable-features=",
];

function resolveLinuxDeepLinkCommand(params: {
  env?: { APPIMAGE?: string };
  executablePath: string;
  argv?: string[];
}): LinuxDeepLinkCommand {
  const appImagePath = params.env?.APPIMAGE?.trim();
  if (!appImagePath) {
    return { executablePath: params.executablePath, args: [] };
  }

  return {
    executablePath: appImagePath,
    // AppImage 的 zcode:// 回调会由 xdg-open 按 .desktop Exec 二次启动。
    // 用户手动启动时附加的 sandbox/GPU 参数不会自动继承，二次启动可能在 Electron 初始化前崩溃。
    // 这里只持久化影响启动成败的 allowlist 参数，避免把 deep link URL、调试端口或工作区路径写死。
    args: resolveAppImageDeepLinkArgs(params.argv ?? []),
  };
}

function quoteDesktopExecPath(value: string): string {
  return `"${value.replace(/[\\"`$]/g, (match) => `\\${match}`)}"`;
}

function isAllowedAppImageDeepLinkArg(arg: string): boolean {
  return (
    APPIMAGE_DEEP_LINK_ARG_NAMES.has(arg) ||
    APPIMAGE_DEEP_LINK_ARG_PREFIXES.some((prefix) => arg.startsWith(prefix))
  );
}

function resolveAppImageDeepLinkArgs(argv: string[]): string[] {
  const args: string[] = [];
  const seen = new Set<string>();
  for (const arg of argv) {
    if (!isAllowedAppImageDeepLinkArg(arg) || seen.has(arg)) {
      continue;
    }
    seen.add(arg);
    args.push(arg);
  }
  return args;
}

function quoteDesktopExecToken(value: string): string {
  return quoteDesktopExecPath(value);
}

function formatDesktopExec(command: LinuxDeepLinkCommand): string {
  return [command.executablePath, ...command.args]
    .map(quoteDesktopExecToken)
    .concat("%U")
    .join(" ");
}

function createLinuxDeepLinkDesktopEntry(params: {
  executablePath: string;
  args?: string[];
  productName: string;
  iconName: string;
  ownershipMarker: string;
}): string {
  const { productName, iconName } = params;
  const command = {
    executablePath: params.executablePath,
    args: params.args ?? [],
  };
  return [
    "[Desktop Entry]",
    `Name=${productName}`,
    params.ownershipMarker,
    `Exec=${formatDesktopExec(command)}`,
    "Terminal=false",
    "Type=Application",
    `Icon=${iconName}`,
    "Categories=Development;",
    `MimeType=${LINUX_DEEP_LINK_MIME_TYPE};`,
    `StartupWMClass=${productName}`,
    "",
  ].join("\n");
}

function resolveLinuxUserDataDir(params: {
  env?: { XDG_DATA_HOME?: string };
  homeDir: string;
}): string {
  const xdgDataHome = params.env?.XDG_DATA_HOME?.trim();
  return xdgDataHome || join(params.homeDir, ".local", "share");
}

function resolveLinuxSystemApplicationDirs(env?: { XDG_DATA_DIRS?: string }): string[] {
  const raw = env?.XDG_DATA_DIRS?.trim();
  const entries = raw
    ? raw
        .split(":")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  // XDG 规范默认值为 /usr/local/share:/usr/share；全部为空的 XDG_DATA_DIRS 也回落默认值。
  const dataDirs = entries.length > 0 ? entries : ["/usr/local/share", "/usr/share"];
  return dataDirs.map((dir) => join(dir, "applications"));
}

function findSystemLevelDesktopEntryPath(
  systemApplicationDirs: string[],
  desktopFileName: string,
): string | undefined {
  for (const dir of systemApplicationDirs) {
    // 只找本应用身份名的系统级条目：官方 ZCode 的 zcode.desktop 属于另一个应用，
    // 既不构成遮蔽，也不会被下面的清理逻辑删除。
    const candidate = join(dir, desktopFileName);
    // 边界：目录或损坏的路径不应被当成有效系统级条目，否则纯 AppImage 用户
    // 的用户级注册会被病态路径误抑制。只有普通文件才参与遮蔽判断。
    try {
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 路径不存在或不可 stat（权限），跳过该候选目录。
    }
  }
  return undefined;
}

export function registerLinuxDeepLinkProtocol(options: RegisterLinuxDeepLinkProtocolOptions): void {
  const command = resolveLinuxDeepLinkCommand({
    env: options.env,
    executablePath: options.executablePath,
    argv: options.argv,
  });
  const dataDir = resolveLinuxUserDataDir({ env: options.env, homeDir: options.homeDir });
  const desktopFileName = options.desktopFileName ?? LINUX_DEEP_LINK_DESKTOP_FILE;
  const iconName = basename(desktopFileName, ".desktop");
  const applicationsDir = join(dataDir, "applications");
  const desktopFilePath = join(applicationsDir, desktopFileName);
  const ownershipMarker = `Comment=${options.productName} Desktop App`;
  let protocolRegistered = false;
  const runCommand = options.runCommand ?? runXdgCommand;

  const systemDesktopEntryPath = findSystemLevelDesktopEntryPath(
    options.systemApplicationDirs ?? resolveLinuxSystemApplicationDirs(options.env),
    desktopFileName,
  );

  try {
    // XDG 优先解析同名用户项。它既可能是自定义启动器，也可能链接到其他应用；
    // 若先注册再判断归属，即使不写文件，也可能把登录回调交给错误的程序。
    const userFile = lstatSync(desktopFilePath, { throwIfNoEntry: false });
    const previousEntry = userFile?.isFile() ? readFileSync(desktopFilePath, "utf8") : undefined;
    if (userFile && !previousEntry?.split("\n").some((line) => line.trim() === ownershipMarker)) {
      options.logger.warn("[deep-link] Linux 同名用户级桌面条目无法确认归属，保留并跳过协议注册", {
        desktopFilePath,
      });
      return;
    }

    let changed = false;
    if (systemDesktopEntryPath) {
      // 系统安装后，旧 AppImage 的自有用户项会持续遮蔽系统项，必须先清理再注册。
      if (userFile) {
        rmSync(desktopFilePath);
        options.logger.info("[deep-link] 已清理遗留的用户级桌面条目，恢复系统级条目", {
          desktopFilePath,
        });
      }
    } else {
      const desktopEntry = createLinuxDeepLinkDesktopEntry({
        ...command,
        productName: options.productName,
        iconName,
        ownershipMarker,
      });
      if (previousEntry !== desktopEntry) {
        if (!userFile) {
          mkdirSync(applicationsDir, { recursive: true });
        }
        writeFileSync(desktopFilePath, desktopEntry, { flag: userFile ? "w" : "wx" });
        changed = true;
      }
    }
    options.registerElectronProtocolClient();
    // AppImage 直跑不会像 deb 安装包一样稳定写入系统 desktop entry。
    // deep link 是 OAuth/支付/工作区打开的核心链路，必须先完成用户级协议处理器刷新；
    // 图标安装是可选增强，放到核心注册成功后独立降级，避免扩大登录回调失败域。
    const updateResult = runCommand("update-desktop-database", [applicationsDir]);
    const defaultResult = runCommand("xdg-mime", [
      "default",
      desktopFileName,
      LINUX_DEEP_LINK_MIME_TYPE,
    ]);

    if (defaultResult.status === 0) {
      protocolRegistered = true;
      const registeredFields = {
        desktopFileName,
        desktopFilePath,
        executablePath: command.executablePath,
        args: command.args,
        changed,
        systemDesktopEntryPath,
      };
      // 日志要如实说明 handler 由哪个条目提供：命中系统级条目时我们根本没写用户级文件，
      // 此时报"用户级协议注册成功"会让排障者去找一个不存在的文件 —— 本缺陷正是这样被掩盖的。
      if (systemDesktopEntryPath) {
        options.logger.info(
          "[deep-link] Linux 协议 handler 已指向系统级 desktop entry",
          registeredFields,
        );
      } else {
        options.logger.info("[deep-link] Linux 用户级协议注册成功", registeredFields);
      }
    } else {
      options.logger.warn("[deep-link] Linux 用户级协议注册失败", {
        desktopFileName,
        desktopFilePath,
        executablePath: command.executablePath,
        args: command.args,
        status: defaultResult.status,
        signal: defaultResult.signal,
        timeoutMs: defaultResult.signal === "SIGTERM" ? XDG_COMMAND_TIMEOUT_MS : undefined,
        error: defaultResult.error?.message,
        stderr: defaultResult.stderr?.trim(),
      });
    }

    if (updateResult.error) {
      options.logger.warn("[deep-link] update-desktop-database 不可用，已跳过", {
        desktopFilePath,
        message: updateResult.error.message,
      });
    } else if (updateResult.signal === "SIGTERM") {
      options.logger.warn("[deep-link] update-desktop-database 超时，已跳过", {
        desktopFilePath,
        timeoutMs: XDG_COMMAND_TIMEOUT_MS,
      });
    } else if (updateResult.status !== 0) {
      options.logger.warn("[deep-link] update-desktop-database 失败，已跳过", {
        desktopFilePath,
        status: updateResult.status,
        signal: updateResult.signal,
        stderr: updateResult.stderr?.trim(),
      });
    }
  } catch (error) {
    options.logger.warn("[deep-link] Linux 用户级协议注册异常", {
      desktopFileName,
      desktopFilePath,
      executablePath: command.executablePath,
      args: command.args,
      error,
    });
    return;
  }

  const iconInstallResult = systemDesktopEntryPath
    ? null
    : installLinuxAppImageDesktopIconBestEffort({
        dataDir,
        iconName,
        env: options.env,
        iconSourcePath: options.iconSourcePath,
        logger: options.logger,
        runCommand,
      });
  if (iconInstallResult) {
    options.logger.info("[deep-link] Linux AppImage 用户级图标安装完成", {
      protocolRegistered,
      iconFilePath: iconInstallResult.iconFilePath,
      iconInstalled: iconInstallResult.installed,
      iconChanged: iconInstallResult.changed,
    });
  }
}
