import { join, resolve } from "node:path";
import {
  findMissingLocalRelativePaths,
  findMissingReadyComponentPaths,
  isReadyReleaseDirForRequestedPaths,
  materializeRelease,
  pathExists,
  type CachedComponent,
} from "@zcode/server/remote/remoteAssetCacheStorage.js";
import {
  populateComponentCache,
  resolveComponentCacheDir,
} from "@zcode/server/remote/remoteAssetComponentCache.js";
import { downloadRemoteAssetManifest } from "@zcode/server/remote/remoteAssetDownload.js";
import {
  type EnsureRemoteReleaseDirOptions,
  normalizeRemoteAssetSource,
  normalizeRequestedComponentIds,
  normalizeRequiredReleasePaths,
  remoteAssetManifestFileName,
  resolveContentAddressedReleaseSegments,
  resolveRequiredComponentPaths,
  selectManifestComponents,
  usesRemoteAssetContentAddressedCacheIdentity,
  type RemoteAssetManifest,
  type RemoteAssetManifestComponent,
  type RemoteAssetManifestRef,
  type RemoteAssetSource,
} from "@zcode/server/remote/remoteAssetManifest.js";

export {
  readCachedRemoteAssetMarker,
  resolveFallbackRemoteAssetCacheDir,
} from "@zcode/server/remote/remoteAssetCacheStorage.js";
export { createRemoteAssetManifestRequestSignal } from "@zcode/server/remote/remoteAssetDownload.js";
export {
  buildRemoteAssetManifestFileCandidates,
  parseRemoteAssetManifestFromResponse,
  resolveRemoteAssetComponentCacheVersion,
  selectRemoteAssetManifestComponents,
  type EnsureRemoteReleaseDirOptions,
  usesRemoteAssetContentAddressedCacheIdentity,
  type RemoteAssetManifest,
  type RemoteAssetManifestComponent,
  type RemoteAssetManifestRef,
} from "@zcode/server/remote/remoteAssetManifest.js";

const remoteAssetReleaseLocks = new Map<string, Promise<string>>();
const remoteAssetManifestLocks = new Map<string, Promise<RemoteAssetManifestRef | null>>();
const remoteAssetManifestRefreshLocks = new Map<string, Promise<RemoteAssetManifestRef | null>>();
const remoteAssetComponentLocks = new Map<string, Promise<string>>();
const remoteAssetReleaseMaterializeLocks = new Map<string, Promise<void>>();

export interface RemoteAssetCacheLoggers {
  log: (...args: unknown[]) => void;
  logWarn: (...args: unknown[]) => void;
}

interface ReleaseRequest {
  baseReleaseDir: string;
  requestedComponentIds: Set<string> | null;
  requiredReleasePaths: string[];
  usesContentIdentity: boolean;
  manifestRef?: RemoteAssetManifestRef | null;
  forceRefresh: boolean;
}

export async function ensureRemoteReleaseDirFromCdn(
  options: EnsureRemoteReleaseDirOptions,
  loggers: RemoteAssetCacheLoggers,
): Promise<string> {
  const source = normalizeRemoteAssetSource(options);
  if (!source) {
    throw new Error(
      `[deploy] production remote assets require remoteCdnBaseUrl or remoteCdnBaseUrls, remoteCacheDir and platformArch ` +
        `(remoteCdnBaseUrl=${options.remoteCdnBaseUrl ?? "<empty>"}, remoteCdnBaseUrls=${JSON.stringify(options.remoteCdnBaseUrls ?? [])}, remoteCacheDir=${options.remoteCacheDir ?? "<empty>"}, platformArch=${options.platformArch ?? "<empty>"}).`,
    );
  }
  const { remoteCacheDir, platformArch, version } = source;
  const requestedComponentIds = normalizeRequestedComponentIds(options.componentIds);
  const ids = requestedComponentIds && Array.from(requestedComponentIds);
  const usesContentIdentity =
    ids === null || ids.some(usesRemoteAssetContentAddressedCacheIdentity);
  const requiredReleasePaths = normalizeRequiredReleasePaths(options.requiredReleasePaths);
  const releaseDir = join(remoteCacheDir, "releases", version, platformArch);
  if (
    !options.forceRefresh &&
    !usesContentIdentity &&
    (await isReadyReleaseDirForRequestedPaths(releaseDir, platformArch, requiredReleasePaths))
  ) {
    return releaseDir;
  }
  loggers.logWarn(
    `[remote-assets] download required: component=<release> reason=local cache missing or invalid path=${releaseDir}`,
  );

  // 共享下载必须指向同一缓存目录和同一份已固定的内容。
  const requestedComponentLockKey = ids?.sort().join(",") ?? "<all>";
  const pinnedContentIdentity =
    usesContentIdentity && options.manifestRef
      ? resolveContentAddressedReleaseSegments(
          selectManifestComponents(options.manifestRef.manifest, requestedComponentIds),
          requestedComponentIds,
        ).join("/")
      : undefined;
  const lockKey = [
    resolve(releaseDir),
    requestedComponentLockKey,
    options.manifestRef === null ? "<missing-manifest>" : pinnedContentIdentity || "<unpinned>",
    options.forceRefresh ? "force" : "reuse",
    String(source.manifestRequestTimeoutMs ?? "default"),
  ].join("::");
  while (true) {
    const lockedTask = remoteAssetReleaseLocks.get(lockKey);
    if (!lockedTask) {
      break;
    }
    const lockedReleaseDir = await lockedTask;
    const missingPaths = await findMissingLocalRelativePaths(
      lockedReleaseDir,
      requiredReleasePaths,
    );
    if (missingPaths.length === 0) {
      return lockedReleaseDir;
    }
    // 锁键不含必需路径；等待者必须按自己的路径复检。
    loggers.logWarn(
      `[remote-assets] locked release cache still incomplete: missing=${missingPaths.join(",")}; redownloading`,
    );
  }

  const task = ensureRemoteReleaseDirFromCdnInternal(
    source,
    {
      baseReleaseDir: releaseDir,
      requestedComponentIds,
      requiredReleasePaths,
      usesContentIdentity,
      manifestRef: options.manifestRef,
      forceRefresh: Boolean(options.forceRefresh),
    },
    loggers,
  ).finally(() => {
    remoteAssetReleaseLocks.delete(lockKey);
  });
  remoteAssetReleaseLocks.set(lockKey, task);
  return task;
}

