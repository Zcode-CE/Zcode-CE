import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { IRemoteBackend, StdioStream } from "@zcode/server/remote/backend.js";
import {
  REMOTE_BASE,
  buildRemoteMoveCommand,
  type DeployLoggers,
  waitForClose,
} from "@zcode/server/remote/deployShared.js";
import { quotePosixPathArg, quotePosixShellArg } from "@zcode/server/remote/posixShell.js";
import { buildComponentArtifactUrlCandidates } from "@zcode/server/remote/remoteAssetCdn.js";
import { parseContentLength } from "@zcode/server/remote/remoteAssetDownload.js";
import {
  resolveRemoteAssetComponentCacheVersion,
  usesRemoteAssetContentAddressedCacheIdentity,
  type RemoteAssetManifestComponent,
} from "@zcode/server/remote/remoteAssetManifest.js";
import {
  resolveRemoteAssetFetch,
  type RemoteAssetNetworkPort,
} from "@zcode/server/remote/remoteAssetNetwork.js";
import type {
  RemoteAssetTools,
  RemoteDownloadTool,
  RemoteSha256Tool,
} from "@zcode/server/remote/remoteAssetPreflight.js";
import {
  stagingOwner,
  throwIfRemoteAssetInstallAborted,
} from "@zcode/server/remote/remoteAssetStaging.js";

export function buildRemoteChecksumCommand(params: {
  tool: RemoteSha256Tool;
  filePath: string;
}): string {
  const file = quotePosixPathArg(params.filePath);
  if (params.tool === "sha256sum") {
    return `sha256sum ${file} | awk '{print $1}'`;
  }
  if (params.tool === "shasum") {
    return `shasum -a 256 ${file} | awk '{print $1}'`;
  }
  return `openssl dgst -sha256 ${file} | awk '{print $NF}'`;
}

export function buildRemoteArtifactDownloadCommand(params: {
  tool: RemoteDownloadTool;
  urls: string[];
  outputPath: string;
  progressLabel: string;
  totalBytes?: number | null;
  expectedSha256?: string;
  sha256Tool?: RemoteSha256Tool;
}): string {
  const { tool, urls, outputPath, progressLabel, expectedSha256, sha256Tool } = params;
  const output = quotePosixPathArg(outputPath);
  const download =
    tool === "curl"
      ? `curl -fL --retry 2 --connect-timeout 20 -o ${output}`
      : `wget --tries=3 --timeout=20 -O ${output}`;
  let verify = "";
  if (typeof expectedSha256 === "string" && expectedSha256 && sha256Tool) {
    const checksum = buildRemoteChecksumCommand({ tool: sha256Tool, filePath: outputPath });
    const mismatch = quotePosixShellArg(
      `[remote-assets] sha256 mismatch for ${progressLabel}: expected=${expectedSha256}, actual=`,
    );
    verify = `actual_sha=$(${checksum}) && if [ "$actual_sha" = ${quotePosixShellArg(expectedSha256)} ]; then true; else echo ${mismatch}"$actual_sha" >&2; false; fi`;
  }
  // 每个候选都须校验；下载成功但摘要错误也应尝试下一个源。
  const attempts = urls.map((url) => {
    const command = `${download} ${quotePosixPathArg(url)}`;
    return verify ? `(rm -f ${output} && ${command} && ${verify})` : `(${command})`;
  });
  const total = typeof params.totalBytes === "number" ? Math.floor(params.totalBytes) : 0;
  return withDownloadProgress(
    attempts.join(" || "),
    output,
    quotePosixShellArg(progressLabel),
    Number.isFinite(total) && total > 0 ? total : null,
  );
}

