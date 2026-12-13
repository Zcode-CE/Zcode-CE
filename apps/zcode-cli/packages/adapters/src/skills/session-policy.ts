import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  resolveDisabledSkillPaths,
  skillProjectConfigCandidates,
  type SkillWorkspace,
} from "@zcode/shared/skill-path-policy";
import { parseConfigFileToRuntimePatchWithDiagnostics } from "../config/schema.js";

/** 只读会话启动时确定的配置文件。工作区、插件准入和功能门不随刷新扩大。 */
export interface SkillSessionOptions {
  workingDirectory: string;
  userRoots?: readonly string[];
  projectRoots?: readonly string[];
  userConfigPath?: string;
  projectConfigPaths: readonly string[];
  explicitProjectConfigPath?: string;
}

/** 通用配置沿打开路径向上发现；若入口跨仓库链接，只为技能重建真实祖先的配置层。 */
export async function resolveSkillSession(
  session: SkillSessionOptions,
  workspace: SkillWorkspace | null,
): Promise<SkillSessionOptions> {
  if (!workspace || workspace.physicalDirectory === resolve(session.workingDirectory))
    return session;
  const paths = new Set(skillProjectConfigCandidates(workspace));
  if (session.explicitProjectConfigPath) paths.add(session.explicitProjectConfigPath);
  const projectConfigPaths: string[] = [];
  let projectRoots: readonly string[] | undefined;
  for (const path of paths) {
    try {
      const { config } = parseConfigFileToRuntimePatchWithDiagnostics(
        JSON.parse(await readFile(path, "utf8")),
      );
      projectRoots = config.skills?.roots ?? projectRoots;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      // 损坏的文件仍进刷新列表；读取限制时拒绝，修正后不增加启动时未获准的根。
    }
    projectConfigPaths.push(path);
  }
  return { ...session, projectConfigPaths, projectRoots };
}

export async function readSkillRestrictions(
  fixedDisabledPaths: readonly string[],
  session?: SkillSessionOptions,
) {
  const disabled = new Set(fixedDisabledPaths);
  const disabledPlugins = new Set<string>();
  const suppressedBuiltins = new Set<string>();
  let enabled = true;
  let pluginsEnabled = true;

  // 不能重新走启动装配：它会执行配置迁移、装配插件，并可能采纳运行中新增的根。
  // 这里只消费现有 schema 的禁用信号，项目文件不能解除用户禁用或工作流门。
  if (session) {
    for (const path of [session.userConfigPath, ...session.projectConfigPaths]) {
      if (!path) continue;
      try {
        const { config } = parseConfigFileToRuntimePatchWithDiagnostics(
          JSON.parse(await readFile(path, "utf8")),
        );
        if (config.features?.skill === false || config.skills?.enabled === false) enabled = false;
        if (config.plugins?.enabled === false) pluginsEnabled = false;
        for (const [file, value] of Object.entries(config.skillOverrides ?? {})) {
          if (value.enable === false) disabled.add(file);
        }
        for (const [id, active] of Object.entries(config.plugins?.enabledPlugins ?? {})) {
          if (!active) disabledPlugins.add(id);
        }
        for (const id of config.plugins?.suppressedBuiltins ?? []) suppressedBuiltins.add(id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        // 不能把损坏的配置当作允许全部技能，也不把 JSON 解析错误中的原文交给模型。
        throw new Error(`Cannot read skill configuration: ${path}`, { cause: error });
      }
    }
  }

  // 软链接可能在会话期间换目标；扫描路径与真实路径均禁用，不能沿用启动时的映射。
  const disabledPaths = await resolveDisabledSkillPaths(disabled);
  return { enabled, pluginsEnabled, disabledPaths, disabledPlugins, suppressedBuiltins };
}
