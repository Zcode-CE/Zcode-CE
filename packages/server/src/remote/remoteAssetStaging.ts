import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import type { IRemoteBackend } from "@zcode/server/remote/backend.js";
import {
  buildRemoteExecutableReplaceCommand,
  buildRemoteMoveCommand,
  type DeployLoggers,
  waitForClose,
} from "@zcode/server/remote/deployShared.js";
import { createTarGzArchive } from "@zcode/server/remote/localTarGz.js";
import { quotePosixPathArg, quotePosixShellArg } from "@zcode/server/remote/posixShell.js";

interface ComponentSource {
  componentId: string;
  sourceRelativePath: string;
  forceRefresh?: boolean;
}

export interface FileInstall extends ComponentSource {
  remotePath: string;
  executable?: boolean;
}

export interface DirectoryInstall extends ComponentSource {
  remoteDir: string;
  requiredRelativePaths?: string[];
}

export type AssetInstall = FileInstall | DirectoryInstall;

export function buildRequiredReleasePaths(request: DirectoryInstall): string[] {
  const source = request.sourceRelativePath.replace(/^\/+|\/+$/gu, "");
  if (!source) {
    return [];
  }
  const paths = [source];
  for (const path of request.requiredRelativePaths ?? []) {
    const relative = path.replace(/^\/+|\/+$/gu, "");
    if (relative) {
      paths.push(posix.join(source, relative));
    }
  }
  return paths;
}

export function remoteRequiredPath(directory: string, path: string): string {
  return `${directory}/${path.replace(/^\/+/u, "")}`;
}

export function throwIfRemoteAssetInstallAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const error = new Error("Remote asset installation canceled");
  error.name = "AbortError";
  throw error;
}

// 多个窗口可能同时向同一远端用户部署，临时文件与解压目录必须按操作隔离。
export function stagingOwner(): string {
  return `${Date.now()}-${randomUUID()}`;
}

function prepareUpload(target: string, directory: boolean, sweep: boolean): string {
  const parent = quotePosixPathArg(posix.dirname(target));
  const mkdir = `mkdir -p ${parent}`;
  if (!sweep) {
    return mkdir;
  }
  // 取消后 SSH backend 已释放，由后续连接回收超过 24 小时的同名 staging。
  const name = posix.basename(target);
  const prefixes = directory ? [".tar.gz-", ".extract-"] : [".new-"];
  const candidates = prefixes.map((suffix) => `${parent}/${quotePosixShellArg(name + suffix)}*`);
  return [
    `for candidate in ${candidates.join(" ")}; do`,
    'test -e "$candidate" || continue',
    'find "$candidate" -prune -mtime +0 -exec rm -rf {} + 2>/dev/null || true',
    "done",
    mkdir,
  ].join("\n");
}

function replaceFile(staged: string, request: FileInstall): string {
  return request.executable
    ? buildRemoteExecutableReplaceCommand(staged, request.remotePath)
    : buildRemoteMoveCommand(staged, request.remotePath);
}

type DirectorySource =
  | { archive: string; rootName: string }
  | { cached: string; requiredRelativePaths?: string[] };

// deployServer 的 install-root 锁串行化最终替换；trap 只清理本次操作的暂存内容。
function replaceDirectory(target: string, stagingDir: string, source: DirectorySource): string {
  const staging = quotePosixPathArg(stagingDir);
  const archive = "archive" in source ? quotePosixPathArg(source.archive) : undefined;
  const cleanup = `${archive ? `rm -f ${archive}; ` : ""}rm -rf ${staging}`;
  const commands = [
    "set -eu",
    `cleanup_staging() { ${cleanup}; }`,
    "trap cleanup_staging EXIT HUP INT TERM",
    `rm -rf ${staging}`,
    `mkdir -p ${staging} ${quotePosixPathArg(posix.dirname(target))}`,
  ];
  let preparedDir = stagingDir;
  if ("archive" in source) {
    preparedDir = `${stagingDir}/${source.rootName}`;
    commands.push(`tar -xzf ${archive} -C ${staging}`, `test -d ${quotePosixPathArg(preparedDir)}`);
  } else {
    commands.push(`cp -R ${quotePosixPathArg(`${source.cached}/.`)} ${staging}`);
  }
  commands.push(`rm -rf ${quotePosixPathArg(target)}`, buildRemoteMoveCommand(preparedDir, target));
  if ("cached" in source && source.requiredRelativePaths) {
    for (const path of source.requiredRelativePaths) {
      commands.push(`test -e ${quotePosixPathArg(remoteRequiredPath(target, path))}`);
    }
  }
  commands.push("cleanup_staging", "trap - EXIT HUP INT TERM");
  return commands.join("\n");
}

export async function uploadLocalAsset(
  backend: IRemoteBackend,
  request: AssetInstall,
  localPath: string,
  signal: AbortSignal | undefined,
  loggers: DeployLoggers,
): Promise<void> {
  const directory = "remoteDir" in request;
  const target = directory ? request.remoteDir : request.remotePath;
  let uploadPath = localPath;
  if (directory) {
    uploadPath = join(tmpdir(), `zcode-remote-${request.componentId}-${stagingOwner()}.tar.gz`);
    await createTarGzArchive(uploadPath, [
      { sourcePath: localPath, archivePath: basename(localPath) },
    ]);
  }

  const owner = stagingOwner();
  const staged = `${target}.${directory ? "tar.gz" : "new"}-${owner}`;
  try {
    // 共享缓存或本地归档可在取消后完成，但不能再写入远端。
    throwIfRemoteAssetInstallAborted(signal);
    loggers.log(`[remote-assets] uploading ${request.sourceRelativePath} to ${target}`);
    await waitForClose(await backend.exec(prepareUpload(target, directory, Boolean(signal))));
    await backend.upload(uploadPath, staged, { signal });
    throwIfRemoteAssetInstallAborted(signal);
    const command = directory
      ? replaceDirectory(target, `${target}.extract-${owner}`, {
          archive: staged,
          rootName: basename(localPath),
        })
      : replaceFile(staged, request);
    await waitForClose(await backend.exec(command));
  } catch (error) {
    // 取消后不能用旧凭据重连做清理；其余失败只清理自己的文件。
    if (!signal?.aborted) {
      try {
        let cleanup = `rm -f ${quotePosixPathArg(staged)}`;
        if (directory) {
          cleanup += ` && rm -rf ${quotePosixPathArg(`${target}.extract-${owner}`)}`;
        }
        await waitForClose(await backend.exec(cleanup));
      } catch (cleanupError) {
        const label = directory ? `directory staging ${owner}` : `file staging ${staged}`;
        loggers.logWarn(`[remote-assets] failed to clean owned ${label}: ${String(cleanupError)}`);
      }
    }
    throw error;
  } finally {
    if (directory) {
      // 临时归档清理失败不覆盖部署结果。
      await unlink(uploadPath).catch(() => undefined);
    }
  }
}

export function buildCachedAssetInstallCommand(request: AssetInstall, source: string): string {
  if ("remoteDir" in request) {
    return replaceDirectory(request.remoteDir, `${request.remoteDir}.new-${stagingOwner()}`, {
      cached: source,
      requiredRelativePaths: request.requiredRelativePaths,
    });
  }
  const staged = `${request.remotePath}.new-${stagingOwner()}`;
  return [
    `mkdir -p ${quotePosixPathArg(posix.dirname(request.remotePath))}`,
    `cp -f ${quotePosixPathArg(source)} ${quotePosixPathArg(staged)}`,
    replaceFile(staged, request),
  ].join(" && ");
}
