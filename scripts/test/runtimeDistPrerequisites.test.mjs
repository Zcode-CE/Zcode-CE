import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { test } from "node:test";

import { tuiRuntimeWorkspaceBuildProjects } from "../zcode-distribution/runtime-dist-prerequisites.mjs";

/**
 * TUI 运行时 workspace 包的 dist 前置：构建脚本必须自己覆盖，不能指望调用方先跑 typecheck。
 *
 * 为什么需要这条护栏（tag v3.14.3-ce.3 的 Release 流水线实测）：
 * build-zcode.mjs 的构建段只跑 `pnpm --filter "@zcode/cli..." build`，而 pnpm 会**静默跳过**
 * 依赖闭包里没有 build 脚本的 workspace 包；stageTuiRuntime 却对 TUI 运行时闭包里的每个
 * workspace 包要求 dist/index.js。@zcode/shared 正是这种包（scripts 只有 lint）⇒ 干净检出里
 * `node scripts/build-zcode.mjs --allow-placeholder-base-url` 直接报
 * `Missing @zcode/shared dist files`，且**配了 ZCODE_DIST_BASE_URL 的正常路径同样会红**
 * （headless server package job 从不跑 typecheck）。
 *
 * 这条断言防的是同一类缺陷再次发生：**新增一个无 build 脚本的 workspace 运行时包**时，
 * 它必须被显式补进 tuiRuntimeWorkspaceBuildProjects，而不是等下一次发版才发现。
 */

const repoRoot = resolve(import.meta.dirname, "../..");
// 与 sea-tui-assets.mjs 的 workspacePackageParentDirectories 同源：TUI 闭包会经由
// @zcode/contracts 依赖仓库根的 @zcode/shared，只扫 apps/zcode-cli 子 workspace 会漏掉它。
const workspaceManifests = [
  "apps/zcode-cli/packages/*/package.json",
  "apps/zcode-cli/tools/*/package.json",
  "packages/*/package.json",
];

async function readWorkspacePackages() {
  const packages = new Map();
  for await (const path of glob(workspaceManifests, { cwd: repoRoot })) {
    const source = await readFile(resolve(repoRoot, path), "utf8");
    const { name, dependencies, scripts } = JSON.parse(source);
    if (typeof name !== "string" || !name) continue;
    packages.set(name, { relativePath: dirname(path).split(sep).join("/"), dependencies, scripts });
  }
  return packages;
}

test("构建清单恰好覆盖 TUI 运行时闭包里所有没有 build 脚本的 workspace 包", async () => {
  const packages = await readWorkspacePackages();
  assert.ok(packages.has("@zcode/tui"), "未找到 @zcode/tui workspace 包");
  // Set 迭代会访问新加入的包；与 SEA 一样，只沿 dependencies 递归，不追 devDependencies。
  const closure = new Set(["@zcode/tui"]);
  const expected = new Set();
  for (const name of closure) {
    const { relativePath, dependencies, scripts } = packages.get(name);
    if (typeof scripts?.build !== "string") expected.add(relativePath);
    for (const dependency of Object.keys(dependencies ?? {})) {
      if (packages.has(dependency)) closure.add(dependency);
    }
  }

  assert.ok(closure.has("@zcode/shared"), "TUI 运行时闭包应包含 @zcode/shared");
  assert.equal(
    packages.get("@zcode/shared").scripts?.build,
    undefined,
    "@zcode/shared 现在有 build 脚本了：请重新核对 tuiRuntimeWorkspaceBuildProjects 是否还必要",
  );
  assert.deepEqual(
    new Set(tuiRuntimeWorkspaceBuildProjects),
    expected,
    "请在 runtime-dist-prerequisites.mjs 补齐缺少 dist 的工程，移除已退出闭包或已有 build 脚本的工程",
  );
});

test("build-zcode 的构建段确实消费了这份清单", async () => {
  const source = await readFile(resolve(repoRoot, "scripts/build-zcode.mjs"), "utf8");
  const body = source.match(/async function buildOutputs\([\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(body.length > 0, "未能从 build-zcode.mjs 中定位 buildOutputs");
  assert.ok(
    body.includes("tuiRuntimeWorkspaceBuildProjects"),
    "buildOutputs 没有消费 tuiRuntimeWorkspaceBuildProjects ⇒ 清单只是声明，构建仍然缺 dist",
  );
});
