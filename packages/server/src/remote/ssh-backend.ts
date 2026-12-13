// Modified by ZCode: 隔离 SSH 认证轮次与取消，限制交互式凭据；区分 SFTP 通道中断与写入失败，保留命令中断状态。
/* eslint-disable max-lines -- SSH backend 集中维护连接、exec、SFTP 上传和 fallback 进度链路；集中维护以避免拆分引入远端连接回归。 */
import { Client as SSHClient } from "ssh2";
import type { ConnectConfig } from "ssh2";
import { createReadStream } from "node:fs";
import { posix } from "node:path";
import type { Duplex } from "node:stream";
import { Emitter } from "@zcode/rpc";
import { resolveZCodeRuntimeEnv } from "@zcode/shared";
import type {
  IRemoteBackend,
  RemoteDisconnectEvent,
  RemoteDisconnectReason,
  RemoteEnvironment,
  RemoteUploadOptions,
  StdioStream,
} from "@zcode/server/remote/backend.js";
import {
  normalizeRemoteArch,
  normalizeRemotePlatform,
  resolveRemotePlatform,
} from "@zcode/server/remote/detectEnv.js";
import {
  createCloseEventController,
  resolveRemoteExitCode,
} from "@zcode/server/remote/closeEvent.js";
import {
  buildPosixShellExecCommand,
  quotePosixShellArg,
  resolvePosixHomePath,
} from "@zcode/server/remote/posixShell.js";
import {
  buildSSHConnectConfig,
  createKeyboardInteractiveResponder,
  createPasswordAuthHandler,
  normalizeSSHConnectError,
  SSHAuthenticationError,
} from "@zcode/server/remote/sshAuth.js";
import {
  createSSHUploadProgressReporter,
  formatSSHUploadError,
  formatSSHUploadLabel,
  readLocalFileSize,
} from "@zcode/server/remote/sshUploadProgress.js";

export interface SSHBackendOptions {
  host: string;
  port?: number;
  username: string;
  privateKeyPath?: string;
  privateKey?: string | Buffer;
  privateKeyPassphrase?: string;
  password?: string;
  agent?: string;
}

type SSHUploadFailureKind =
  | "sftp-session"
  | "sftp-write"
  | "sftp-channel-closed"
  | "local-read"
  | "aborted";

type SSHUploadFailure = Error & {
  uploadFailureKind?: SSHUploadFailureKind;
};

function normalizeUnknownError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) {
    return error;
  }

  if (typeof error === "string" && error.length > 0) {
    return new Error(error);
  }

  return new Error(fallbackMessage);
}

function markSSHUploadFailure(
  error: unknown,
  kind: SSHUploadFailureKind,
  fallbackMessage: string,
): SSHUploadFailure {
  const normalizedError = normalizeUnknownError(error, fallbackMessage) as SSHUploadFailure;
  normalizedError.uploadFailureKind = kind;
  return normalizedError;
}

function createUploadAbortError(): Error {
  const error = new Error("Remote upload canceled");
  error.name = "AbortError";
  return error;
}

function throwIfUploadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createUploadAbortError();
}

interface PendingSSHConnection {
  promise: Promise<void>;
  fail: (error: Error) => void;
}

export class SSHBackend implements IRemoteBackend {
  private client = new SSHClient();
  private state: "initial" | "ready" | "closed" | "disposed" | PendingSSHConnection = "initial";
  private readonly config: ConnectConfig;
  private homeDirPromise: Promise<string> | null = null;
  private execUploadOnly = false;
  private readonly disconnectEmitter = new Emitter<RemoteDisconnectEvent>();
  readonly onDidDisconnect = this.disconnectEmitter.event;

  constructor(options: SSHBackendOptions) {
    this.config = buildSSHConnectConfig({
      host: options.host,
      port: options.port,
      username: options.username,
      privateKey: options.privateKey,
      passphrase: options.privateKeyPassphrase,
      password: options.password,
      agent: options.agent,
    });
  }

  private assertNotDisposed(): void {
    if (this.state === "disposed") {
      throw new Error("SSH backend 已释放，无法重新建立连接");
    }
  }