// curl/wget 的进度格式不同；统一按目标文件大小节流，结束时补最后一条。
function withDownloadProgress(
  attempts: string,
  output: string,
  label: string,
  total: number | null,
): string {
  const print =
    total != null
      ? `awk -v label=${label} -v bytes="$progress_size" -v total=${total} -v elapsed="$progress_elapsed" 'BEGIN { transferred = bytes / 1048576; total_mb = total / 1048576; speed = transferred / elapsed; percent = bytes / total * 100; if (percent > 100) percent = 100; printf "download progress: [%s] %.1f%% (%.1f/%.1f MB, %.2f MB/s)\\n", label, percent, transferred, total_mb, speed; fflush(); }'`
      : `awk -v label=${label} -v bytes="$progress_size" -v elapsed="$progress_elapsed" 'BEGIN { transferred = bytes / 1048576; speed = transferred / elapsed; printf "download progress: [%s] %.1f MB (total unknown, %.2f MB/s)\\n", label, transferred, speed; fflush(); }'`;
  const update = `if [ -f ${output} ]; then progress_size=$(wc -c < ${output} 2>/dev/null || printf 0); else progress_size=0; fi; progress_now=$(date +%s); progress_elapsed=$((progress_now - progress_started_at)); if [ "$progress_elapsed" -le 0 ]; then progress_elapsed=1; fi`;
  const loop = `progress_started_at=$(date +%s); progress_pid=; (last_progress_size=-1; while :; do ${update}; if [ "$progress_size" != "$last_progress_size" ]; then ${print}; last_progress_size="$progress_size"; fi; sleep 1; done) & progress_pid=$!`;
  const stop = `if [ -n "$progress_pid" ]; then kill "$progress_pid" >/dev/null 2>&1 || true; wait "$progress_pid" 2>/dev/null || true; fi; if [ -f ${output} ]; then ${update}; ${print}; fi`;
  return `set +e; ${loop}; ${attempts}; download_status=$?; set -e; ${stop}; test "$download_status" -eq 0`;
}

async function resolveRemoteArtifactContentLength(
  urls: string[],
  network?: RemoteAssetNetworkPort,
): Promise<number | null> {
  const fetch = resolveRemoteAssetFetch(network);
  for (const url of urls) {
    try {
      const response = await fetch(url, { method: "HEAD" });
      if (response.ok) {
        const length = parseContentLength(response.headers.get("content-length"));
        if (length != null) {
          return length;
        }
      }
    } catch {
      // HEAD 仅提供进度总量；失败不影响远端下载。
    }
  }
  return null;
}

function forwardRemoteDownloadProgressLogs(stream: StdioStream, loggers: DeployLoggers): void {
  let bufferedStdout = "";
  const report = (line: string) => {
    const trimmed = line.trim();
    if (/^download progress:/iu.test(trimmed)) {
      loggers.log(trimmed);
    }
  };
  stream.stdout.on("data", (chunk: Buffer | string) => {
    bufferedStdout += chunk.toString();
    const lines = bufferedStdout.split(/\r?\n/u);
    bufferedStdout = lines.pop() ?? "";
    for (const line of lines) {
      report(line);
    }
  });
  stream.onClose(() => report(bufferedStdout));
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._+-]/gu, "_");
}

function remoteComponentCacheDir(
  platformArch: string,
  component: RemoteAssetManifestComponent,
): string {
  const segment = usesRemoteAssetContentAddressedCacheIdentity(component.id)
    ? component.sha256
    : createHash("sha256")
        .update(resolveRemoteAssetComponentCacheVersion(component.version))
        .digest("hex")
        .slice(0, 16);
  return `${REMOTE_BASE}/asset-cache/components/${safeSegment(platformArch)}/${safeSegment(component.id)}/${segment}`;
}

export interface RemoteComponentRef {
  component: RemoteAssetManifestComponent;
  componentDir: string;
  fromCache: boolean;
}

interface ComponentDownload {
  component: RemoteAssetManifestComponent;
  releaseBaseCandidatesForComponents: string[];
  tools: RemoteAssetTools;
  version: string;
  platformArch: string;
  forceRefresh: boolean;
  network?: RemoteAssetNetworkPort;
  signal?: AbortSignal;
}

export async function removeRemoteComponentCache(
  backend: IRemoteBackend,
  componentDir: string,
): Promise<void> {
  await waitForClose(await backend.exec(`rm -rf ${quotePosixPathArg(componentDir)}`));
}

