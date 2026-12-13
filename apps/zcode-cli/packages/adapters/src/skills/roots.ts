import { homedir } from "node:os";
import type { SkillRoot } from "@zcode/contracts";
import {
  resolveLocalSkillRoots,
  resolveSkillWorkspace,
  type SkillWorkspace,
} from "@zcode/shared/skill-path-policy";
import type { SkillSessionOptions } from "./session-policy.js";

const PRIORITY_STEP = 10;

export interface SkillRootResolutionOptions {
  additionalDirectories?: readonly string[];
  homeDirectory?: string;
  /** 直接传入的附加根默认只具有项目权限。用户授权只能来自已分层的配置。 */
  extraRoots?: string[];
  extraResolvedRoots?: SkillRoot[];
  includeZcodeSkills?: boolean;
  session?: SkillSessionOptions;
}

export interface ResolvedSkillRoot extends SkillRoot {
  boundary?: string;
}

export async function resolveDefaultSkillRoots(
  workingDirectory: string,
  options: SkillRootResolutionOptions = {},
  requestedRoots?: readonly SkillRoot[],
  initialWorkspace?: SkillWorkspace | null,
): Promise<ResolvedSkillRoot[]> {
  const workspace =
    initialWorkspace === undefined
      ? await resolveSkillWorkspace(workingDirectory)
      : initialWorkspace;
  const roots: ResolvedSkillRoot[] = [];
  if (!requestedRoots) {
    const local = await resolveLocalSkillRoots(workspace, {
      workingDirectory,
      homeDirectory: options.homeDirectory ?? homedir(),
      includeStandard: options.includeZcodeSkills,
      userRoots: options.session?.userRoots,
      projectRoots: options.session?.projectRoots ?? options.extraRoots,
      additionalDirectories: options.additionalDirectories,
    });
    for (const root of local) {
      roots.push({ ...root, priority: (roots.length + 1) * PRIORITY_STEP });
    }
  }
  for (const root of requestedRoots ?? options.extraResolvedRoots ?? []) {
    if (root.scope === "project" && root.source !== "plugin") {
      if (workspace) roots.push({ ...root, boundary: workspace.boundary });
    } else {
      roots.push(root);
    }
  }
  return roots.sort((a, b) => a.priority - b.priority);
}