  private async ensureConnected(): Promise<void> {
    this.assertNotDisposed();
    if (this.state === "ready") return;
    if (typeof this.state === "object") return this.state.promise;

    // 窗口 Host 重连时沿用 backend，但不能复用 ssh2 Client：上一轮 socket 的
    // error/end/close 可能晚于下一轮 connect，甚至误拒绝新一轮等待者。
    if (this.state === "closed") this.client = new SSHClient();
    const client = this.client;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((onReady, onError) => {
      resolve = onReady;
      reject = onError;
    });
    const fail = (error: Error) => {
      detachAuth();
      this.state = "closed";
      reject(error);
      client.destroy();
    };
    const ready = () => {
      detachAuth();
      this.state = "ready";
      resolve();
    };
    const changePassword = () =>
      fail(new SSHAuthenticationError("SSH 认证失败：请先通过其他 SSH 客户端修改密码"));
    const respond = this.config.password
      ? createKeyboardInteractiveResponder(this.config.password, fail)
      : undefined;
    const detachAuth = () => {
      client.off("ready", ready);
      client.off("change password", changePassword);
      if (respond) client.off("keyboard-interactive", respond);
    };

    const disconnected = (reason: RemoteDisconnectReason, cause?: unknown) => {
      if (client !== this.client || this.state === "closed" || this.state === "disposed") return;
      const error = reason === "error" ? normalizeSSHConnectError(cause) : undefined;
      // ssh2 收到标头后可能只发 end/close，同时清除握手超时。必须主动结束认证。
      if (this.state !== "ready") {
        fail(error ?? new Error("SSH 认证完成前连接已关闭"));
        return;
      }
      this.state = "closed";
      this.homeDirPromise = null;
      if (error) client.destroy();
      this.disconnectEmitter.fire(error ? { reason, error } : { reason });
    };

    this.state = { promise, fail };
    // 常驻 error 监听保留到 client 被回收，吸收取消、断开后的迟到错误，避免 Host 崩溃。
    client.on("error", (error) => disconnected("error", error));
    client.once("end", () => disconnected("end"));
    client.once("close", () => disconnected("close"));
    client.once("ready", ready);
    if (respond) {
      this.config.authHandler = createPasswordAuthHandler(this.config);
      client.on("keyboard-interactive", respond);
      client.once("change password", changePassword);
    }
    if (resolveZCodeRuntimeEnv(process.env) === "development") {
      // ssh2 的原始 debug 包含服务器文本、地址和错误详情，只记录可信的阶段。
      client.once("handshake", () => console.debug("[ssh] 密钥交换完成"));
    }
    try {
      client.connect(this.config);
    } catch (error) {
      fail(normalizeSSHConnectError(error));
    }
    return promise;
  }

  async detect(): Promise<RemoteEnvironment> {
    await this.ensureConnected();
    const reportedPlatform = normalizeRemotePlatform(await this.execSimple("uname -s"));
    const arch = normalizeRemoteArch(await this.execSimple("uname -m"));
    const kernelOstype = await this.readKernelOstype();
    const platform = resolveRemotePlatform(reportedPlatform, kernelOstype);

    if (platform !== reportedPlatform) {
      console.warn(
        `[ssh] detect: uname reported ${reportedPlatform}, but kernel ostype is ${kernelOstype}; fallback to ${platform}`,
      );
    }

    return { platform, arch };
  }

  /**
   * 每次 SFTP 上传只认首个终态：写流先 close → 成功；通道先 close → 失败；先取消 → AbortError。
   * 只有建会话或写入报错才可回退 exec；通道中断和取消都不能让本次或后续上传降级。
   */
  async upload(
    localPath: string,
    remotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    throwIfUploadAborted(options?.signal);
    await this.ensureConnected();
    this.assertNotDisposed();
    const resolved = await this.resolveRemotePath(remotePath);
    throwIfUploadAborted(options?.signal);
    this.assertNotDisposed();
    const uploadLabel = formatSSHUploadLabel(resolved);
    console.log(`[ssh] upload: resolved ${uploadLabel} to ${resolved}`);
    const dir = posix.dirname(resolved);
    await this.execSimple(`mkdir -p ${quotePosixShellArg(dir)}`);

    if (this.execUploadOnly) {
      // exec-only 只缓存传输能力，不能丢掉每次上传独立的取消信号与进度回调；
      // 否则首次 SFTP 降级后的后续资源会脱离连接取消流程，并让 UI 停止更新进度。
      await this.uploadViaExec(localPath, resolved, options);
      return;
    }

    try {
      await this.uploadViaSftp(localPath, resolved, options);
    } catch (error) {
      if (!this.shouldFallbackToExecUpload(error)) {
        throw error;
      }

      // 某些网关 / 跳板 SSH 会把 exec 与 SFTP 落到不同的文件系统视图。
      // 这类场景下，前面的 `mkdir -p` 已经证明 shell 视图可写，但 SFTP 往同一路径写文件仍会报 NO_SUCH_FILE。
      // 这里回退到 `cat > file`，强制复用已验证可用的 shell 通道，避免把“网关不支持 SFTP 直写”误判成连接失败。
      // 同一个 backend 后续继续试 SFTP 只会重复失败并刷日志，因此在首次能力失败后记住 exec-only 状态；
      // 新连接会创建新的 backend，自然会重新探测 SFTP 能力。
      this.execUploadOnly = true;
      console.warn(
        `[ssh] upload: switching ${uploadLabel} from sftp to exec pipe after ${this.describeUploadFailure(error)}`,
      );
      await this.uploadViaExec(localPath, resolved, options);
    }
  }

