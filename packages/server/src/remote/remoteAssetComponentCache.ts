import { createHash, type Hash } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { DeployLoggers } from "@zcode/server/remote/deployShared.js";
import { extractTarGzArchive } from "@zcode/server/remote/localTarGz.js";
import {
  commitReadyComponent,
  findMissingReadyComponentPaths,
  isDirectoryPath,
  isReadyComponentDir,
  isReadyReleaseDir,
  materializeDirectoryContents,
  resolvePathWithinBase,
  withComponentStagingDir,
} from "@zcode/server/remote/remoteAssetCacheStorage.js";
import { buildComponentArtifactUrlCandidates } from "@zcode/server/remote/remoteAssetCdn.js";
import { downloadRemoteComponentArchive } from "@zcode/server/remote/remoteAssetDownload.js";
import {
  extractContentHashPrefixFromComponentVersion,
  resolveComponentCacheRootDir,
  resolveRemoteAssetComponentCacheVersion,
  usesRemoteAssetContentAddressedCacheIdentity,
  type RemoteAssetManifestComponent,
  type RemoteAssetSource,
} from "@zcode/server/remote/remoteAssetManifest.js";

export function resolveComponentCacheDir(
  remoteCacheDir: string,
  component: RemoteAssetManifestComponent,
  platformArch: string,
): string {
  return join(
    resolveComponentCacheRootDir(remoteCacheDir, component, platformArch),
    usesRemoteAssetContentAddressedCacheIdentity(component.id)
      ? component.sha256
      : resolveRemoteAssetComponentCacheVersion(component.version),
  );
}

export async function populateComponentCache(
  source: RemoteAssetSource,
  releaseBaseCandidates: string[],
  component: RemoteAssetManifestComponent,
  componentDir: string,
  requiredRelativePaths: readonly string[],
  loggers: DeployLoggers,
  forceRefresh: boolean,
): Promise<string> {
  if (forceRefresh) {
    loggers.logWarn(
      `[remote-assets] forced component refresh: component=${component.id} path=${componentDir}`,
    );
  }
  const initialMissingPaths = await findMissingReadyComponentPaths(
    componentDir,
    requiredRelativePaths,
  );
  if (!forceRefresh && initialMissingPaths) {
    if (initialMissingPaths.length === 0) {
      return componentDir;
    }
    loggers.logWarn(
      `[remote-assets] local component cache incomplete: component=${component.id} missing=${initialMissingPaths.join(",")}; redownloading`,
    );
    await rm(componentDir, { recursive: true, force: true });
  }

  // 旧组件缓存优先于旧发布目录；迁入后仍须逐次核对本次部署所需文件。
  if (!forceRefresh && !usesRemoteAssetContentAddressedCacheIdentity(component.id)) {
    for (const migrate of [tryMigrateHashVersionCache, tryMigrateLegacyRelease]) {
      if (!(await migrate(source, component, componentDir, loggers))) {
        continue;
      }
      const missing = await findMissingReadyComponentPaths(componentDir, requiredRelativePaths);
      if (missing?.length === 0) {
        return componentDir;
      }
      loggers.logWarn(
        `[remote-assets] migrated local component cache incomplete: component=${component.id} missing=${(missing ?? []).join(",")}; redownloading`,
      );
      await rm(componentDir, { recursive: true, force: true });
    }
  }

  const candidates = buildComponentArtifactUrlCandidates(
    releaseBaseCandidates,
    component.artifactPath,
    source.version,
  );
  await withComponentStagingDir(
    source.remoteCacheDir,
    `remote-component-${component.id}-${source.platformArch}-${component.version}`,
    "extract",
    async (extractRoot, stagingDir) => {
      const archivePath = join(stagingDir, "component.tar.gz");
      await downloadRemoteComponentArchive(
        candidates,
        component,
        archivePath,
        source.remoteAssetNetwork,
        loggers,
      );
      await extractTarGzArchive(archivePath, extractRoot);
      await commitReadyComponent(
        extractRoot,
        componentDir,
        `[remote-assets] extracted component archive is empty for ${component.id}@${component.version}`,
      );
    },
  );
  return componentDir;
}

