import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  resolveDisabledSkillPaths,
  resolveLocalSkillRoots,
  resolveSkillWorkspace,
  skillOverridesSchema,
  skillProjectConfigCandidates,
  skillsSchema,
} from "@zcode/shared/skill-path-policy";

const skillConfig = z.looseObject({
  features: z.object({ skill: z.boolean().optional() }).optional(),
  skill: skillOverridesSchema.optional(),
  skills: skillsSchema.optional(),
});

export async function resolveSettingsSkillSources(
  workingDirectory: string,
  homeDirectory: string,
  userConfigPath: string,
  includeUser: boolean,
) {
  let enabled = true;
  const disabled = new Set<string>();
  async function readLayer(path: string) {
    try {
      const config = skillConfig.parse(JSON.parse(await readFile(path, "utf8")));
      if (config.features?.skill === false || config.skills?.enabled === false) enabled = false;
      for (const [file, value] of Object.entries(config.skill ?? {})) {
        if (value.enable === false) disabled.add(file);
      }
      for (const [file, value] of Object.entries(config.skills ?? {})) {
        if (
          isAbsolute(file) &&
          value &&
          typeof value === "object" &&
          "enable" in value &&
          value.enable === false
        ) {
          disabled.add(file);
        }
      }
      return config;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      // 不能将损坏配置当作默认启用，也不能把 JSON 错误中的配置片段传进诊断。
      throw new Error(`Cannot read skill configuration: ${path}`, { cause: error });
    }
  }

  const workspace = await resolveSkillWorkspace(workingDirectory);
  const user = await readLayer(userConfigPath);
  let projectRoots: string[] | undefined;
  if (workspace) {
    // 从树根到当前目录；每层两种文件依次处理，禁用取并集，根列表按同层优先级替换。
    for (const path of skillProjectConfigCandidates(workspace)) {
      const config = await readLayer(path);
      projectRoots = config?.skills?.roots ?? projectRoots;
    }
  }
  const roots = await resolveLocalSkillRoots(workspace, {
    workingDirectory,
    homeDirectory,
    userRoots: user?.skills?.roots,
    projectRoots,
    includeUser,
  });
  return {
    userConfig: user ?? {},
    roots,
    enabled,
    disabledPaths: await resolveDisabledSkillPaths(disabled),
  };
}
