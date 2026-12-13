import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveNativeSearchPrebuiltPlan } from "../../../../../scripts/native-search-tools-config.mjs";
import { resolveSeaRuntimeToolPreparationPlan } from "./sea-runtime-tool-prepare.mjs";
import { readNativeSearchNotices } from "../../../../../scripts/third-party-notices.mjs";

export const seaRuntimeToolAssetPrefix = "zcode-runtime-tools/";
export const seaRuntimeToolManifestAssetKey = `${seaRuntimeToolAssetPrefix}manifest.json`;

export const collectSeaRuntimeToolAssets = async ({ root, stagingDirectory, target }) => {
  // rg 的版本按目标平台选择，清单与解包必须取同一份计划，不能用宿主或全局版本。
  const plan = resolveSeaRuntimeToolPreparationPlan({ root, target });
  const artifacts = plan.enabled ? resolveNativeSearchPrebuiltPlan(plan).artifacts : [];
  artifacts.sort((a, b) => a.toolId.localeCompare(b.toolId, "en"));
  const tools = [];
  const assets = {};

  await rm(stagingDirectory, {
    force: true,
    recursive: true,
  });

  for (const { toolId, binaryName, binaryPath: sourcePath, version } of artifacts) {
    const sourceStat = await readRequiredBinaryStat(sourcePath, target, toolId);
    const bytes = await readFile(sourcePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const assetKey = `${seaRuntimeToolAssetPrefix}${toolId}/${sha256}/${binaryName}`;

    assets[assetKey] = sourcePath;
    tools.push({
      binaryName,
      id: toolId,
      sha256,
      size: sourceStat.size,
      version,
    });
  }

  const manifest = {
    target,
    tools,
    version: 1,
  };
  const manifestPath = resolve(stagingDirectory, "manifest.json");
  await mkdir(stagingDirectory, {
    recursive: true,
  });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assets[seaRuntimeToolManifestAssetKey] = manifestPath;
  const legal = await readNativeSearchNotices(root);
  for (const [name, bytes] of [
    ["THIRD-PARTY-NOTICES.txt", legal.bytes],
    ["SOURCES.json", await readFile(resolve(root, "third-party/native-search/sources.json"))],
  ]) {
    const file = resolve(stagingDirectory, name);
    await writeFile(file, bytes);
    assets[`${seaRuntimeToolAssetPrefix}${name}`] = file;
  }

  return {
    assets,
    manifest,
  };
};

async function readRequiredBinaryStat(sourcePath, target, toolId) {
  try {
    const sourceStat = await stat(sourcePath);
    if (sourceStat.isFile()) return sourceStat;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  throw new Error(
    `Missing SEA runtime tool ${toolId} for ${target}: ${sourcePath}. ` +
      "Prepare the target runtime assets before building the SEA binary.",
  );
}
