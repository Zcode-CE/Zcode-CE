import { join, resolve } from "node:path";
import { resolveDesktopProductIdentity } from "./desktop-product-identity.mjs";
import keyring from "@napi-rs/keyring/package.json" with { type: "json" };
import {
  KEYRING_PACKAGE_NAME,
  keyringNativeFileName,
  keyringPlatformPackageName,
  resolveKeyringVariantSuffix,
} from "./keyring-package-assets.mjs";

const SUPPORTED_DESKTOP_PLATFORM_KEYS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];

/** 打包静态检查与启动冒烟必须指向同一份产物。macOS 主程序是小型启动器，不能靠体积猜。 */
export function resolvePackagedDesktopPaths(os, arch, env = process.env) {
  const distRoot = resolve(import.meta.dirname, "..", env.ZCODE_DESKTOP_DIST_DIR || "dist");
  const { productName, linuxExecutableName, flavor } = resolveDesktopProductIdentity(env);
  const platform = os === "mac" ? "darwin" : os === "win" ? "win32" : os;
  const targetPlatformKey = `${platform}-${arch}`;
  assertSupportedTargetPlatformKey(targetPlatformKey);

  const suffix = arch === "arm64" ? "-arm64" : "";
  const mac = platform === "darwin";
  const appDir = mac
    ? join(distRoot, `mac${suffix}`, `${productName}.app`)
    : join(distRoot, `${platform === "win32" ? "win" : "linux"}${suffix}-unpacked`);
  const resourcesDir = mac ? join(appDir, "Contents", "Resources") : join(appDir, "resources");
  const executable = mac
    ? join(appDir, "Contents", "MacOS", productName)
    : join(appDir, platform === "win32" ? `${productName}.exe` : linuxExecutableName);
  return { distRoot, appDir, resourcesDir, executable, flavor, targetPlatformKey };
}

function assertSupportedTargetPlatformKey(targetPlatformKey) {
  if (!SUPPORTED_DESKTOP_PLATFORM_KEYS.includes(targetPlatformKey)) {
    throw new Error(`不支持的桌面目标平台: ${targetPlatformKey}`);
  }
}

export function createDesktopNativePackagePrunePatterns(targetPlatformKey) {
  assertSupportedTargetPlatformKey(targetPlatformKey);

  return [
    // 构建机还可能装有 musl 等非桌面变体；裁剪与补齐依赖必须使用同一判定。
    ...Object.keys(keyring.optionalDependencies)
      .filter((name) => isRuntimeModuleOutsideTargetPlatform(name, targetPlatformKey))
      .map((name) => `!node_modules/${name}/**`),
    // Linux prebuild 会在 beforePack 复制进 node-pty；源平台包本身不属于桌面运行时。
    "!node_modules/@lydell/node-pty-*/**",
    // 桌面运行时统一使用目标 prebuild，禁止把安装机现场编译物或 ABI bin 缓存带进跨平台包。
    "!node_modules/node-pty/build/**",
    "!node_modules/node-pty/bin/**",
    ...SUPPORTED_DESKTOP_PLATFORM_KEYS.filter((key) => key !== targetPlatformKey).map(
      (key) => `!node_modules/node-pty/prebuilds/${key}/**`,
    ),
  ];
}

function normalizeAsarPath(path) {
  const normalized = path.trim().replaceAll("\\", "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

export function parseAsarListWithPackState(output) {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(pack|unpack)\s*:\s*(.+)$/.exec(line);
      if (!match) {
        throw new Error(`无法解析 asar pack state: ${line}`);
      }
      return { packState: match[1], path: normalizeAsarPath(match[2]) };
    });
}

function isNativeRuntimeFile(path, targetPlatformKey) {
  if (/\.(?:node|dll|dylib|exe)$/i.test(path)) return true;
  return path === `/node_modules/node-pty/prebuilds/${targetPlatformKey}/spawn-helper`;
}

export function findDesktopNativePackageViolations(entries, targetPlatformKey) {
  assertSupportedTargetPlatformKey(targetPlatformKey);
  const violations = [];
  const keyringVariantSuffix = resolveKeyringVariantSuffix(targetPlatformKey);
  const keyringVariantName = keyringPlatformPackageName(targetPlatformKey);
  const keyringMainRoot = `/node_modules/${KEYRING_PACKAGE_NAME}`;
  const nativeName = keyringNativeFileName(targetPlatformKey);
  let hasKeyringMain = false;
  let hasVariant = false;
  let hasNative = false;

  for (const entry of entries) {
    const { packState, path } = entry;

    if (path === keyringMainRoot || path.startsWith(`${keyringMainRoot}/`)) {
      hasKeyringMain = true;
    } else if (path.startsWith(`${keyringMainRoot}-`)) {
      const variant = path.slice(keyringMainRoot.length + 1).split("/", 1)[0];
      if (variant !== keyringVariantSuffix) {
        violations.push(
          `不应打包非目标平台的 keyring 原生变体（目标 ${keyringVariantSuffix}）: ${path}`,
        );
        continue;
      }
      hasVariant = true;
      hasNative ||= path.endsWith(`/${nativeName}`);
    }

    if (
      path === "/node_modules/@napi-rs/canvas" ||
      path.startsWith("/node_modules/@napi-rs/canvas/") ||
      path.startsWith("/node_modules/@napi-rs/canvas-")
    ) {
      violations.push(`不应打包 renderer 无需的 Canvas native: ${path}`);
      continue;
    }

    if (path.startsWith("/node_modules/@lydell/node-pty-")) {
      violations.push(`不应打包仅用于准备 prebuild 的平台源包: ${path}`);
      continue;
    }

    if (
      path.startsWith("/node_modules/node-pty/build/") ||
      path.startsWith("/node_modules/node-pty/bin/")
    ) {
      violations.push(`不应打包安装机生成的 node-pty 产物: ${path}`);
      continue;
    }

    const nodePtyPrebuildMatch = /^\/node_modules\/node-pty\/prebuilds\/([^/]+)/.exec(path);
    if (nodePtyPrebuildMatch && nodePtyPrebuildMatch[1] !== targetPlatformKey) {
      violations.push(`node-pty 包含非目标平台 prebuild: ${path}`);
      continue;
    }

    if (isNativeRuntimeFile(path, targetPlatformKey) && packState !== "unpack") {
      violations.push(`native 文件仍作为 packed payload 留在 app.asar: ${path}`);
    }
  }

  // 缺少入口、变体或二进制时，用户机器上会回退到文件密钥。
  if (!hasKeyringMain) {
    violations.push(
      `产物缺少系统凭据库原生模块 ${KEYRING_PACKAGE_NAME}（凭据 v2 将只能回退到私有文件）`,
    );
  } else if (!hasVariant) {
    violations.push(`产物缺少 keyring 目标平台变体 ${keyringVariantName}`);
  } else if (!hasNative) {
    violations.push(`产物缺少 keyring 目标平台原生二进制 ${keyringVariantName}/${nativeName}`);
  }

  return violations;
}

// 补齐运行时依赖时不能把已裁剪的非目标变体重新写回 asar。
export function isRuntimeModuleOutsideTargetPlatform(moduleName, targetPlatformKey) {
  const keyringVariantMatch = /^@napi-rs\/keyring-(.+)$/.exec(moduleName);
  if (!keyringVariantMatch) return false;
  return keyringVariantMatch[1] !== resolveKeyringVariantSuffix(targetPlatformKey);
}
