import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DEV_AGENT_ENTRY_RELATIVE = "apps/zcode-cli/packages/cli/dist/zcode.cjs";
const ZCODE_SOURCE_RESOLVER_URL = new URL("./support/zcodeSourceResolver.mjs", import.meta.url)
  .href;

// 隔离 seed 的 argv/cwd。CI 不预构建 CLI，子进程从源码加载适配器并返回实际启用的插件根目录。
function seedFromAssetRoot({ assetRoot, storageRoot, workspace }) {
  const probePath = join(workspace, "seed-probe.mts");
  writeFileSync(
    probePath,
    [
      `import { mkdirSync } from "node:fs";`,
      `import { join, basename, dirname } from "node:path";`,
      `import { pathToFileURL } from "node:url";`,
      `const [assetRoot, storageRoot, workspace] = process.argv.slice(2);`,
      `process.argv[1] = join(assetRoot, "zcode.cjs");`,
      `process.chdir(workspace);`,
      `const fromCli = (file) => pathToFileURL(join(${JSON.stringify(repoRoot)}, "apps/zcode-cli/packages", file)).href;`,
      `const { resolveOfficialPluginRoots } = await import(fromCli("bootstrap/src/app/bundled-plugins.ts"));`,
      `mkdirSync(storageRoot, { recursive: true });`,
      `resolveOfficialPluginRoots({ storageRoot, env: {} });`,
      `const { loadBundledOfficialPluginRootsSync } = await import(fromCli("adapters/src/plugins/official-marketplace.ts"));`,
      `const roots = loadBundledOfficialPluginRootsSync(storageRoot);`,
      `console.log(JSON.stringify(Object.fromEntries(roots.map(root => [basename(dirname(root)), root]))));`,
    ].join("\n"),
  );
  const stdout = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      ZCODE_SOURCE_RESOLVER_URL,
      probePath,
      assetRoot,
      storageRoot,
      workspace,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return JSON.parse(stdout.trim().split("\n").pop()) as Record<string, string>;
}

test("dev staging puts the office bundles and the driver at the agent entry's directory", async () => {
  // 落点本身就是判据：必须是 cli/dist（agent 入口所在目录），而不是 bundled-agents/<key>/glm
  // —— 后者 dev 的候选基目录里根本没有，stage 了也读不到。
  const { resolveDevAgentAssetRoot, listDevPayloadPluginDirNames } =
    await import("../../desktop/scripts/dev-agent-payloads.mjs");
  assert.equal(
    resolveDevAgentAssetRoot({ repoRoot }),
    resolve(repoRoot, DEV_AGENT_ENTRY_RELATIVE, ".."),
  );
  // 清单从载荷模块派生，不是手写的第二份：改了 office 载荷表这里必须跟着变。
  assert.deepEqual(listDevPayloadPluginDirNames(), [
    "documents-plugin",
    "node-repl-host",
    "pdf-plugin",
    "presentations-plugin",
    "spreadsheets-plugin",
  ]);
});

