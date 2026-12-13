import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  runXdgCommand,
  XDG_COMMAND_TIMEOUT_MS,
  type LinuxDesktopCommandRunner,
  type LinuxDeepLinkRegistrationLogger,
} from "./desktopLinuxXdg.js";

function installLinuxAppImageDesktopIcon(params: {
  dataDir: string;
  iconName: string;
  iconSourcePath: string;
  logger: LinuxDeepLinkRegistrationLogger;
  runCommand?: LinuxDesktopCommandRunner;
}): { iconFilePath: string; installed: boolean; changed: boolean } {
  const iconFilePath = join(
    params.dataDir,
    "icons",
    "hicolor",
    "512x512",
    "apps",
    `${params.iconName}.png`,
  );
  if (!existsSync(params.iconSourcePath)) {
    params.logger.warn("[deep-link] Linux AppImage 图标源文件不存在，跳过用户级图标安装", {
      iconSourcePath: params.iconSourcePath,
      iconFilePath,
    });
    return { iconFilePath, installed: false, changed: false };
  }

  // 用户主题可能把图标链接到另一应用，不能沿链接覆盖源文件。
  const existing = lstatSync(iconFilePath, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink > 1)) {
    return { iconFilePath, installed: false, changed: false };
  }
  if (existing && readFileSync(params.iconSourcePath).equals(readFileSync(iconFilePath))) {
    return { iconFilePath, installed: true, changed: false };
  }
  mkdirSync(dirname(iconFilePath), { recursive: true });
  copyFileSync(params.iconSourcePath, iconFilePath);

  const runCommand = params.runCommand ?? runXdgCommand;
  const cacheResult = runCommand("gtk-update-icon-cache", [
    "-f",
    "-t",
    join(params.dataDir, "icons", "hicolor"),
  ]);
  if (cacheResult.error) {
    params.logger.warn("[deep-link] gtk-update-icon-cache 不可用，已跳过", {
      iconFilePath,
      message: cacheResult.error.message,
    });
  } else if (cacheResult.signal === "SIGTERM") {
    params.logger.warn("[deep-link] Linux 用户级图标缓存刷新超时，已跳过", {
      iconFilePath,
      timeoutMs: XDG_COMMAND_TIMEOUT_MS,
    });
  } else if (cacheResult.status !== 0) {
    params.logger.warn("[deep-link] Linux 用户级图标缓存刷新失败", {
      iconFilePath,
      status: cacheResult.status,
      stderr: cacheResult.stderr?.trim(),
    });
  }

  return { iconFilePath, installed: true, changed: true };
}

export function installLinuxAppImageDesktopIconBestEffort(params: {
  dataDir: string;
  iconName: string;
  env?: { APPIMAGE?: string };
  iconSourcePath?: string;
  logger: LinuxDeepLinkRegistrationLogger;
  runCommand?: LinuxDesktopCommandRunner;
}): { iconFilePath: string; installed: boolean; changed: boolean } | null {
  if (!params.env?.APPIMAGE?.trim() || !params.iconSourcePath) {
    return null;
  }

  try {
    return installLinuxAppImageDesktopIcon({
      dataDir: params.dataDir,
      iconName: params.iconName,
      iconSourcePath: params.iconSourcePath,
      logger: params.logger,
      runCommand: params.runCommand,
    });
  } catch (error) {
    params.logger.warn("[deep-link] Linux AppImage 图标安装失败，已降级", {
      iconSourcePath: params.iconSourcePath,
      error,
    });
    return null;
  }
}
