import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RemoteAssetInstallMode } from "@zcode/shared";
import type { IRemoteBackend } from "@zcode/server/remote/backend.js";
import {
  createRemoteAssetPlaceholderError,
  fileExists,
  type DeployLoggers,
  type RemoteAssetDeployOptions,
  waitForClose,
} from "@zcode/server/remote/deployShared.js";
import { ensureRemoteReleaseDirFromCdn } from "@zcode/server/remote/remoteAssetCache.js";
import { resolveRemoteCdnBaseUrls } from "@zcode/server/remote/remoteAssetCdn.js";
import { downloadRemoteAssetManifest } from "@zcode/server/remote/remoteAssetDownload.js";
import {
  remoteAssetManifestFileName,
  selectRemoteAssetManifestComponents,
  type RemoteAssetManifest,
  type RemoteAssetManifestComponent,
  type RemoteAssetManifestRef,
} from "@zcode/server/remote/remoteAssetManifest.js";
import type { RemoteAssetTools } from "@zcode/server/remote/remoteAssetPreflight.js";
import {
  type AssetInstall,
  type DirectoryInstall,
  type FileInstall,
  buildCachedAssetInstallCommand,
  buildRequiredReleasePaths,
  remoteRequiredPath,
  throwIfRemoteAssetInstallAborted,
  uploadLocalAsset,
} from "@zcode/server/remote/remoteAssetStaging.js";
import {
  prepareRemoteComponent,
  removeRemoteComponentCache,
  type RemoteComponentRef,
} from "@zcode/server/remote/remoteComponentDownload.js";

export {
  buildRemoteArtifactDownloadCommand,
  buildRemoteChecksumCommand,
} from "@zcode/server/remote/remoteComponentDownload.js";

export interface RemoteAssetInstaller {
  readonly mode: RemoteAssetInstallMode;
  resolveComponentVersion?(componentId: string): Promise<string | null>;
  resolveComponentSha256?(componentId: string): Promise<string | null>;
  installFile(params: FileInstall): Promise<void>;
  installDirectory(params: DirectoryInstall): Promise<void>;
}

abstract class ManifestInstaller implements RemoteAssetInstaller {
  abstract readonly mode: RemoteAssetInstallMode;
  protected abstract resolveManifestComponent(
    id: string,
  ): Promise<RemoteAssetManifestComponent | null>;
  protected abstract install(request: AssetInstall): Promise<void>;

  async resolveComponentVersion(componentId: string): Promise<string | null> {
    return (await this.resolveManifestComponent(componentId))?.version ?? null;
  }

  async resolveComponentSha256(componentId: string): Promise<string | null> {
    return (await this.resolveManifestComponent(componentId))?.sha256 ?? null;
  }

  installFile(params: FileInstall): Promise<void> {
    return this.install(params);
  }

  installDirectory(params: DirectoryInstall): Promise<void> {
    return this.install(params);
  }
}

export class LocalUploadAssetInstaller extends ManifestInstaller {
  readonly mode = "local-download-upload" as const;

  constructor(
    private readonly backend: IRemoteBackend,
    private readonly options: RemoteAssetDeployOptions & {
      platformArch?: string;
      version?: string;
    },
    private readonly loggers: DeployLoggers,
  ) {
    super();
  }

  override async resolveComponentSha256(componentId: string): Promise<string | null> {
    const pinned = await this.options.resolveComponentSha256?.(componentId);
    return pinned || super.resolveComponentSha256(componentId);
  }

  protected async resolveManifestComponent(
    id: string,
  ): Promise<RemoteAssetManifestComponent | null> {
    const platformArch = this.options.platformArch?.trim();
    const releaseDir =
      this.options.releaseDir?.trim() ?? (await this.options.resolveReleaseDir?.([id]))?.trim();
    if (!platformArch || !releaseDir) {
      return null;
    }
    try {
      const path = join(releaseDir, remoteAssetManifestFileName(platformArch));
      const manifest = JSON.parse(await readFile(path, "utf8")) as RemoteAssetManifest;
      return selectRemoteAssetManifestComponents(manifest, [id])[0] ?? null;
    } catch {
      return null;
    }
  }

