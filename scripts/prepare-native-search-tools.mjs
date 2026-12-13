#!/usr/bin/env node

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import unzipper from "unzipper";
import {
  isNativeSearchBundleCurrent,
  writeNativeSearchBundleMeta,
} from "./native-search-tools-bundle-meta.mjs";
import { resolveNativeSearchPrebuiltPlan } from "./native-search-tools-config.mjs";
import { verifyNativeSearchBinaryTarget } from "./native-search-tools-verify.mjs";
import { runCommand } from "./spawn-command.mjs";
import { stageNativeSearchNotices } from "./third-party-notices.mjs";

async function verifyArchive({ archivePath, archiveSha256 }) {
  try {
    const expected = archiveSha256?.trim().toLowerCase();
    if (!expected || !/^[a-f0-9]{64}$/u.test(expected)) {
      throw new Error("missing prebuilt archive SHA-256");
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
    const actual = hash.digest("hex");
    if (actual !== expected) {
      throw new Error(`Archive SHA-256 mismatch: expected ${expected}, received ${actual}`);
    }
  } catch (error) {
    throw new Error(
      `Invalid local native search archive ${archivePath}: ${error.message}. Restore the repository dependency before packaging.`,
      { cause: error },
    );
  }
}

async function extractBinary({ archivePath, archiveExt, binaryName }, dir) {
  if (archiveExt === "zip") {
    // Windows PowerShell 的解压重载因运行时而异。只读取目标条目，不用归档路径写文件。
    const archive = await unzipper.Open.file(archivePath);
    const entry = archive.files.find(
      (item) => item.type === "File" && basename(item.path) === binaryName,
    );
    if (entry) {
      const target = join(dir, binaryName);
      await pipeline(entry.stream(), createWriteStream(target, { flags: "wx" }));
      return target;
    }
  } else {
    // tar 在 Windows 上可能把绝对路径里的盘符当作远程主机名。
    runCommand("tar", ["-xzf", basename(archivePath), "-C", dir.replaceAll("\\", "/")], {
      cwd: dirname(archivePath),
    });
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const entry = entries.find((item) => item.isFile() && item.name === binaryName);
    if (entry) return join(entry.parentPath, binaryName);
  }
  throw new Error(`Failed to locate ${binaryName} in ${archivePath}`);
}

export async function prepareNativeSearchTools({
  platform = process.env.ZCODE_TARGET_OS || process.platform,
  arch = process.env.ZCODE_TARGET_ARCH || process.arch,
  outputDir,
  dependenciesDir,
  prebuiltPlan,
} = {}) {
  const plan =
    prebuiltPlan ?? resolveNativeSearchPrebuiltPlan({ platform, arch, outputDir, dependenciesDir });
  console.log(`==> Preparing native search tools (${plan.platformKey}) -> ${plan.outputDir}`);

  // 即使命中缓存也要先校验全部归档，避免后一个归档损坏时已替换部分工具。
  for (const artifact of plan.artifacts) await verifyArchive(artifact);

  for (const artifact of plan.artifacts) {
    const { binaryPath, toolId, release } = artifact;
    if (isNativeSearchBundleCurrent(artifact, plan.platformKey)) {
      try {
        verifyNativeSearchBinaryTarget(binaryPath, plan);
        if (
          process.platform !== "win32" &&
          plan.platform !== "win32" &&
          ((await stat(binaryPath)).mode & 0o111) === 0
        ) {
          await chmod(binaryPath, 0o755);
        }
        console.log(`    [skip] ${toolId} ${release} 已存在`);
        continue;
      } catch (error) {
        console.log(`    [repair] ${toolId} 目标校验失败: ${error.message}`);
      }
    }

    console.log(`    [extract] ${artifact.archivePath}`);
    const parent = dirname(binaryPath);
    await mkdir(parent, { recursive: true });
    const dir = await mkdtemp(join(parent, ".extract-"));
    try {
      const extracted = await extractBinary(artifact, dir);
      verifyNativeSearchBinaryTarget(extracted, plan);
      if (plan.platform !== "win32") await chmod(extracted, 0o755);
      await rename(extracted, binaryPath);
      writeNativeSearchBundleMeta(artifact, plan.platformKey);
    } finally {
      // Windows 索引服务可能暂时持有句柄，清理失败不覆盖原始校验错误。
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(
        (error) => {
          console.warn(`[warn] 清理临时目录失败：${dir}: ${error.message}`);
        },
      );
    }
  }
  await stageNativeSearchNotices(plan);
  return plan;
}

function readOption(name) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    await prepareNativeSearchTools({
      platform: readOption("platform"),
      arch: readOption("arch"),
      outputDir: readOption("output-dir"),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  }
}