test("dev-staged payloads survive the real seed and reach the runtime cache", async (t) => {
  const { stageDevAgentPayloads } = await import("../../desktop/scripts/dev-agent-payloads.mjs");
  const workRoot = mkdtempSync(join(tmpdir(), "zcode-dev-chain-payloads-"));
  const assetRoot = join(workRoot, "agent-entry");
  const storageRoot = join(workRoot, "本地 cache");
  const workspace = join(workRoot, "workspace");
  mkdirSync(workspace);

  try {
    await stageDevAgentPayloads({ repoRoot, assetRoot, log: () => {} });

    const cache = seedFromAssetRoot({ assetRoot, storageRoot, workspace });
    const cached = (name: string, file: string) => join(cache[name], "scripts", file);
    for (const [plugin, file] of [
      ["documents", "docx.cjs"],
      ["presentations", "pptxgenjs.cjs"],
      ["spreadsheets", "exceljs.cjs"],
    ]) {
      assert.ok(existsSync(cached(plugin, `office-node/${file}`)), `${plugin}: ${file}`);
    }

    // 普通 TTF 不接受集合面名，中文文件属性也不要求正文字体覆盖。
    const font = fileURLToPath(
      import.meta.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"),
    );
    const model = {
      info: { title: "文件标题", author: "作者" },
      footer: { enabled: false },
      blocks: [{ type: "paragraph", text: "Agent report" }],
    };
    writeFileSync(join(workspace, "model.json"), JSON.stringify(model));
    const runPdf = (script: string, ...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cached("pdf", script), ...args], {
          cwd: workspace,
          encoding: "utf8",
        }),
      );
    const pdf = runPdf(
      "pdf-build.mjs",
      "--in",
      "model.json",
      "--out",
      "report.pdf",
      "--font-file",
      font,
      "--bold-font-file",
      font,
    );
    assert.equal(pdf.verify.verdict, "pass");
    assert.equal(
      runPdf("check_pdf.mjs", "report.pdf", "--contains", "Agent report", "--count", "1").verdict,
      "pass",
    );

    // 即使 CI 没有构建 host，开发依赖也不能混入待分发的 node_modules。
    const devDependencyNames = ["@esbuild", "esbuild", "typescript", "undici-types"];
    const stagedHostModules = join(assetRoot, "packages", "node-repl-host", "node_modules");
    const stagedDevDeps = readdirSync(stagedHostModules).filter((name) =>
      devDependencyNames.includes(name),
    );
    assert.deepEqual(
      stagedDevDeps,
      [],
      `源树 devDeps 被 stage 进了载荷树：${stagedDevDeps.join(", ")}`,
    );

    // 保留 seed marker 模拟用户缓存丢了单个脚本：能从源修复时自动恢复。
    const checker = cached("documents", "check_office.mjs");
    rmSync(checker);
    const repaired = seedFromAssetRoot({ assetRoot, storageRoot, workspace });
    assert.ok(repaired.documents && existsSync(checker));

    // 源也不完整时，不让适配器借旧目录启动残缺插件。完整的当前缓存仍能使用。
    for (const [name, file] of [
      ["documents", "office-node/docx.cjs"],
      ["presentations", "lib/office-xml-tree.mjs"],
      ["spreadsheets", "office-capabilities.mjs"],
      ["pdf", "lib/pdf-text.mjs"],
    ]) {
      rmSync(join(assetRoot, "packages", `${name}-plugin`, "scripts", file));
      if (name !== "presentations") rmSync(cached(name, file));
    }
    const partial = seedFromAssetRoot({ assetRoot, storageRoot, workspace });
    assert.ok(partial.presentations);
    for (const name of ["documents", "spreadsheets", "pdf"]) assert.equal(partial[name], undefined);
    rmSync(cached("presentations", "lib/office-xml-tree.mjs"));
    assert.equal(seedFromAssetRoot({ assetRoot, storageRoot, workspace }).presentations, undefined);

    // 没有构建 host 时 seed 按契约不启用它；构建过则从实际缓存执行驱动。
    const hostBundle = join(repoRoot, "apps/zcode-cli/packages/node-repl-host/dist/mcp/server.js");
    const host = cache["node-repl-host"];
    if (!existsSync(hostBundle)) {
      assert.equal(host, undefined);
      t.diagnostic("node-repl-host 未构建，未执行 CUA 驱动");
      return;
    }
    assert.ok(host, "缓存缺少 node-repl-host");
    const modules = join(host, "node_modules");
    assert.deepEqual(
      readdirSync(modules).filter((name) => devDependencyNames.includes(name)),
      [],
    );
    assert.ok(existsSync(join(modules, "@trycua")));
    const module = await import(pathToFileURL(join(host, "dist", "mcp", "server.js")).href);
    const runtime = module.captureComputerUseRuntimeFromEnvironment({
      ZCODE_CUA_NODE_REPL_HOST: "1",
    });
    assert.ok(runtime, "无法从缓存加载 CUA 驱动");
    try {
      const result = await runtime.execute({
        toolName: "list_apps",
        arguments: {},
        context: { sessionId: "s", runtimeScope: "main", workspaceKey: "w" },
      });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
    } finally {
      await runtime.dispose();
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});