export async function fetchRemoteAssetManifestFromCdn(
  options: EnsureRemoteReleaseDirOptions,
  loggers: RemoteAssetCacheLoggers,
): Promise<RemoteAssetManifest | null> {
  return (await fetchRemoteAssetManifestRefFromCdn(options, loggers))?.manifest ?? null;
}

export async function fetchRemoteAssetManifestRefFromCdn(
  options: EnsureRemoteReleaseDirOptions,
  loggers: RemoteAssetCacheLoggers,
): Promise<RemoteAssetManifestRef | null> {
  const source = normalizeRemoteAssetSource(options);
  if (!source) {
    return null;
  }
  return fetchRemoteAssetManifest(
    source,
    loggers,
    options.refreshManifest ? async () => true : undefined,
  );
}

async function fetchRemoteAssetManifest(
  options: RemoteAssetSource,
  loggers: RemoteAssetCacheLoggers,
  shouldRefreshCachedResult?: (result: RemoteAssetManifestRef) => Promise<boolean>,
): Promise<RemoteAssetManifestRef | null> {
  const lockKey = [
    resolve(options.remoteCacheDir),
    options.version,
    options.platformArch,
    String(options.manifestRequestTimeoutMs ?? "default"),
    ...options.remoteCdnBaseUrls,
  ].join("::");
  const lockedTask = remoteAssetManifestLocks.get(lockKey);
  if (lockedTask) {
    const activeRefreshTask = remoteAssetManifestRefreshLocks.get(lockKey);
    if (activeRefreshTask) {
      return activeRefreshTask;
    }
    const cachedResult = await lockedTask;
    const refreshStartedWhileWaiting = remoteAssetManifestRefreshLocks.get(lockKey);
    if (refreshStartedWhileWaiting) {
      return refreshStartedWhileWaiting;
    }
    const shouldRefresh = Boolean(
      cachedResult && shouldRefreshCachedResult && (await shouldRefreshCachedResult(cachedResult)),
    );
    if (!shouldRefresh) {
      return cachedResult;
    }
    const refreshStartedWhileDeciding = remoteAssetManifestRefreshLocks.get(lockKey);
    if (refreshStartedWhileDeciding) {
      return refreshStartedWhileDeciding;
    }
  }

  let task: Promise<RemoteAssetManifestRef | null>;
  task = downloadRemoteAssetManifest(options, loggers).then(
    (result) => {
      if (!result && remoteAssetManifestLocks.get(lockKey) === task) {
        remoteAssetManifestLocks.delete(lockKey);
      }
      return result;
    },
    (error) => {
      if (remoteAssetManifestLocks.get(lockKey) === task) {
        remoteAssetManifestLocks.delete(lockKey);
      }
      throw error;
    },
  );
  remoteAssetManifestLocks.set(lockKey, task);
  if (shouldRefreshCachedResult) {
    // 同一批并发刷新必须得到同一份 SHA 快照，完成时不能误删后继请求。
    remoteAssetManifestRefreshLocks.set(lockKey, task);
    const releaseRefreshLock = () => {
      if (remoteAssetManifestRefreshLocks.get(lockKey) === task) {
        remoteAssetManifestRefreshLocks.delete(lockKey);
      }
    };
    void task.then(releaseRefreshLock, releaseRefreshLock);
  }
  return task;
}