  async exec(command: string): Promise<StdioStream> {
    await this.ensureConnected();
    // ensureConnected 的 await 与真正创建 channel 之间允许取消屏障插入，必须再次校验。
    this.assertNotDisposed();
    return new Promise((resolve, reject) => {
      // SSH exec 会先交给远端用户的默认 shell；fish 会把部署脚本里的 `download=` 等 POSIX 语法当成错误。
      // 在 SSH 边界统一进入 /bin/sh，保证 remote deploy、preflight 和 server 启动脚本都按项目声明的 POSIX shell 语义执行。
      this.client.exec(buildPosixShellExecCommand(command), (err, channel) => {
        if (err) return reject(err);

        const onClose = createCloseEventController();
        let fired = false;
        const fireOnce = (code: number) => {
          if (fired) return;
          fired = true;
          // remote deploy 会执行大量短命令，成功退出的 code=0 日志没有排查价值且会刷屏。
          // 这里只保留失败退出码，正常流程由上层的阶段日志和进度日志表达。
          if (code !== 0) {
            console.warn(`[ssh] exec channel failed: code=${code}`);
          }
          onClose.fire(code);
        };

        // ssh2 channels may fire 'exit' before 'close', or sometimes
        // only one of them. Listen to both to be safe.
        const finish = (code?: number | null, signal?: string) =>
          fireOnce(resolveRemoteExitCode(code, signal));
        channel.on("exit", finish);
        channel.on("close", finish);

        resolve({
          stdin: channel.stdin,
          stdout: channel,
          stderr: channel.stderr,
          onClose: onClose.event,
        });
      });
    });
  }

  async exists(remotePath: string): Promise<boolean> {
    try {
      const resolvedRemotePath = await this.resolveRemotePath(remotePath);
      const result = await this.execSimple(
        `test -f ${quotePosixShellArg(resolvedRemotePath)} && printf OK`,
      );
      return result.trim() === "OK";
    } catch {
      return false;
    }
  }

  async readFile(remotePath: string): Promise<string> {
    const resolvedRemotePath = await this.resolveRemotePath(remotePath);
    return this.execSimple(`cat ${quotePosixShellArg(resolvedRemotePath)}`);
  }

  /**
   * 打开一条到远端回环端口的字节通道（direct-tcpip）。
   *
   * 常驻 daemon 只监听远端 127.0.0.1（server-core/http.ts 硬编码回环），桌面唯一能到达它的
   * 方式就是复用这条 SSH 连接做端口转发；本方法每次调用开一条新通道（调用方按请求粒度使用）。
   */
  async openTcpipChannel(destination: { host: string; port: number }): Promise<Duplex> {
    await this.ensureConnected();
    this.assertNotDisposed();
    return await new Promise((resolve, reject) => {
      // srcIP/srcPort 只是 direct-tcpip 的发起方标记，对端不做校验；用回环占位即可。
      this.client.forwardOut(
        "127.0.0.1",
        0,
        destination.host,
        destination.port,
        (error, channel) => {
          if (error) {
            reject(
              new Error(
                "SSH direct-tcpip to " +
                  destination.host +
                  ":" +
                  destination.port +
                  " failed: " +
                  (error instanceof Error ? error.message : String(error)),
              ),
            );
            return;
          }
          resolve(channel as unknown as Duplex);
        },
      );
    });
  }

