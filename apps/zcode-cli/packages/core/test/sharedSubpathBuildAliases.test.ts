import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolveBuildAliases } from "../../cli/scripts/build.mjs";

// esbuild 按前缀改写别名。漏掉 Agent 使用的子路径会把它拼到 index.ts 后面，
// 即使 NodeNext 能按 exports 解析源码，打包仍会失败。
const here = dirname(fileURLToPath(import.meta.url));
// test/ → core/ → packages/ → zcode-cli/ → repo root
const repoRoot = resolve(here, "../../../../..");

/** 会进 agent bundle 的源码根（不含桌面端专属包）。 */
const AGENT_SOURCE_ROOTS = [
  "apps/zcode-cli/packages/cli/src",
  "apps/zcode-cli/packages/contracts/src",
  "apps/zcode-cli/packages/adapters/src",
  "apps/zcode-cli/packages/core/src",
  "apps/zcode-cli/packages/bootstrap/src",
  "apps/zcode-cli/packages/dynamic-workflow/src",
  "apps/zcode-cli/packages/dynamic-workflow-runtime/src",
  "apps/zcode-cli/packages/shared-types/src",
];

const SHARED_SUBPATH_IMPORT = /["']@zcode\/shared\/([a-zA-Z0-9/_.-]+)["']/g;

function collectSourceFiles(directory: string): string[] {
  const absolute = resolve(repoRoot, directory);
  const files: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const path = join(current, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      if (entry.endsWith(".ts") || entry.endsWith(".tsx")) files.push(path);
    }
  };
  walk(absolute);
  return files;
}

function collectImportedSharedSubpaths(): string[] {
  const subpaths = new Set<string>();
  for (const directory of AGENT_SOURCE_ROOTS) {
    for (const file of collectSourceFiles(directory)) {
      const content = readFileSync(file, "utf8");
      for (const match of content.matchAll(SHARED_SUBPATH_IMPORT)) {
        const subpath = match[1];
        // `@zcode/shared/...` 指向目录（如 zcode-protocol-v4/index）时也统一按首段登记；
        // 现有别名表按「包内路径」登记，因此保留完整子路径做精确比对。
        if (subpath) subpaths.add(subpath);
      }
    }
  }
  return [...subpaths].sort();
}

test("agent bundle 用到的每个 shared 子路径都登记了精确别名", () => {
  const aliases = resolveBuildAliases();
  const missing = collectImportedSharedSubpaths().filter(
    (subpath) => aliases[`@zcode/shared/${subpath}`] === undefined,
  );
  assert.deepEqual(
    missing,
    [],
    `未登记的 shared 子路径会让打包报 "Cannot read directory .../shared/src/index.ts": ${missing.join(", ")}`,
  );
});

test("每条 shared 子路径别名都指向真实文件，且不是整个包的总入口", () => {
  const aliases = resolveBuildAliases();
  // 注意不能简单地禁掉所有 `index.ts`：`@zcode/shared/zcode-protocol-v4` 本来就该指向
  // `src/zcode-protocol-v4/index.ts`（子目录自己的入口，合法）。
  const aggregateEntry = resolve(repoRoot, "packages/shared/src/index.ts");
  for (const subpath of collectImportedSharedSubpaths()) {
    const target = aliases[`@zcode/shared/${subpath}`];
    assert.ok(target, `missing alias for @zcode/shared/${subpath}`);
    assert.notEqual(
      resolve(target),
      aggregateEntry,
      `alias @zcode/shared/${subpath} must not point at the aggregate packages/shared/src/index.ts`,
    );
    assert.doesNotThrow(
      () => readFileSync(target, "utf8"),
      `alias @zcode/shared/${subpath} points at a missing file: ${target}`,
    );
  }
});

test("通用 @zcode/shared 条目排在所有子路径之后（顺序决定前缀改写结果）", () => {
  const keys = Object.keys(resolveBuildAliases());
  const genericIndex = keys.indexOf("@zcode/shared");
  assert.equal(genericIndex >= 0, true, "generic @zcode/shared alias must exist");
  for (const key of keys.filter((k) => k.startsWith("@zcode/shared/"))) {
    assert.ok(
      keys.indexOf(key) < genericIndex,
      `${key} must be declared before the generic "@zcode/shared" entry`,
    );
  }
});
