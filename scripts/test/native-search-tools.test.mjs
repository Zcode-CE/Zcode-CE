import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { collectSeaRuntimeToolAssets } from "../../apps/zcode-cli/packages/cli/scripts/sea-runtime-tool-assets.mjs";
import { resolveSeaRuntimeToolPreparationPlan } from "../../apps/zcode-cli/packages/cli/scripts/sea-runtime-tool-prepare.mjs";
import {
  verifyBuiltNativeSearchTools,
  verifyNativeSearchBinaryTarget,
} from "../native-search-tools-verify.mjs";
import { prepareNativeSearchTools } from "../prepare-native-search-tools.mjs";
import { readNativeSearchNotices } from "../third-party-notices.mjs";

const repo = resolve(import.meta.dirname, "../..");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

for (const arch of ["x64", "arm64"]) {
  const target = `win-${arch}`;
  test(`${target}: Windows rg.exe、工具链通知和 SEA 清单对应同一份归档`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "native-search-"));
    t.after(() => rm(root, { force: true, recursive: true }));
    await symlink(join(repo, "third-party"), join(root, "third-party"), "junction");
    const options = resolveSeaRuntimeToolPreparationPlan({ root, target });
    const plan = await prepareNativeSearchTools(options);
    const binary = await readFile(plan.rgPath);
    const { inventory, bytes } = await readNativeSearchNotices(repo, { verify: true });
    const archive = inventory.archives.find(
      (a) => a.platform === plan.platformKey && a.toolId === "ripgrep",
    );
    assert.equal(sha256(binary), archive.binarySha256);
    const otherArch = arch === "arm64" ? "x64" : "arm64";
    assert.throws(
      () => verifyNativeSearchBinaryTarget(plan.rgPath, { platform: "win32", arch: otherArch }),
      /PE machine/,
    );
    verifyBuiltNativeSearchTools(plan);
    const rust = inventory.components.find(
      (c) => c.id === "rust-standard-library" && binary.includes(`/rustc/${c.version}`),
    );
    assert.ok(rust?.notices.some((n) => n.member.endsWith("/COPYRIGHT-library.html")));
    assert.ok(binary.includes(archive.pcre2VersionStrings[0]));
    const pcre2 = inventory.components.find(
      (c) => c.id === "pcre2" && c.version === archive.pcre2VersionStrings[0].split(" ")[0],
    );
    assert.ok(pcre2?.notices.length);
    const dir = dirname(plan.rgPath);
    const staged = JSON.parse(await readFile(join(dir, "SOURCES.json"), "utf8"));
    assert.equal(staged.binary.sourceArchiveSha256, archive.sha256);
    assert.equal(staged.binary.version, archive.version);
    assert.equal(staged.binary.sha256, archive.binarySha256);
    assert.ok(bytes.includes(`rust-standard-library ${rust.version}`));
    assert.ok(bytes.includes(`pcre2 ${pcre2.version}`));
    assert.ok(bytes.equals(await readFile(join(dir, "THIRD-PARTY-NOTICES.txt"))));

    const { assets, manifest } = await collectSeaRuntimeToolAssets({
      root,
      target,
      stagingDirectory: join(root, "sea"),
    });
    const tool = manifest.tools.find((entry) => entry.id === "ripgrep");
    assert.equal(tool.version, archive.version);
    assert.equal(tool.sha256, archive.binarySha256);
    assert.equal(assets[`zcode-runtime-tools/ripgrep/${tool.sha256}/rg.exe`], plan.rgPath);
    assert.ok(bytes.equals(await readFile(assets["zcode-runtime-tools/THIRD-PARTY-NOTICES.txt"])));

    // 缓存存在时仍应拦下另一架构的 ZIP，不能靠已解包的二进制掩盖输入错误。
    const other = inventory.archives.find(
      (a) => a.platform === `win32-${otherArch}` && a.toolId === "ripgrep",
    );
    const rg = plan.artifacts.find((a) => a.toolId === "ripgrep");
    rg.archivePath = join(repo, "apps/zcode-cli/dependencies/native-search", other.archive);
    await assert.rejects(
      prepareNativeSearchTools({ prebuiltPlan: plan }),
      /Archive SHA-256 mismatch/,
    );

    await t.test(
      "原生 rg 的标准输入、PCRE2、JSON 与忽略规则",
      { skip: process.platform !== "win32" || process.arch !== arch },
      () => checkWindowsSearch(root, plan.rgPath),
    );
  });
}

async function checkWindowsSearch(cwd, binary) {
  const run = (args, input) =>
    execFileSync(binary, ["--no-config", ...args], { cwd, encoding: "utf8", input, timeout: 5000 });
  const json = run(["--pcre2", "--json", "(?<=key=)42", "-"], "key=42\n");
  const match = json
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((v) => v.type === "match");
  assert.equal(match.data.submatches[0].match.text, "42");
  await writeFile(join(cwd, ".ignore"), "ignored.txt\n");
  await writeFile(join(cwd, "ignored.txt"), "hidden");
  await writeFile(join(cwd, "visible.txt"), "visible");
  // 正向 -g 会覆盖忽略规则，默认搜索必须只看到未忽略的文件。
  const files = ["--files", "--max-depth", "1", "--no-ignore-parent", "--sort", "path"];
  assert.equal(run(files).trim(), "visible.txt");
  const all = run([...files, "--no-ignore"]);
  assert.deepEqual(all.trim().split(/\r?\n/u), ["ignored.txt", "visible.txt"]);
}