async function ensureRemoteReleaseDirFromCdnInternal(
  source: RemoteAssetSource,
  request: ReleaseRequest,
  loggers: RemoteAssetCacheLoggers,
): Promise<string> {
  const { remoteCacheDir, platformArch } = source;
  const {
    baseReleaseDir,
    requestedComponentIds,
    requiredReleasePaths,
    usesContentIdentity,
    forceRefresh,
  } = request;
  if (
    !forceRefresh &&
    !usesContentIdentity &&
    (await isReadyReleaseDirForRequestedPaths(baseReleaseDir, platformArch, requiredReleasePaths))
  ) {
    return baseReleaseDir;
  }

  // null 固定本次部署清单缺失；只有未提供快照时才允许取清单。
  let manifestRef = request.manifestRef;
  if (manifestRef === undefined) {
    manifestRef = await fetchRemoteAssetManifest(
      source,
      loggers,
      usesContentIdentity
        ? async (cached) => {
            const components = selectManifestComponents(cached.manifest, requestedComponentIds);
            const segments = resolveContentAddressedReleaseSegments(
              components,
              requestedComponentIds,
            );
            return segments.length > 0
              ? pathExists(
                  join(baseReleaseDir, ...segments, remoteAssetManifestFileName(platformArch)),
                )
              : false;
          }
        : undefined,
    );
  }
  if (!manifestRef) {
    throw new Error(
      `[remote-assets] manifest not found for ${platformArch}: ${remoteAssetManifestFileName(platformArch)}`,
    );
  }

  const { manifest, releaseBaseCandidatesForComponents } = manifestRef;
  const selectedComponents = selectManifestComponents(manifest, requestedComponentIds);
  const releaseDir = join(
    baseReleaseDir,
    ...resolveContentAddressedReleaseSegments(selectedComponents, requestedComponentIds),
  );
  if (
    !forceRefresh &&
    (await isReadyReleaseDirForRequestedPaths(releaseDir, platformArch, requiredReleasePaths))
  ) {
    return releaseDir;
  }

  const entries: CachedComponent[] = [];
  for (const component of selectedComponents) {
    const componentDir = await ensureRemoteComponentDirFromCdn(
      source,
      releaseBaseCandidatesForComponents,
      component,
      resolveRequiredComponentPaths(component, requiredReleasePaths),
      loggers,
      forceRefresh,
    );
    entries.push({ component, componentDir });
  }

  await runWithReleaseMaterializeLock(releaseDir, () =>
    materializeRelease(
      releaseDir,
      remoteCacheDir,
      platformArch,
      entries,
      manifest,
      requestedComponentIds === null,
    ),
  );
  return releaseDir;
}

async function runWithReleaseMaterializeLock(
  releaseDir: string,
  task: () => Promise<void>,
): Promise<void> {
  const lockKey = resolve(releaseDir);
  const previousTask = remoteAssetReleaseMaterializeLocks.get(lockKey);

  const currentTask = (async () => {
    if (previousTask) {
      await previousTask.catch(() => {
        // 前一个写入失败不能阻塞后续重试；当前任务会重新物化自己的组件。
      });
    }
    await task();
  })();

  remoteAssetReleaseMaterializeLocks.set(lockKey, currentTask);
  try {
    await currentTask;
  } finally {
    if (remoteAssetReleaseMaterializeLocks.get(lockKey) === currentTask) {
      remoteAssetReleaseMaterializeLocks.delete(lockKey);
    }
  }
}

async function ensureRemoteComponentDirFromCdn(
  source: RemoteAssetSource,
  releaseBaseCandidates: string[],
  component: RemoteAssetManifestComponent,
  requiredRelativePaths: readonly string[],
  loggers: RemoteAssetCacheLoggers,
  forceRefresh: boolean,
): Promise<string> {
  const componentDir = resolveComponentCacheDir(
    source.remoteCacheDir,
    component,
    source.platformArch,
  );
  if (!forceRefresh) {
    const missing = await findMissingReadyComponentPaths(componentDir, requiredRelativePaths);
    if (missing?.length === 0) {
      return componentDir;
    }
  }

  const lockKey = resolve(componentDir);
  while (true) {
    const lockedTask = remoteAssetComponentLocks.get(lockKey);
    if (!lockedTask) {
      break;
    }
    const lockedComponentDir = await lockedTask;
    const missingPaths = await findMissingReadyComponentPaths(
      lockedComponentDir,
      requiredRelativePaths,
    );
    if (missingPaths?.length === 0) {
      return lockedComponentDir;
    }
    loggers.logWarn(
      `[remote-assets] locked component cache still incomplete: component=${component.id} missing=${(missingPaths ?? []).join(",")}; redownloading`,
    );
  }

  const task = populateComponentCache(
    source,
    releaseBaseCandidates,
    component,
    componentDir,
    requiredRelativePaths,
    loggers,
    forceRefresh,
  ).finally(() => {
    remoteAssetComponentLocks.delete(lockKey);
  });
  remoteAssetComponentLocks.set(lockKey, task);
  return task;
}
