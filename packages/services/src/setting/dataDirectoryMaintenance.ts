import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { withFileLock } from "@zcode/shared/node";
import { resolveCredentialsFilePathIn } from "@zcode/shared/credential-paths";
import { verifyCredentialCopy } from "../credential/verifyCredentialCopy.js";
import { atomicWriteText, readJsonObjectFileForUpdate } from "../fs/atomicFileUtils.js";
import { getDataBaseDir, getDefaultDataBaseDir, validateDataBaseDirTarget } from "../paths.js";
import {
  containsDataPath,
  inspectDataPath,
  snapshotDataDirectory,
  syncDataDirectory,
} from "./dataDirectorySnapshot.js";
import { getSettingsFile } from "./settingService.js";

export type DataDirectoryAction = { kind: "move"; baseDir: string } | { kind: "clear" };

function unsafe(code = "DATA_DIRECTORY_UNSAFE"): never {
  throw Object.assign(new Error(code), { code });
}

async function inspectRoot(base: string) {
  // 拒绝能伪造确认框换行或显示顺序的路径。
  if (
    !isAbsolute(base) ||
    base !== base.trim() ||
    /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(base)
  )
    unsafe();
  const canonical = await realpath(base);
  const parent = join(canonical, ".zcode");
  const path = join(parent, "v2");
  const folder = await inspectDataPath(parent);
  if (folder && !folder.isDirectory()) unsafe();
  const root = folder && (await inspectDataPath(path));
  if (root && !root.isDirectory()) unsafe();
  return { base: canonical, path, id: root && `${root.dev}:${root.ino}` };
}

async function checkTarget(
  base: string,
  source: string,
  bootstrap: string,
  appInstallDir?: string,
) {
  const target = await inspectRoot(base);
  const validation = validateDataBaseDirTarget(target.base, { appInstallDir });
  if (!validation.ok) unsafe(validation.code);
  if (containsDataPath(source, target.path) || containsDataPath(target.path, source)) unsafe();
  if (target.id) {
    const entries = await readdir(target.path);
    const home = relative(target.path, dirname(bootstrap)) === "";
    if (
      entries.some((name) => !(home && (name === "setting.json" || name === "setting.json.lock")))
    ) {
      unsafe("DATA_DIRECTORY_NOT_EMPTY");
    }
  }
  return target.path;
}

/** 只读预检。确认关窗后必须重新核对目录身份，不能把对旧路径的授权用于替换后的目录。 */
export async function prepareDataDirectoryMaintenance(
  action: DataDirectoryAction,
  appInstallDir?: string,
) {
  const sourceBase = getDataBaseDir();
  const { path: source, id } = await inspectRoot(sourceBase);
  if (!id) unsafe();
  const settings = getSettingsFile();
  const checkSelection = async () => {
    const file = await inspectDataPath(settings);
    if (file && !file.isFile()) unsafe();
    const current = await readJsonObjectFileForUpdate(settings);
    const selected = current.dataBaseDir ?? getDefaultDataBaseDir();
    if (typeof selected !== "string" || relative(selected, sourceBase) !== "") unsafe();
    const actual = await inspectRoot(sourceBase);
    if (source !== actual.path || actual.id !== id) unsafe();
    return current;
  };
  await checkSelection();
  if (action.kind === "clear") {
    return {
      source,
      async execute() {
        await checkSelection();
        await rm(source, { recursive: true });
        await syncDataDirectory(dirname(source));
      },
    };
  }

  const base = action.baseDir;
  if (!isAbsolute(base) || resolve(base) !== base) unsafe();
  const target = await checkTarget(base, source, settings, appInstallDir);
  const checkDestination = async () => {
    if ((await checkTarget(base, source, settings, appInstallDir)) !== target) unsafe();
  };
  return {
    source,
    target,
    async execute() {
      await checkSelection();
      await checkDestination();
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const stage = await mkdtemp(join(dirname(target), ".v2-migration-"));
      let staged = true;
      try {
        await snapshotDataDirectory(source, stage);
        // 复制耗时不占用启动设置锁。拿锁后只发布已验证的快照、核对密钥、提交指针。
        await withFileLock(settings, async () => {
          await checkSelection();
          await checkDestination();
          await mkdir(target, { recursive: true, mode: 0o700 });
          const destination = await inspectRoot(base);
          if (!destination.id || destination.path !== target) unsafe();
          const published = new Map<string, BigIntStats>();
          const isPublished = async (name: string, entry: BigIntStats) => {
            const current = await inspectDataPath(join(target, name));
            // 跨目录 rename 可改变 ctime；同卷身份与内容时间戳应保持稳定。
            return (
              current?.dev === entry.dev &&
              current.ino === entry.ino &&
              current.size === entry.size &&
              current.mtimeNs === entry.mtimeNs
            );
          };
          try {
            for (const name of await readdir(stage)) {
              const from = join(stage, name);
              const to = join(target, name);
              const entry = await lstat(from, { bigint: true });
              if (await inspectDataPath(to)) unsafe("DATA_DIRECTORY_NOT_EMPTY");
              await rename(from, to);
              published.set(name, entry);
            }
            // 系统密钥按凭据文件的绝对路径命名，不能在临时目录验收。
            await verifyCredentialCopy(
              resolveCredentialsFilePathIn(sourceBase),
              resolveCredentialsFilePathIn(base),
            );
            const current = await checkSelection();
            // 先清空暂存目录，成功提交之后不再进行可能把成功误报为失败的清理。
            await rmdir(stage);
            staged = false;
            // rename 只保证可见性。目标和可能新建的两级目录必须先于启动指针落盘。
            await syncDataDirectory(target);
            await syncDataDirectory(dirname(target));
            await syncDataDirectory(dirname(dirname(target)));
            const dataBaseDir = relative(base, getDefaultDataBaseDir()) ? base : undefined;
            await atomicWriteText(settings, JSON.stringify({ ...current, dataBaseDir }, null, 2), {
              useFileLock: false,
              flushBeforeRename: true,
              async beforeRename() {
                // 验密钥和同步期间仍可能有顶层文件被移走。不能把残缺目标设为新根。
                const actual = await inspectRoot(base);
                if (actual.path !== target || actual.id !== destination.id) unsafe();
                for (const [name, entry] of published) {
                  if (!(await isPublished(name, entry))) unsafe();
                }
              },
            });
          } catch (error) {
            // 启动指针未提交：只撤回本次移出的原件，绝不递归清理用户选择的目标。
            if (!staged) {
              await mkdir(stage, { mode: 0o700 });
              staged = true;
            }
            const actual = await inspectRoot(base);
            if (actual.path === target && actual.id === destination.id) {
              for (const [name, entry] of published) {
                if (await isPublished(name, entry))
                  await rename(join(target, name), join(stage, name));
              }
            }
            throw error;
          }
          // 指针已替换，目录同步异常时新根可能已经生效。不能回到上方的撤回分支。
          try {
            await syncDataDirectory(dirname(settings));
          } catch (cause) {
            throw Object.assign(new Error("Cannot verify data directory commit", { cause }), {
              code: "DATA_DIRECTORY_COMMIT_UNCERTAIN",
            });
          }
        });
      } finally {
        if (staged) await rm(stage, { recursive: true, force: true });
      }
    },
  };
}
