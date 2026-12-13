#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 遵循包的工作目录；只收录无交互、无需外部服务的常规测试。
const TEST_PACKAGES = [
  "packages/shared",
  "apps/zcode-cli/packages/core",
  "apps/zcode-cli/packages/tui",
  "apps/zcode-cli/packages/adapters",
  "packages/services",
  "packages/ui",
  "apps/zcode-cli/packages/bootstrap",
  "apps/zcode-cli/packages/dynamic-workflow",
  "apps/zcode-cli/packages/dynamic-workflow-runtime",
  "apps/zcode-cli/packages/documents-plugin",
  "apps/zcode-cli/packages/spreadsheets-plugin",
  "apps/zcode-cli/packages/pdf-plugin",
  "packages/server",
  "packages/web",
  "packages/desktop",
  "apps/zcode-cli/packages/cli",
  "packages/zcode-server-cli",
  "scripts",
];
const TEST_FILE_SUFFIXES = [".test.ts", ".test.mjs"];

// CLI 包导出指向 dist，测试要解析当前源码，不能依赖旧构建产物。
const ZCODE_SOURCE_RESOLVER_URL = pathToFileURL(
  resolve(repoRoot, "packages/services/test/support/zcodeSourceResolver.mjs"),
).href;

const TEST_PACKAGE_GENERATORS = new Map([
  ["apps/zcode-cli/packages/dynamic-workflow", "scripts/generate-libs.mjs"],
]);

function generateTestPrerequisites() {
  for (const [packageDir, generator] of TEST_PACKAGE_GENERATORS) {
    const result = spawnSync(process.execPath, [generator], {
      cwd: join(repoRoot, packageDir),
      stdio: "inherit",
    });
    if (result.status !== 0) {
      console.error(
        `[test] ${packageDir}: 生成脚本 ${generator} 失败（exit ${result.status}）—— 测试依赖它，终止`,
      );
      process.exit(1);
    }
  }
}

function collectTests(packageDir) {
  const testDir = join(repoRoot, packageDir, "test");
  if (!existsSync(testDir)) return [];
  return readdirSync(testDir)
    .filter((name) => TEST_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix)))
    .map((name) => join("test", name));
}

let totalTests = 0;
let failedPackages = 0;

generateTestPrerequisites();

for (const packageDir of TEST_PACKAGES) {
  const files = collectTests(packageDir);
  if (files.length === 0) {
    console.log(`[test] ${packageDir}: 无测试文件，跳过`);
    continue;
  }
  console.log(`[test] ${packageDir}: ${files.length} 个测试文件`);
  // cwd 必须是包目录：ui 的 @/* 别名依赖 tsconfig paths，node 直跑不认。
  const nodeArgs = ["--import", "tsx"];
  if (packageDir.startsWith("apps/zcode-cli/")) {
    // 排在 tsx 之后：本钩子只做 specifier→源码路径，转译仍由 tsx 承担。
    nodeArgs.push("--import", ZCODE_SOURCE_RESOLVER_URL);
  }
  nodeArgs.push("--test", ...files);
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: join(repoRoot, packageDir),
    stdio: "inherit",
  });
  if (result.status !== 0) {
    failedPackages += 1;
  }
  totalTests += files.length;
}

console.log(`[test] 共 ${totalTests} 个测试文件，${failedPackages} 个包失败`);
process.exit(failedPackages === 0 ? 0 : 1);
