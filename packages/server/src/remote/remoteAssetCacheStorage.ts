import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileExists } from "@zcode/server/remote/deployShared.js";
import { normalizeRemoteAssetRelativePath } from "@zcode/server/remote/remoteAssetCdn.js";
import {
  remoteAssetManifestFileName,
  type RemoteAssetManifest,
  type RemoteAssetManifestComponent,
} from "@zcode/server/remote/remoteAssetManifest.js";

const REMOTE_ASSET_READY_MARKER = ".ready";
const READY_MARKER_CANDIDATES = [REMOTE_ASSET_READY_MARKER, ".remote-assets-ready"];
const REMOTE_ASSET_DIRECTORY_COMMIT_RETRY_DELAYS_MS = [
  50, 100, 200, 400, 800, 1_600, 3_200,
] as const;

export interface CachedComponent {
  component: RemoteAssetManifestComponent;
  componentDir: string;
}

export async function materializeRelease(
  releaseDir: string,
  remoteCacheDir: string,
  platformArch: string,
  entries: readonly CachedComponent[],
  manifest: RemoteAssetManifest,
  fullRelease: boolean,
): Promise<void> {
  await mkdir(releaseDir, { recursive: true });
  for (const { component, componentDir } of entries) {
    await materializeComponentIntoReleaseDir(
      component,
      componentDir,
      releaseDir,
      remoteCacheDir,
      platformArch,
    );
  }
  await writeFile(
    join(releaseDir, remoteAssetManifestFileName(platformArch)),
    `${JSON.stringify(manifest)}\n`,
    "utf8",
  );
  if (fullRelease) {
    if (!(await isValidReleaseDir(releaseDir, platformArch))) {
      throw new Error("[remote-assets] assembled release directory is invalid");
    }
    await writeReadyMarker(releaseDir);
  }
}

async function materializeComponentIntoReleaseDir(
  component: RemoteAssetManifestComponent,
  componentDir: string,
  releaseDir: string,
  remoteCacheDir: string,
  platformArch: string,
): Promise<void> {
  await withComponentStagingDir(
    remoteCacheDir,
    `remote-release-component-${component.id}-${platformArch}`,
    "component",
    async (staged) => {
      await materializeDirectoryContents(componentDir, staged);
      await assertExtractedArchiveNotEmpty(
        staged,
        `[remote-assets] release component is empty for ${component.id}@${component.version}`,
      );
      const mountDir = resolvePathWithinBase(
        releaseDir,
        component.mount,
        `component ${component.id} mount`,
      );
      await commitStagingDirectoryAtomically(staged, mountDir);
    },
  );
}

export async function withComponentStagingDir(
  remoteCacheDir: string,
  label: string,
  leaf: "component" | "extract",
  stage: (contentDir: string, stagingDir: string) => Promise<void>,
): Promise<void> {
  const stagingDir = join(remoteCacheDir, "staging", `${label}-${process.pid}-${randomUUID()}`);
  const contentDir = join(stagingDir, leaf);
  await mkdir(contentDir, { recursive: true });
  try {
    await stage(contentDir, stagingDir);
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

export async function materializeDirectoryContents(
  sourceDir: string,
  targetDir: string,
): Promise<void> {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (READY_MARKER_CANDIDATES.includes(entry.name)) {
      continue;
    }

    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);

    if (entry.isSymbolicLink()) {
      throw new Error(`[remote-assets] symlink is not allowed in component cache: ${sourcePath}`);
    }
    if (entry.isDirectory()) {
      await mkdir(targetPath, { recursive: true });
      await materializeDirectoryContents(sourcePath, targetPath);
      continue;
    }
    if (entry.isFile()) {
      await linkOrCopyFile(sourcePath, targetPath);
      continue;
    }

    throw new Error(`[remote-assets] unsupported component entry type: ${sourcePath}`);
  }
}

async function linkOrCopyFile(sourcePath: string, targetPath: string): Promise<void> {
  try {
    await link(sourcePath, targetPath);
    return;
  } catch (error) {
    if (!shouldFallbackToCopy(error)) {
      throw error;
    }
  }
  await copyFile(sourcePath, targetPath, fsConstants.COPYFILE_EXCL);
}

function shouldFallbackToCopy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "EMLINK";
}

export function resolvePathWithinBase(
  baseDir: string,
  relativePath: string,
  label: string,
): string {
  const normalizedRelativePath = normalizeRemoteAssetRelativePath(relativePath, label);
  const targetPath = resolve(baseDir, ...normalizedRelativePath.split("/"));
  const normalizedBaseDir = resolve(baseDir);
  if (targetPath !== normalizedBaseDir && !targetPath.startsWith(`${normalizedBaseDir}${sep}`)) {
    throw new Error(`[remote-assets] ${label} escapes base dir: ${relativePath}`);
  }
  return targetPath;
}

export async function commitReadyComponent(
  staged: string,
  componentDir: string,
  emptyError: string,
): Promise<void> {
  await assertExtractedArchiveNotEmpty(staged, emptyError);
  await writeReadyMarker(staged);
  await commitStagingDirectoryAtomically(staged, componentDir);
}

