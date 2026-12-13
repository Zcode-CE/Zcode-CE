import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { RemoteAssetInstallMode } from "@zcode/shared";
import type { DeployLoggers } from "@zcode/server/remote/deployShared.js";
import {
  buildReleaseAssetUrlCandidates,
  buildReleaseBaseCandidates,
} from "@zcode/server/remote/remoteAssetCdn.js";
import {
  buildRemoteAssetManifestFileCandidates,
  parseRemoteAssetManifestFromResponse,
  remoteAssetManifestFileName,
  type RemoteAssetManifest,
  type RemoteAssetManifestComponent,
  type RemoteAssetManifestRef,
  type RemoteAssetSource,
} from "@zcode/server/remote/remoteAssetManifest.js";
import {
  resolveRemoteAssetFetch,
  type RemoteAssetNetworkPort,
} from "@zcode/server/remote/remoteAssetNetwork.js";

const DEFAULT_REMOTE_ASSET_MANIFEST_REQUEST_TIMEOUT_MS = 10_000;
const REMOTE_ASSET_PROGRESS_INTERVAL_MS = 1_000;
const REMOTE_ASSET_PROGRESS_PERCENT_STEP = 5;

export function createRemoteAssetManifestRequestSignal(
  timeoutMs = DEFAULT_REMOTE_ASSET_MANIFEST_REQUEST_TIMEOUT_MS,
): AbortSignal {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `[remote-assets] manifest request timeout must be a positive safe integer: ${String(timeoutMs)}`,
    );
  }
  // 响应体读取也受单候选超时约束，避免共享清单请求无限挂起。
  return AbortSignal.timeout(timeoutMs);
}

export async function downloadRemoteAssetManifest(
  source: Omit<RemoteAssetSource, "remoteCacheDir">,
  loggers: DeployLoggers,
  mode: RemoteAssetInstallMode = "local-download-upload",
): Promise<RemoteAssetManifestRef | null> {
  const { remoteCdnBaseUrls, version, platformArch, remoteAssetNetwork } = source;
  const bases = buildReleaseBaseCandidates(remoteCdnBaseUrls, version);
  const candidates = buildReleaseAssetUrlCandidates(
    bases,
    buildRemoteAssetManifestFileCandidates(platformArch),
  );
  const remote = mode === "remote-download";
  const fetch = remote ? undefined : resolveRemoteAssetFetch(remoteAssetNetwork);
  const errors: string[] = [];
  for (const url of candidates) {
    if (remote) {
      loggers.log(`[remote-assets] downloading manifest ${url}`);
    }
    const signal = createRemoteAssetManifestRequestSignal(source.manifestRequestTimeoutMs);
    let response: Response | undefined;
    let manifest: RemoteAssetManifest;
    try {
      response = await (fetch ?? resolveRemoteAssetFetch(remoteAssetNetwork))(url, { signal });
      if (!response.ok) {
        if (response.status !== 404) {
          errors.push(`${url} -> HTTP ${response.status}`);
        }
        continue;
      }
      manifest = await parseRemoteAssetManifestFromResponse(response, url, version, platformArch);
    } catch (error) {
      // 网络错误和响应体超时可以换源；收到完整但不合法的清单必须立即拒绝。
      if (response && !signal.aborted) {
        throw error;
      }
      errors.push(`${url} -> ${String(error)}`);
      if (remote) {
        loggers.logWarn(`[remote-assets] manifest candidate failed ${url}: ${String(error)}`);
      }
      continue;
    }

    if (!remote) {
      loggers.log(`[remote-assets] downloading ${url}`);
    }
    // 组件优先从清单命中的源下载；多层基址按最长匹配。
    const base = resolveReleaseBaseByAssetUrl(url, bases);
    return {
      manifest,
      releaseBaseCandidatesForComponents:
        base && base !== bases[0] ? [base, ...bases.filter((item) => item !== base)] : bases,
    };
  }
  if (errors.length > 0) {
    const label = remote
      ? `manifest for ${platformArch}`
      : remoteAssetManifestFileName(platformArch);
    throw new Error(`[remote-assets] failed to fetch ${label}: ${errors.join("; ")}`);
  }
  return null;
}

function resolveReleaseBaseByAssetUrl(
  assetUrl: string,
  releaseBaseCandidates: string[],
): string | null {
  let match: string | null = null;
  for (const candidate of releaseBaseCandidates) {
    const base = candidate.replace(/\/+$/u, "");
    if (base.length > (match?.length ?? 0) && assetUrl.startsWith(`${base}/`)) {
      match = base;
    }
  }
  return match;
}