export async function prepareRemoteComponent(
  backend: IRemoteBackend,
  request: ComponentDownload,
  loggers: DeployLoggers,
): Promise<RemoteComponentRef> {
  const { component, tools, forceRefresh } = request;
  const componentDir = remoteComponentCacheDir(request.platformArch, component);
  const readyPath = `${componentDir}/.ready`;
  const label = `${component.id}@${component.version}`;
  if (await backend.exists(readyPath)) {
    if (!forceRefresh) {
      loggers.log(`[remote-assets] remote component cache hit: ${label}`);
      return { component, componentDir, fromCache: true };
    }
    loggers.logWarn(
      `[remote-assets] download required: component=${component.id} reason=force refresh path=${readyPath}`,
    );
    await removeRemoteComponentCache(backend, componentDir);
  } else if (!forceRefresh) {
    loggers.logWarn(
      `[remote-assets] download required: component=${component.id} reason=remote component cache missing path=${readyPath}`,
    );
  }
  const urls = buildComponentArtifactUrlCandidates(
    request.releaseBaseCandidatesForComponents,
    component.artifactPath,
    request.version,
  );
  const totalBytes = await resolveRemoteArtifactContentLength(urls, request.network);
  // HEAD 可以独立完成，但已取消的连接不能再创建 staging。
  throwIfRemoteAssetInstallAborted(request.signal);
  const stagingDir = `${REMOTE_BASE}/asset-cache/staging/${safeSegment(component.id)}-${stagingOwner()}`;
  const archivePath = `${stagingDir}/component.tar.gz`;
  const extractDir = `${stagingDir}/extract`;
  const componentNewDir = `${componentDir}.new-${stagingOwner()}`;
  const staging = quotePosixPathArg(stagingDir);
  const extract = quotePosixPathArg(extractDir);
  const ready = quotePosixPathArg(readyPath);
  const lock = quotePosixPathArg(`${componentDir}.lock`);
  const cleanup = `if [ -n "\${lock_heartbeat_pid:-}" ]; then kill "$lock_heartbeat_pid" >/dev/null 2>&1 || true; wait "$lock_heartbeat_pid" 2>/dev/null || true; fi; rm -rf ${lock} ${staging} ${quotePosixPathArg(componentNewDir)}`;
  const download = buildRemoteArtifactDownloadCommand({
    tool: tools.download,
    urls,
    outputPath: archivePath,
    progressLabel: label,
    totalBytes,
    expectedSha256: component.sha256,
    sha256Tool: tools.sha256,
  });
  const checksum = buildRemoteChecksumCommand({ tool: tools.sha256, filePath: archivePath });
  const mismatch = quotePosixShellArg(`[remote-assets] sha256 mismatch for ${label}`);
  const stale = quotePosixShellArg(`[remote-assets] stale lock for ${label}, retrying`);
  const command = [
    "set -eu",
    `rm -rf ${staging}`,
    `mkdir -p ${staging} ${quotePosixPathArg(posix.dirname(componentDir))}`,
    // 持锁方每 30 秒续租；等待者仅回收超过 10 分钟没有心跳的锁。
    `while ! mkdir ${lock} 2>/dev/null; do if [ -e ${ready} ]; then rm -rf ${staging}; exit 0; fi; lock_mtime=$({ stat -c %Y ${lock} || stat -f %m ${lock}; } 2>/dev/null || printf 0); lock_now=$(date +%s); if [ "$lock_mtime" -gt 0 ] && [ $((lock_now - lock_mtime)) -ge 600 ]; then echo ${stale} >&2; rm -rf ${lock}; continue; fi; sleep 1; done`,
    `lock_heartbeat_pid=; (while :; do touch ${lock} 2>/dev/null || exit 0; sleep 30; done) & lock_heartbeat_pid=$!`,
    `trap ${quotePosixShellArg(cleanup)} EXIT`,
    `if [ -e ${ready} ]; then exit 0; fi`,
    download,
    // 各候选校验负责换源；解包前独立复核最终归档。
    `actual_sha=$(${checksum})`,
    `if [ "$actual_sha" != ${quotePosixShellArg(component.sha256)} ]; then echo ${mismatch} >&2; exit 1; fi`,
    `mkdir -p ${extract}`,
    `${tools.tar} -xzf ${quotePosixPathArg(archivePath)} -C ${extract}`,
    `test "$(find ${extract} -mindepth 1 -maxdepth 1 | head -n 1)"`,
    `printf ready > ${quotePosixPathArg(`${extractDir}/.ready`)}`,
    `rm -rf ${quotePosixPathArg(componentNewDir)}`,
    buildRemoteMoveCommand(extractDir, componentNewDir),
    `rm -rf ${quotePosixPathArg(componentDir)}`,
    buildRemoteMoveCommand(componentNewDir, componentDir),
    cleanup,
    "trap - EXIT",
  ].join(" && ");
  loggers.log(`[remote-assets] remote downloading ${label}`);
  const stream = await backend.exec(command);
  forwardRemoteDownloadProgressLogs(stream, loggers);
  await waitForClose(stream);
  return { component, componentDir, fromCache: false };
}