async function tryMigrateHashVersionCache(
  source: RemoteAssetSource,
  component: RemoteAssetManifestComponent,
  componentDir: string,
  loggers: DeployLoggers,
): Promise<boolean> {
  const componentRootDir = resolveComponentCacheRootDir(
    source.remoteCacheDir,
    component,
    source.platformArch,
  );
  let entries: Dirent[];
  try {
    entries = await readdir(componentRootDir, { withFileTypes: true });
  } catch {
    return false;
  }

  const legacyVersionPrefix = `${resolveRemoteAssetComponentCacheVersion(component.version)}+`;
  const target = resolve(componentDir);
  let newest: { dir: string; version: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(legacyVersionPrefix)) {
      continue;
    }
    const dir = join(componentRootDir, entry.name);
    if (resolve(dir) === target || !(await isReadyComponentDir(dir))) {
      continue;
    }
    const { mtimeMs } = await stat(dir);
    if (!newest || mtimeMs > newest.mtimeMs) {
      newest = { dir, version: entry.name, mtimeMs };
    }
  }
  if (!newest) {
    return false;
  }

  await migrateComponentSourceDir(
    source,
    component,
    componentDir,
    newest.dir,
    `legacy component cache ${newest.version}`,
    loggers,
  );
  return true;
}

async function tryMigrateLegacyRelease(
  source: RemoteAssetSource,
  component: RemoteAssetManifestComponent,
  componentDir: string,
  loggers: DeployLoggers,
): Promise<boolean> {
  const expectedContentHashPrefix = extractContentHashPrefixFromComponentVersion(component.version);
  if (!expectedContentHashPrefix) {
    return false;
  }

  const releasesRootDir = join(source.remoteCacheDir, "releases");
  let releaseEntries: Dirent[];
  try {
    releaseEntries = await readdir(releasesRootDir, { withFileTypes: true });
  } catch {
    return false;
  }

  const legacyReleaseVersions = releaseEntries
    .filter((entry) => entry.isDirectory() && entry.name !== source.version)
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left));

  for (const legacyVersion of legacyReleaseVersions) {
    const legacyReleaseDir = join(releasesRootDir, legacyVersion, source.platformArch);
    if (!(await isReadyReleaseDir(legacyReleaseDir, source.platformArch))) {
      continue;
    }

    const legacyComponentSourceDir = resolvePathWithinBase(
      legacyReleaseDir,
      component.mount,
      `legacy component ${component.id} mount`,
    );
    if (!(await isDirectoryPath(legacyComponentSourceDir))) {
      continue;
    }

    let legacyContentHash: string;
    try {
      legacyContentHash = await computeDirectoryContentSha256(legacyComponentSourceDir);
    } catch (error) {
      loggers.logWarn(
        `[remote-assets] skip legacy component migration for ${component.id}@${component.version} from ${legacyVersion}: ${String(error)}`,
      );
      continue;
    }
    if (!legacyContentHash.startsWith(expectedContentHashPrefix)) {
      continue;
    }

    await migrateComponentSourceDir(
      source,
      component,
      componentDir,
      legacyComponentSourceDir,
      `legacy release ${legacyVersion}`,
      loggers,
    );
    return true;
  }

  return false;
}

async function migrateComponentSourceDir(
  source: RemoteAssetSource,
  component: RemoteAssetManifestComponent,
  componentDir: string,
  sourceDir: string,
  sourceLabel: string,
  loggers: DeployLoggers,
): Promise<void> {
  await withComponentStagingDir(
    source.remoteCacheDir,
    `remote-component-migrate-${component.id}-${source.platformArch}-${component.version}`,
    "component",
    async (staged) => {
      await materializeDirectoryContents(sourceDir, staged);
      await commitReadyComponent(
        staged,
        componentDir,
        `[remote-assets] migrated component source is empty for ${component.id}@${component.version}`,
      );
      loggers.log(
        `[remote-assets] migrated ${component.id}@${component.version} from ${sourceLabel}`,
      );
    },
  );
}

async function computeDirectoryContentSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  hash.update("root:dir\n");
  await hashDirectoryContent(hash, path);
  return hash.digest("hex");
}

async function hashDirectoryContent(hash: Hash, rootDir: string, relativeDir = ""): Promise<void> {
  const entries = (await readdir(rootDir, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  for (const entry of entries) {
    const entryPath = join(rootDir, entry.name);
    const entryRelativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      const dirStat = await stat(entryPath);
      hash.update(`dir:${entryRelativePath}:${dirStat.mode & 0o777}\n`);
      await hashDirectoryContent(hash, entryPath, entryRelativePath);
      continue;
    }
    if (entry.isFile()) {
      await hashFileContent(hash, entryPath, entryRelativePath);
      continue;
    }

    throw new Error(`unsupported entry type: ${entryPath}`);
  }
}

async function hashFileContent(hash: Hash, filePath: string, relativePath: string): Promise<void> {
  const fileStat = await stat(filePath);
  hash.update(`file:${relativePath}:${fileStat.mode & 0o777}:${fileStat.size}\n`);
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
}
