// CLI 设备侧只读适配器：只验证已有工作树，不创建、修剪或注册 Git 工作树。
import { execFile } from "node:child_process";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const BUCKET = /^[0-9a-f]{4}$/u;
const MAX_LINK_SIZE = 32 * 1024;

export function managedSessionRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.ZCODE_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir(),
    ".zcode",
    "worktrees",
  );
}

async function gitLink(file: string, marker = ""): Promise<string | null> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > MAX_LINK_SIZE) return null;
  const text = (await readFile(file, "utf8")).trimEnd();
  if (!text.startsWith(marker) || text.length === marker.length) return null;
  return resolve(dirname(file), text.slice(marker.length));
}

/** 只有受管目录布局、真实 Git 登记和双向指针同时成立时，才从 cwd 还原源项目。 */
export async function managedSessionProject(
  directory: string,
  root: string,
): Promise<string | null> {
  if (!isAbsolute(directory) || (process.platform !== "win32" && !directory.startsWith(root + sep)))
    return null;
  const [bucket, name, ...subdir] = relative(root, directory).split(sep);
  if (!bucket || !BUCKET.test(bucket) || !name) return null;
  try {
    // 禁止 bucket、工作树或其子目录经符号链接逃出受管根；允许 HOME 本身是链接。
    const canonicalTree = join(await realpath(root), bucket, name);
    if ((await realpath(directory)) !== join(canonicalTree, ...subdir)) return null;
    if (!(await stat(directory)).isDirectory()) return null;
    const marker = join(canonicalTree, ".git");
    const entry = await gitLink(marker, "gitdir: ");
    if (!entry || basename(dirname(entry)) !== "worktrees" || (await realpath(entry)) !== entry)
      return null;
    const common = dirname(dirname(entry));
    const source = dirname(common);
    if (basename(common) !== ".git" || basename(source) !== name) return null;
    if (
      (await gitLink(join(entry, "commondir"))) !== common ||
      (await gitLink(join(entry, "gitdir"))) !== marker
    )
      return null;

    // 仓库自己的登记必须同时确认主 checkout 与当前目录；工作树内伪造 .git 不足以授权。
    const { stdout } = await run(
      "git",
      ["--git-dir", common, "worktree", "list", "--porcelain", "-z"],
      {
        windowsHide: true,
        timeout: 5000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
    );
    let registered = false;
    let primary = false;
    for (const field of stdout.split("\0")) {
      if (!field.startsWith("worktree ")) continue;
      const path = resolve(field.slice("worktree ".length));
      if (path === source) primary = true;
      if (path === canonicalTree) registered = true;
    }
    if (!primary || !registered) return null;
    const project = join(source, ...subdir);
    if ((await realpath(project)) !== project || !(await stat(project)).isDirectory()) return null;
    return project;
  } catch (error) {
    // 已移走、权限不足、Git 不可用或拒绝读取均不构成关联证明；不能改在源目录运行。
    if (error instanceof Error && "code" in error) return null;
    throw error;
  }
}