  /** Execute a simple command and return stdout as string */
  private execSimple(command: string): Promise<string> {
    this.assertNotDisposed();
    return new Promise((resolve, reject) => {
      // execSimple 同样会执行 POSIX 片段（例如 `[ -r ... ]`、变量展开）。
      // 这里和 exec 保持同一层 shell 策略，避免 detect/exists/readFile 在 fish 默认 shell 下先于部署失败。
      this.client.exec(buildPosixShellExecCommand(command), (err, channel) => {
        if (err) return reject(err);
        let stdout = "";
        let stderr = "";
        let done = false;
        let exitCode: number | null = null;

        channel.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        channel.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        const finish = (code: number) => {
          if (done) return;
          done = true;
          if (code !== 0) {
            reject(new Error(`Command failed (code ${code}): ${stderr || stdout}`));
          } else {
            resolve(stdout);
          }
        };

        // ssh2 在短命令场景下可能先发 exit，再异步派发 stdout data。
        // 不能在 exit 事件直接 finish：会把后续 data 丢掉，导致 platform/arch 偶发识别为空。
        // 这里改为只在 close 统一收尾，并优先使用 exit 记录的真实退出码，避免误判成功。
        channel.on("exit", (code: number | null, signal?: string) => {
          exitCode = resolveRemoteExitCode(code, signal);
        });
        channel.on("close", (code?: number | null, signal?: string) => {
          finish(exitCode ?? resolveRemoteExitCode(code, signal));
        });
      });
    });
  }

  private async resolveHomeDir(): Promise<string> {
    if (this.homeDirPromise) {
      return this.homeDirPromise;
    }

    this.homeDirPromise = this.execSimple('printf %s "$HOME"').then((homeDir) => homeDir.trim());
    return this.homeDirPromise;
  }

  private async readKernelOstype(): Promise<string> {
    try {
      return (
        await this.execSimple(
          "if [ -r /proc/sys/kernel/ostype ]; then cat /proc/sys/kernel/ostype; fi",
        )
      ).trim();
    } catch {
      return "";
    }
  }

  private shouldFallbackToExecUpload(error: unknown): boolean {
    const uploadFailureKind = (error as SSHUploadFailure | undefined)?.uploadFailureKind;
    return uploadFailureKind === "sftp-session" || uploadFailureKind === "sftp-write";
  }

  private describeUploadFailure(error: unknown): string {
    const uploadFailureKind = (error as SSHUploadFailure | undefined)?.uploadFailureKind;
    const errorLabel = formatSSHUploadError(error);
    return uploadFailureKind ? `${uploadFailureKind} failure (${errorLabel})` : errorLabel;
  }