  async tryResolveLocalPath(
    componentIds: string[],
    sourceRelativePath: string,
    requiredReleasePaths?: string[],
    forceRefresh = false,
  ): Promise<string | null> {
    const releaseDir =
      this.options.releaseDir ??
      (await this.options.resolveReleaseDir?.(componentIds, { forceRefresh }));
    if (!releaseDir) {
      return null;
    }

    const check = async (dir: string, origin: "local" | "CDN"): Promise<string | null> => {
      const source = join(dir, sourceRelativePath);
      if (!(await fileExists(source))) {
        return null;
      }
      if (!requiredReleasePaths?.length) {
        return source;
      }
      // 只存在父目录不足以证明插件完整，两个来源都按同一组必需路径检查。
      const missing: string[] = [];
      for (const relativePath of requiredReleasePaths) {
        const path = join(dir, relativePath);
        if (path !== source && !(await fileExists(path))) {
          missing.push(path);
        }
      }
      if (!missing.length) {
        return source;
      }
      const suffix = origin === "local" ? "; trying CDN cache fallback" : "";
      this.loggers.logWarn(
        `[remote-assets] ${origin} release asset incomplete: source=${source} missing=${missing.join(",")}${suffix}`,
      );
      return null;
    };
    const local = await check(releaseDir, "local");
    if (local) {
      return local;
    }
    const cdnDir = await this.tryResolveCdnReleaseDir(
      componentIds,
      requiredReleasePaths,
      forceRefresh,
    );
    return cdnDir ? check(cdnDir, "CDN") : null;
  }

  async resolveLocalPath(
    componentIds: string[],
    sourceRelativePath: string,
    requiredReleasePaths?: string[],
    forceRefresh = false,
  ): Promise<string> {
    const local = await this.tryResolveLocalPath(
      componentIds,
      sourceRelativePath,
      requiredReleasePaths,
      forceRefresh,
    );
    if (local) {
      return local;
    }
    const releaseDir =
      this.options.releaseDir ??
      (await this.options.resolveReleaseDir?.(componentIds, { forceRefresh }));
    if (!releaseDir) {
      throw createRemoteAssetPlaceholderError(
        this.options.platformArch ?? "<unknown>",
        this.options,
        componentIds.join(","),
      );
    }
    throw new Error(
      `[deploy] local remote asset not found: ${join(releaseDir, sourceRelativePath)} (component=${componentIds.join(",")})`,
    );
  }

  protected async install(request: AssetInstall): Promise<void> {
    throwIfRemoteAssetInstallAborted(this.options.signal);
    const path = await this.resolveLocalPath(
      [request.componentId],
      request.sourceRelativePath,
      "remoteDir" in request ? buildRequiredReleasePaths(request) : undefined,
      Boolean(request.forceRefresh),
    );
    await uploadLocalAsset(this.backend, request, path, this.options.signal, this.loggers);
  }

  private async tryResolveCdnReleaseDir(
    componentIds: string[],
    requiredReleasePaths: string[] | undefined,
    forceRefresh: boolean,
  ): Promise<string | null> {
    const {
      remoteCdnBaseUrl,
      remoteCdnBaseUrls,
      remoteCacheDir,
      manifestRequestTimeoutMs,
      remoteAssetNetwork,
    } = this.options;
    const platformArch = this.options.platformArch?.trim();
    const version = this.options.version?.trim();
    if (!platformArch || !version || !remoteCacheDir) {
      return null;
    }
    if (!remoteCdnBaseUrl?.trim() && !remoteCdnBaseUrls?.some((url) => url.trim())) {
      return null;
    }
    try {
      return await ensureRemoteReleaseDirFromCdn(
        {
          remoteCdnBaseUrl,
          remoteCdnBaseUrls,
          remoteCacheDir,
          version,
          platformArch,
          componentIds,
          requiredReleasePaths,
          manifestRequestTimeoutMs,
          remoteAssetNetwork,
          forceRefresh,
        },
        this.loggers,
      );
    } catch (error) {
      this.loggers.logWarn(
        `[remote-assets] local upload CDN fallback failed for ${componentIds.join(",")}: ${String(error)}`,
      );
      // 强制刷新失败不能回退旧缓存，否则会把旧版资源标记为部署成功。
      if (forceRefresh) {
        throw error;
      }
      return null;
    }
  }
}

export type RemoteManifestRef = RemoteAssetManifestRef;
export type RemoteDownloadAssetInstallerOptions = RemoteAssetDeployOptions & {
  version: string;
  platformArch: string;
};

const remoteDownloadManifestLocks = new Map<string, Promise<RemoteManifestRef>>();

export async function fetchRemoteDownloadManifest(
  options: RemoteDownloadAssetInstallerOptions,
  loggers: DeployLoggers,
): Promise<RemoteManifestRef> {
  const { version, platformArch, manifestRequestTimeoutMs, remoteAssetNetwork } = options;
  const remoteCdnBaseUrls = resolveRemoteCdnBaseUrls(options);
  const key = [
    version,
    platformArch,
    String(manifestRequestTimeoutMs ?? "default"),
    ...remoteCdnBaseUrls,
  ].join("::");
  const active = remoteDownloadManifestLocks.get(key);
  if (active) {
    return active;
  }
  const task = downloadRemoteAssetManifest(
    { version, platformArch, manifestRequestTimeoutMs, remoteAssetNetwork, remoteCdnBaseUrls },
    loggers,
    "remote-download",
  )
    .then((ref) => {
      if (!ref) {
        throw new Error(`[remote-assets] manifest not found for ${platformArch}`);
      }
      return ref;
    })
    .finally(() => {
      if (remoteDownloadManifestLocks.get(key) === task) {
        remoteDownloadManifestLocks.delete(key);
      }
    });
  remoteDownloadManifestLocks.set(key, task);
  return task;
}

