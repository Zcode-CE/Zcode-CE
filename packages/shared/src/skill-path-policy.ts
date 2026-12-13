// Node 专用：CLI 和设置服务必须用同一条真实路径边界，不能按字符串前缀或配置值猜来源。
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";

const toggle = z.object({ enable: z.boolean().optional() });

/** CLI 全配置与设置服务的技能投影必须接受同样的字段。 */
export const skillsSchema = z
  .object({
    enabled: z.boolean().optional(),
    includeInstructions: z.boolean().optional(),
    metadataBudget: z.number().finite().positive().optional(),
    roots: z.array(z.string()).optional(),
  })
  .catchall(toggle);
export const skillOverridesSchema = z.record(z.string(), toggle.passthrough());

export interface SkillWorkspace {
  /** 记录真实工作目录的祖先，不能从一个工作区别名走进另一个仓库。 */
  directories: readonly string[];
  physicalDirectory: string;
  boundary: string;
}

export interface LocalSkillRoot {
  path: string;
  source: "zcode" | "agents";
  scope: "project" | "user";
  /** 在会话开始时解析一次，不随根或附加目录的链接变化而扩大。 */
  boundary?: string;
}

export async function resolveSkillWorkspace(
  workingDirectory: string,
): Promise<SkillWorkspace | null> {
  const start = await realpath(workingDirectory).catch(() => undefined);
  if (!start) return null;
  const directories = [resolve(workingDirectory)];
  let current = start;
  while (true) {
    try {
      const marker = await lstat(join(current, ".git"));
      if (marker.isDirectory() || marker.isFile()) {
        return { directories, physicalDirectory: start, boundary: current };
      }
    } catch (error) {
      // 无权判断近处标记时不可继续向上扩大范围。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
    directories.push(current);
  }
  return { directories: [resolve(workingDirectory)], physicalDirectory: start, boundary: start };
}

export function skillProjectConfigCandidates(workspace: SkillWorkspace): string[] {
  return workspace.directories
    .toReversed()
    .flatMap((dir) => [join(dir, "zcode.json"), join(dir, ".zcode", "config.json")]);
}

/** 两层声明根分别准入；`~/`、绝对路径和相对路径只是写法，不携带用户授权。 */
export async function resolveLocalSkillRoots(
  workspace: SkillWorkspace | null,
  options: {
    workingDirectory: string;
    homeDirectory: string;
    userRoots?: readonly string[];
    projectRoots?: readonly string[];
    additionalDirectories?: readonly string[];
    includeUser?: boolean;
    includeStandard?: boolean;
  },
): Promise<LocalSkillRoot[]> {
  const roots: LocalSkillRoot[] = [];
  const addConfigured = (paths: readonly string[], boundary?: string) => {
    for (const raw of paths) {
      const path = raw.startsWith("~/")
        ? join(options.homeDirectory, raw.slice(2))
        : resolve(workspace?.physicalDirectory ?? options.workingDirectory, raw);
      roots.push({ path, scope: boundary ? "project" : "user", source: "zcode", boundary });
    }
  };
  const addStandard = (dir: string, boundary?: string) => {
    const scope = boundary ? "project" : "user";
    roots.push(
      { path: join(dir, ".zcode", "skills"), scope, source: "zcode", boundary },
      { path: join(dir, ".agents", "skills"), scope, source: "agents", boundary },
    );
  };
  if (options.includeUser !== false) addConfigured(options.userRoots ?? []);
  if (workspace) addConfigured(options.projectRoots ?? [], workspace.boundary);
  if (options.includeStandard !== false) {
    if (options.includeUser !== false) addStandard(options.homeDirectory);
    if (workspace) {
      for (const dir of workspace.directories) addStandard(dir, workspace.boundary);
    }
  }
  if (options.additionalDirectories?.length) {
    const seen = new Set([resolve(options.workingDirectory)]);
    for (const value of options.additionalDirectories) {
      const dir = resolve(options.workingDirectory, value);
      if (seen.has(dir)) continue;
      seen.add(dir);
      // 只允许用户选择的目录本身，不能像主工作区一样向上查找、也不能互借范围。
      const boundary = await realpath(dir).catch(() => undefined);
      if (boundary) addStandard(dir, boundary);
    }
  }
  return roots;
}

export async function resolveSkillPath(path: string, boundary?: string): Promise<string> {
  const canonical = await realpath(path);
  if (boundary) {
    const delta = relative(boundary, canonical);
    if (delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
      throw new Error(`Skill path is outside the approved directory: ${path}`);
    }
  }
  return canonical;
}

/** 同一次读取的元数据和正文共享字节；扫描后不可再凭未经检查的原始路径重开文件。 */
export async function readSkillFile(
  path: string,
  root: { path: string; boundary?: string },
  disabled?: ReadonlySet<string>,
): Promise<{ canonical: string; bytes: Buffer } | undefined> {
  if (disabled?.has(resolve(path))) return undefined;
  if (root.boundary) {
    // 即使文件最终指回树内，也不能从换链后的外部根或子目录加载。
    await resolveSkillPath(root.path, root.boundary);
    const dir = dirname(path);
    if (dir !== root.path) await resolveSkillPath(dir, root.boundary);
  }
  const canonical = await resolveSkillPath(path, root.boundary);
  if (disabled?.has(canonical)) return undefined;
  // 不能用 realpath 检查后再 readFile(path)：链接可能在两次操作之间换靶。只读已核验的
  // 真实文件句柄，并在读之前确认打开的仍是边界内的同一文件（含祖先目录替换）。
  const handle = await open(
    canonical,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return undefined;
    const current = await resolveSkillPath(canonical, root.boundary);
    if (canonical !== current) return undefined;
    const info = await stat(current, { bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino) return undefined;
    return { canonical, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

export async function resolveDisabledSkillPaths(paths: Iterable<string>): Promise<Set<string>> {
  const result = new Set<string>();
  for (const path of paths) {
    const resolved = resolve(path);
    result.add(resolved);
    const canonical = await realpath(resolved).catch(() => undefined);
    if (canonical) result.add(canonical);
  }
  return result;
}
