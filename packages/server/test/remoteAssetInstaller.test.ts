import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Emitter } from "@zcode/rpc";
import type { IRemoteBackend } from "../src/remote/backend.js";
import { fileExists } from "../src/remote/deployShared.js";
import { createTarGzArchive } from "../src/remote/localTarGz.js";
import { resolvePosixHomePath } from "../src/remote/posixShell.js";
import { RemoteDownloadAssetInstaller } from "../src/remote/remoteAssetInstaller.js";

// 只在隔离的 POSIX HOME 运行部署命令。curl 从 file: 发布根读真实归档，不访问网络。
const posixOnly = { skip: process.platform === "win32" };
const plugin = "browser-use-plugin/.zcode-plugin/plugin.json";

async function put(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}

async function fixture(t: TestContext, directory = "packages") {
  const home = await mkdtemp(join(tmpdir(), "remote-asset-installer-"));
  const resolve = (path: string) => resolvePosixHomePath(path, home);
  const backend: IRemoteBackend = {
    detect: async () => ({ platform: "linux", arch: "x64" }),
    exists: (path) => fileExists(resolve(path)),
    readFile: (path) => readFile(resolve(path), "utf8"),
    upload: async () => assert.fail("远端下载不应上传本地文件"),
    async exec(command) {
      const child = spawn("/bin/sh", ["-c", command], {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH },
        detached: true,
      });
      const close = new Emitter<number>();
      child.once("exit", () => {
        // 锁心跳和进度循环的 sleep 可能仍持有管道；只回收该命令的独立进程组。
        try {
          process.kill(-child.pid!, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      });
      child.once("close", (code) => close.fire(code ?? 1));
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        onClose: close.event,
      };
    },
    dispose: () => rm(home, { recursive: true, force: true }),
  };
  t.after(backend.dispose);

  const platformArch = "linux-x64";
  const mount = `glm/${platformArch}`;
  const archive = join(home, "glm.tar.gz");
  await put(join(home, "release", directory, plugin), "new plugin");
  await put(join(home, "release/zcode.cjs"), "new entry");
  await createTarGzArchive(archive, [
    { sourcePath: join(home, "release", directory), archivePath: directory },
    { sourcePath: join(home, "release/zcode.cjs"), archivePath: "zcode.cjs" },
  ]);
  const sha256 = createHash("sha256")
    .update(await readFile(archive))
    .digest("hex");
  const component = { id: "glm", version: "1", sha256, artifactPath: "glm.tar.gz", mount };
  const cache = join(home, ".zcode/server/asset-cache/components", platformArch, "glm", sha256);
  await put(join(cache, ".ready"), "ready");
  await put(join(cache, "zcode.cjs"), "cached entry");
  const log = (...args: unknown[]) => t.diagnostic(args.join(" "));
  const installer = new RemoteDownloadAssetInstaller(
    backend,
    { platformArch, version: "1" },
    { download: "curl", sha256: "openssl", tar: "tar" },
    { log, logWarn: log },
    Promise.resolve({
      manifest: { schemaVersion: 1, appVersion: "1", platformArch, components: [component] },
      releaseBaseCandidatesForComponents: [pathToFileURL(home).href],
    }),
  );
  const remoteDir = join(home, "live/packages");
  const remotePath = join(home, "live/zcode.cjs");
  return {
    archive,
    cache,
    cachedPlugin: join(cache, directory, plugin),
    async entry(forceRefresh = false) {
      await installer.installFile({
        componentId: "glm",
        sourceRelativePath: `${mount}/zcode.cjs`,
        remotePath,
        forceRefresh,
      });
      return readFile(remotePath, "utf8");
    },
    async plugins(forceRefresh = false) {
      await installer.installDirectory({
        componentId: "glm",
        sourceRelativePath: `${mount}/${directory}`,
        remoteDir,
        requiredRelativePaths: [plugin],
        forceRefresh,
      });
      return readFile(join(remoteDir, plugin), "utf8");
    },
  };
}

test("入口和挂载子目录共用完整的远端缓存，发布根离线仍能恢复插件", posixOnly, async (t) => {
  const asset = await fixture(t);
  await put(asset.cachedPlugin, "cached plugin");
  await unlink(asset.archive);
  assert.equal(await asset.entry(), "cached entry");
  assert.equal(await asset.plugins(), "cached plugin");
});

test("挂载子目录损坏时重新下载；组件根下的同名文件不能掩盖缺失", posixOnly, async (t) => {
  const asset = await fixture(t, "other/packages");
  await put(join(asset.cache, plugin), "wrong root");
  assert.equal(await asset.plugins(), "new plugin");
  assert.equal(await readFile(asset.cachedPlugin, "utf8"), "new plugin");
  assert.equal(await asset.entry(), "new entry");
});

test("同一安装器强刷入口后，插件复用本次下载的组件", posixOnly, async (t) => {
  const asset = await fixture(t);
  await put(asset.cachedPlugin, "cached plugin");
  assert.equal(await asset.entry(true), "new entry");
  await unlink(asset.archive);
  assert.equal(await asset.plugins(true), "new plugin");
});