function buildRemoteComponentSourcePath(
  ref: RemoteComponentRef,
  releaseRelativePath: string,
): string {
  const mount = ref.component.mount.replace(/\/+$/u, "");
  const source = releaseRelativePath.replace(/^\/+|\/+$/gu, "");
  const relative =
    source === mount
      ? "."
      : source.startsWith(`${mount}/`)
        ? source.slice(mount.length + 1)
        : source;
  return `${ref.componentDir}/${relative}`;
}

export class RemoteDownloadAssetInstaller extends ManifestInstaller {
  readonly mode = "remote-download" as const;
  private readonly manifestPromise: Promise<RemoteManifestRef>;
  private readonly componentCache = new Map<string, Promise<RemoteComponentRef>>();
  private readonly forceRefreshComponentTasks = new Map<string, Promise<RemoteComponentRef>>();

  constructor(
    private readonly backend: IRemoteBackend,
    private readonly options: RemoteDownloadAssetInstallerOptions,
    private readonly tools: RemoteAssetTools,
    private readonly loggers: DeployLoggers,
    manifestPromise?: Promise<RemoteManifestRef>,
  ) {
    super();
    this.manifestPromise = manifestPromise ?? fetchRemoteDownloadManifest(options, loggers);
  }

  protected async resolveManifestComponent(
    id: string,
  ): Promise<RemoteAssetManifestComponent | null> {
    const { manifest } = await this.manifestPromise;
    return selectRemoteAssetManifestComponents(manifest, [id])[0] ?? null;
  }

  protected async install(request: AssetInstall): Promise<void> {
    throwIfRemoteAssetInstallAborted(this.options.signal);
    const source = await this.resolveComponentSource(request);
    throwIfRemoteAssetInstallAborted(this.options.signal);
    await waitForClose(await this.backend.exec(buildCachedAssetInstallCommand(request, source)));
  }

  private async resolveComponentSource(request: AssetInstall): Promise<string> {
    const { componentId, sourceRelativePath, forceRefresh } = request;
    // 入口和插件可来自同一组件；强刷绕过旧任务，但同一安装器只强刷一次。
    const existing = (forceRefresh ? this.forceRefreshComponentTasks : this.componentCache).get(
      componentId,
    );
    const task = existing ?? this.prepareComponent(componentId, Boolean(forceRefresh));
    if (!existing) {
      this.componentCache.set(componentId, task);
      if (forceRefresh) {
        this.forceRefreshComponentTasks.set(componentId, task);
      }
    }
    let ref: RemoteComponentRef;
    try {
      ref = await task;
    } catch (error) {
      if (!existing) {
        if (this.componentCache.get(componentId) === task) this.componentCache.delete(componentId);
        if (this.forceRefreshComponentTasks.get(componentId) === task) {
          this.forceRefreshComponentTasks.delete(componentId);
        }
      }
      throw error;
    }

    const source = buildRemoteComponentSourcePath(ref, sourceRelativePath);
    if (!("remoteDir" in request) || !request.requiredRelativePaths?.length) {
      return source;
    }
    // 必需文件相对本次安装的子目录，而不是组件根。检查与复制必须使用同一来源，
    // 否则完整的插件缓存会被误删，根目录同名文件也可能掩盖子目录损坏。
    const missing: string[] = [];
    for (const path of request.requiredRelativePaths) {
      const remotePath = remoteRequiredPath(source, path);
      if (!(await this.backend.exists(remotePath))) {
        missing.push(remotePath);
      }
    }
    if (!missing.length || !ref.fromCache) {
      return source;
    }
    this.loggers.logWarn(
      `[remote-assets] remote component cache incomplete: component=${ref.component.id} missing=${missing.join(",")}; redownloading`,
    );
    await removeRemoteComponentCache(this.backend, ref.componentDir);
    const replacement = this.prepareComponent(ref.component.id);
    this.componentCache.set(ref.component.id, replacement);
    return buildRemoteComponentSourcePath(await replacement, sourceRelativePath);
  }

  private async prepareComponent(
    componentId: string,
    forceRefresh = false,
  ): Promise<RemoteComponentRef> {
    const { manifest, releaseBaseCandidatesForComponents } = await this.manifestPromise;
    const component = selectRemoteAssetManifestComponents(manifest, [componentId])[0];
    if (!component) {
      throw new Error(`[remote-assets] manifest is missing requested component: ${componentId}`);
    }
    return prepareRemoteComponent(
      this.backend,
      {
        component,
        releaseBaseCandidatesForComponents,
        tools: this.tools,
        version: this.options.version,
        platformArch: this.options.platformArch,
        network: this.options.remoteAssetNetwork,
        signal: this.options.signal,
        forceRefresh,
      },
      this.loggers,
    );
  }
}