  private async uploadViaSftp(
    localPath: string,
    resolvedRemotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    throwIfUploadAborted(options?.signal);
    this.assertNotDisposed();
    const uploadLabel = formatSSHUploadLabel(resolvedRemotePath);
    const totalBytes = await readLocalFileSize(localPath);
    const progressReporter = createSSHUploadProgressReporter("sftp", uploadLabel, totalBytes);
    const reportProgress = (uploadedBytes: number, force: boolean) => {
      progressReporter(uploadedBytes, force);
      options?.onProgress?.({ uploadedBytes, totalBytes: totalBytes ?? 0 });
    };

    return new Promise((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          // session/write 失败会由 upload() 统一降级并记录一次 warn；这里若先记 error，
          // 同一个可恢复事件会同时出现 error + warn，误导为部署失败。
          reject(markSSHUploadFailure(err, "sftp-session", "Failed to open SFTP session"));
          return;
        }
        console.log(
          `[ssh] upload: started via sftp for ${uploadLabel} (${localPath} -> ${resolvedRemotePath})`,
        );

        const readStream = createReadStream(localPath);
        const writeStream = sftp.createWriteStream(resolvedRemotePath);
        let transferredBytes = 0;
        let settled = false;

        const resolveOnce = () => {
          if (settled) {
            return;
          }
          settled = true;
          options?.signal?.removeEventListener("abort", abortOnce);
          reportProgress(transferredBytes, true);
          console.log(`[ssh] upload: completed via sftp for ${uploadLabel}`);
          sftp.end();
          resolve();
        };

        const rejectOnce = (error: unknown, kind: SSHUploadFailureKind, message: string) => {
          if (settled) {
            return;
          }
          settled = true;
          options?.signal?.removeEventListener("abort", abortOnce);
          // SFTP 失败后如果不立刻停掉本地 read stream，它仍会继续把文件读到 100%，
          // UI 就会在已经切到 exec pipe 之后还刷出一串虚假的 `[sftp] upload progress`。
          // 这里在失败瞬间主动停掉两端 stream，保证第一种上传方式的进度日志立即停止。
          // 注意不要把原始 error 再次喂给 destroy，否则清理路径本身会再冒出一轮重复 error 日志。
          readStream.unpipe(writeStream);
          readStream.destroy();
          const destroyableWriteStream = writeStream as NodeJS.WritableStream & {
            destroy?: (error?: Error) => void;
          };
          if (typeof destroyableWriteStream.destroy === "function") {
            destroyableWriteStream.destroy();
          }
          sftp.end();
          reject(markSSHUploadFailure(error, kind, message));
        };

        const abortOnce = () => {
          rejectOnce(createUploadAbortError(), "aborted", "Remote upload canceled");
        };
        if (options?.signal?.aborted) {
          abortOnce();
          return;
        }
        options?.signal?.addEventListener("abort", abortOnce, { once: true });

        readStream.on("data", (chunk: Buffer) => {
          if (settled) {
            return;
          }
          transferredBytes += chunk.length;
          reportProgress(transferredBytes, false);
        });
        writeStream.on("close", resolveOnce);
        // 断线时 ssh2 先 destroy 写流再回调 WRITE 错误，Node 可能丢弃该错误；
        // SFTP CLOSE 又等不到回复，写流也不发 close。直接监听通道，不能让部署一直等写流。
        // 正常完成和取消都先置 settled 再调用 sftp.end()，不会把清理产生的 close 当作断线。
        sftp.once("close", () => {
          if (!settled) {
            rejectOnce(
              undefined,
              "sftp-channel-closed",
              `SFTP channel closed before ${uploadLabel} finished uploading`,
            );
          }
        });
        writeStream.on("error", (error: Error) => {
          rejectOnce(error, "sftp-write", `Failed to write ${resolvedRemotePath} over SFTP`);
        });
        readStream.on("error", (error: Error) => {
          if (settled) {
            return;
          }
          console.error(
            `[ssh] upload: local read failed for ${uploadLabel}: ${formatSSHUploadError(error)}`,
          );
          rejectOnce(error, "local-read", `Failed to read local file ${localPath}`);
        });
        readStream.pipe(writeStream);
      });
    });
  }

  private async uploadViaExec(
    localPath: string,
    resolvedRemotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    const uploadLabel = formatSSHUploadLabel(resolvedRemotePath);
    const totalBytes = await readLocalFileSize(localPath);
    const progressReporter = createSSHUploadProgressReporter("exec", uploadLabel, totalBytes);
    const reportProgress = (uploadedBytes: number, force: boolean) => {
      progressReporter(uploadedBytes, force);
      options?.onProgress?.({ uploadedBytes, totalBytes: totalBytes ?? 0 });
    };
    throwIfUploadAborted(options?.signal);
    const parentDir = posix.dirname(resolvedRemotePath);
    const command = `mkdir -p ${quotePosixShellArg(parentDir)} && cat > ${quotePosixShellArg(resolvedRemotePath)}`;
    console.log(
      `[ssh] upload: started via exec pipe for ${uploadLabel} (${localPath} -> ${resolvedRemotePath})`,
    );
    const stream = await this.exec(command);

    await new Promise<void>((resolve, reject) => {
      const readStream = createReadStream(localPath);
      const stdin = stream.stdin;
      let transferredBytes = 0;
      let settled = false;

      const finishWithError = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        options?.signal?.removeEventListener("abort", abortOnce);
        readStream.destroy();
        const destroyableStdin = stdin as NodeJS.WritableStream & {
          destroy?: (reason?: Error) => void;
        };
        if (typeof destroyableStdin.destroy === "function") {
          destroyableStdin.destroy(error);
        } else {
          stdin.end();
        }
        reject(error);
      };

      const abortOnce = () => finishWithError(createUploadAbortError());
      if (options?.signal?.aborted) {
        abortOnce();
        return;
      }
      options?.signal?.addEventListener("abort", abortOnce, { once: true });

      readStream.on("error", (error) => finishWithError(error));
      readStream.on("data", (chunk: Buffer) => {
        transferredBytes += chunk.length;
        reportProgress(transferredBytes, false);
      });
      stdin.on("error", (error: Error) => finishWithError(error));
      readStream.pipe(stdin);
      stream.onClose((code) => {
        if (settled) {
          return;
        }
        settled = true;
        options?.signal?.removeEventListener("abort", abortOnce);
        reportProgress(transferredBytes, true);
        if (code !== 0) {
          console.error(`[ssh] upload: exec pipe failed for ${uploadLabel}: exit code ${code}`);
          reject(new Error(`SSH exec upload failed with exit code ${code}`));
          return;
        }
        console.log(`[ssh] upload: completed via exec pipe for ${uploadLabel}`);
        resolve();
      });
    });
  }

  private async resolveRemotePath(remotePath: string): Promise<string> {
    const homeDir = await this.resolveHomeDir();
    return resolvePosixHomePath(remotePath, homeDir);
  }

  dispose(): void {
    if (this.state === "disposed") return;
    const state = this.state;
    if (typeof state === "object") {
      state.fail(new Error("SSH backend 已释放，无法重新建立连接"));
    }
    this.state = "disposed";
    if (state === "ready") this.client.end();
    this.disconnectEmitter.dispose();
  }
}