async function commitStagingDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
): Promise<void> {
  await mkdir(dirname(targetDir), { recursive: true });

  const targetExists = await pathExists(targetDir);
  const backupDir = targetExists ? `${targetDir}.backup-${process.pid}-${randomUUID()}` : null;

  if (backupDir) {
    await retryDirectoryCommit(() => rename(targetDir, backupDir));
  }

  try {
    await retryDirectoryCommit(() => rename(stagingDir, targetDir));
  } catch (error) {
    if (backupDir) {
      try {
        await retryDirectoryCommit(() => rename(backupDir, targetDir));
      } catch (restoreError) {
        throw new Error(
          `[remote-assets] failed to commit staged directory and failed to restore backup: ` +
            `commit=${String(error)}, restore=${String(restoreError)}`,
        );
      }
    }
    throw error;
  }

  if (backupDir) {
    try {
      await retryDirectoryCommit(() => rm(backupDir, { recursive: true, force: true }));
    } catch {
      // 新目录已经提交，旧备份暂时被占用不影响连接。
    }
  }
}

async function retryDirectoryCommit(operation: () => Promise<void>): Promise<void> {
  // Windows 客户端的缓存目录可能被索引器等短暂占用；仅对目录提交和旧备份清理退避。
  for (let attempt = 0; ; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const retryDelayMs = REMOTE_ASSET_DIRECTORY_COMMIT_RETRY_DELAYS_MS[attempt];
      if (retryDelayMs === undefined || !isRetryableRemoteAssetDirectoryCommitError(error)) {
        throw error;
      }
      await sleep(retryDelayMs);
    }
  }
}

function isRetryableRemoteAssetDirectoryCommitError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOTEMPTY";
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function isReadyReleaseDirForRequestedPaths(
  releaseDir: string,
  platformArch: string,
  requiredReleasePaths: readonly string[],
): Promise<boolean> {
  if (!(await isReadyReleaseDir(releaseDir, platformArch))) {
    return false;
  }

  return (await findMissingLocalRelativePaths(releaseDir, requiredReleasePaths)).length === 0;
}

export async function findMissingReadyComponentPaths(
  componentDir: string,
  requiredRelativePaths: readonly string[],
): Promise<string[] | null> {
  if (!(await isReadyComponentDir(componentDir))) {
    return null;
  }

  return findMissingLocalRelativePaths(componentDir, requiredRelativePaths);
}

export async function findMissingLocalRelativePaths(
  baseDir: string,
  requiredRelativePaths: readonly string[],
): Promise<string[]> {
  const missingPaths: string[] = [];
  for (const requiredRelativePath of requiredRelativePaths) {
    const absolutePath = resolvePathWithinBase(
      baseDir,
      requiredRelativePath,
      "required cache path",
    );
    if (!(await pathExists(absolutePath))) {
      missingPaths.push(absolutePath);
    }
  }
  return missingPaths;
}

export async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    const pathStat = await stat(path);
    return pathStat.isDirectory();
  } catch {
    return false;
  }
}

async function assertExtractedArchiveNotEmpty(
  extractRoot: string,
  errorMessage: string,
): Promise<void> {
  const entries = await readdir(extractRoot);
  if (entries.length === 0) {
    throw new Error(errorMessage);
  }
}

export async function isReadyReleaseDir(
  releaseDir: string,
  platformArch: string,
): Promise<boolean> {
  if (!(await isValidReleaseDir(releaseDir, platformArch))) {
    return false;
  }

  return hasReadyMarker(releaseDir);
}

async function isValidReleaseDir(releaseDir: string, platformArch: string): Promise<boolean> {
  if (!(await isDirectoryPath(releaseDir))) {
    return false;
  }
  if (!(await fileExists(releaseDir, "server", "zcode-server.cjs"))) {
    return false;
  }
  return fileExists(releaseDir, "node", platformArch, "node");
}

export async function isReadyComponentDir(componentDir: string): Promise<boolean> {
  return (await isDirectoryPath(componentDir)) && hasReadyMarker(componentDir);
}

async function hasReadyMarker(baseDir: string): Promise<boolean> {
  for (const readyMarker of READY_MARKER_CANDIDATES) {
    if (await fileExists(baseDir, readyMarker)) {
      return true;
    }
  }
  return false;
}

async function writeReadyMarker(baseDir: string): Promise<void> {
  await writeFile(join(baseDir, REMOTE_ASSET_READY_MARKER), `${Date.now()}\n`, "utf8");
}

export async function readCachedRemoteAssetMarker(cacheDir: string): Promise<string | null> {
  for (const readyMarker of READY_MARKER_CANDIDATES) {
    const markerPath = join(cacheDir, readyMarker);
    try {
      return await readFile(markerPath, "utf8");
    } catch {
      // 兼容旧版标记。
    }
  }
  return null;
}

export function resolveFallbackRemoteAssetCacheDir(): string {
  return join(tmpdir(), "zcode-remote-assets-cache");
}