export async function downloadRemoteComponentArchive(
  candidates: string[],
  component: RemoteAssetManifestComponent,
  archivePath: string,
  network: RemoteAssetNetworkPort | undefined,
  loggers: DeployLoggers,
): Promise<void> {
  const { response, url } = await fetchFirstAvailableUrl(
    candidates,
    `${component.id}@${component.version}`,
    resolveRemoteAssetFetch(network),
  );
  loggers.log(`[remote-assets] downloading ${url}`);
  await writeResponseBodyToFile(response, archivePath, loggers);

  const actualChecksum = await computeFileSha256(archivePath);
  if (actualChecksum !== component.sha256) {
    throw new Error(
      `[remote-assets] sha256 mismatch for ${component.id}@${component.version}: expected=${component.sha256}, actual=${actualChecksum}`,
    );
  }
}

async function fetchFirstAvailableUrl(
  candidates: string[],
  fileLabel: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ response: Response; url: string }> {
  const errors: string[] = [];

  for (const candidate of candidates) {
    try {
      const response = await fetchImpl(candidate);
      if (response.ok) {
        return { response, url: candidate };
      }
      errors.push(`${candidate} -> HTTP ${response.status}`);
    } catch (error) {
      errors.push(`${candidate} -> ${String(error)}`);
    }
  }

  throw new Error(`[remote-assets] failed to fetch ${fileLabel}: ${errors.join("; ")}`);
}

async function writeResponseBodyToFile(
  response: Response,
  targetPath: string,
  loggers: DeployLoggers,
): Promise<void> {
  if (!response.body) {
    throw new Error("response body is empty");
  }

  const output = createWriteStream(targetPath, { flags: "w" });
  const reportProgress = createRemoteAssetProgressReporter(
    parseContentLength(response.headers.get("content-length")),
    loggers,
  );
  let transferredBytes = 0;

  const byteMeter = new Transform({
    transform(chunk, _encoding, callback) {
      transferredBytes += chunk.byteLength;
      reportProgress(transferredBytes, false);
      callback(null, chunk);
    },
  });

  await pipeline(Readable.fromWeb(response.body as globalThis.ReadableStream), byteMeter, output);
  reportProgress(transferredBytes, true);
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function parseContentLength(contentLengthHeader: string | null): number | null {
  if (!contentLengthHeader) {
    return null;
  }
  const parsed = Number.parseInt(contentLengthHeader, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function createRemoteAssetProgressReporter(
  totalBytes: number | null,
  loggers: DeployLoggers,
): (transferredBytes: number, force: boolean) => void {
  const startedAt = Date.now();
  const totalMB = totalBytes ? bytesToMB(totalBytes) : null;
  let lastLoggedAt = 0;
  let lastLoggedPercent = 0;
  let lastLoggedTransferredBytes = -1;

  return (transferredBytes: number, force: boolean) => {
    const now = Date.now();
    const percent = totalBytes ? Math.min((transferredBytes / totalBytes) * 100, 100) : null;

    const byInterval = now - lastLoggedAt >= REMOTE_ASSET_PROGRESS_INTERVAL_MS;
    const byPercent =
      percent != null && percent - lastLoggedPercent >= REMOTE_ASSET_PROGRESS_PERCENT_STEP;
    const reachedEnd = percent != null && percent >= 100;

    if (!force && !byInterval && !byPercent && !reachedEnd) {
      return;
    }
    if (
      force &&
      transferredBytes === lastLoggedTransferredBytes &&
      (percent == null || percent <= lastLoggedPercent)
    ) {
      return;
    }

    const elapsedSeconds = Math.max((now - startedAt) / 1_000, 0.001);
    const transferredMB = bytesToMB(transferredBytes);
    const speedMBPerSecond = transferredMB / elapsedSeconds;
    if (totalMB != null && percent != null) {
      loggers.log(
        `[remote-assets] download progress: ${percent.toFixed(1)}% (${transferredMB.toFixed(1)}/${totalMB.toFixed(1)} MB, ${speedMBPerSecond.toFixed(2)} MB/s)`,
      );
    } else {
      loggers.log(
        `[remote-assets] download progress: ${transferredMB.toFixed(1)} MB (total unknown, ${speedMBPerSecond.toFixed(2)} MB/s)`,
      );
    }

    lastLoggedAt = now;
    lastLoggedTransferredBytes = transferredBytes;
    if (percent != null) {
      lastLoggedPercent = percent;
    }
  };
}

function bytesToMB(bytes: number): number {
  return bytes / (1024 * 1024);
}
