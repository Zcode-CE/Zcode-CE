// Modified by ZCode: CLI 快照和服务端共用只读 Git 策略，进程、环境和失败处理留在各自的执行边界。

// 只查询键名而非命令内容，避免配置值占满输出预算；include 和 includeIf 也参与实际 Git 读取。
export const GIT_FILTER_DISCOVERY_ARGS = [
  "config",
  "--includes",
  "--null",
  "--name-only",
  "--get-regexp",
  "^filter\\..*\\.(clean|smudge|process|required)$",
] as const;

/** null 表示无法可靠发现全部驱动，不能继续运行目标命令。 */
export function parseGitFilterDrivers(
  exitCode: number | null | undefined,
  stdout: string,
): string[] | null {
  if (exitCode === 1 && stdout === "") return [];
  if (exitCode !== 0 || !stdout.endsWith("\0") || stdout.includes("\uFFFD")) return null;

  const drivers = new Set<string>();
  for (const key of stdout.slice(0, -1).split("\0")) {
    // Git 保留 subsection 的大小写，且驱动名可以包含点号和等号。
    const match = /^filter\.(.*)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (!match) return null;
    drivers.add(match[1]!);
  }
  return [...drivers];
}

export function supportsGitConfigCount(version: string): boolean {
  const match = /^git version (\d+)\.(\d+)/i.exec(version);
  return !!match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 31));
}

/** 仅生成本次 Git 子进程的增量配置；保留调用方已设置的 GIT_CONFIG_COUNT 序列。 */
export function buildGitFilterOverrides(
  drivers: readonly string[],
  supportsCount: boolean,
  existingCount = "0",
): { args: string[]; env: Record<string, string> } | null {
  const args: string[] = [];
  const env: Record<string, string> = {};
  let index = Number(existingCount);
  for (const driver of drivers) {
    // 旧版 Git 不识别 GIT_CONFIG_COUNT，-c 又在首个等号处分割，不能让错误的键名绕过覆盖。
    if (!supportsCount && driver.includes("=")) return null;
    for (const setting of ["clean", "process", "smudge", "required"]) {
      const key = `filter.${driver}.${setting}`;
      // 只清空外部命令会使 required=true 的驱动报错，连原文也无法展示。
      const value = setting === "required" ? "false" : "";
      if (supportsCount) {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
        index++;
      } else {
        args.push("-c", `${key}=${value}`);
      }
    }
  }
  if (supportsCount) env.GIT_CONFIG_COUNT = String(index);
  return { args, env };
}
