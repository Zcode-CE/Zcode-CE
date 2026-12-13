// Modified by ZCode: 初始输入和 hook 改写共用判权逻辑，Memory 路径只能触发重问，不能放行。
import type { CollaborationMode, PermissionRuleset } from "@zcode/contracts";
import { resolveContainedMemoryFilePath } from "../../memory/memory-file-path.js";
import type { ToolEntry } from "../types.js";
import {
  resolveRuntimePermissionCapability,
  resolveRuntimePermissionContext,
} from "./permission-capability.js";
import type { ToolExecutorDeps } from "./types.js";

export function checkToolPermission(
  deps: ToolExecutorDeps,
  entry: ToolEntry,
  toolName: string,
  mode: CollaborationMode,
  input: unknown,
  projectRules: PermissionRuleset | null,
) {
  const context = resolveRuntimePermissionContext(deps);
  const rulePolicy = entry.resolvePermissionRulePolicy?.(input, context);
  const decision = deps.permissionService.checkPermission(
    {
      toolName,
      input,
      riskLevel: entry.metadata.riskLevel,
      mode,
      prePlanMode: deps.sessionModePort?.getPrePlanMode(),
      planEnabled: deps.sessionModePort?.isPlanEnabled?.(),
      // 工作流草稿的相对路径与执行器的工作目录一致。
      workingDirectory: context.workingDirectory,
    },
    resolveRuntimePermissionCapability(entry, input, context),
    projectRules,
    rulePolicy,
  );
  return { decision, rulePolicy };
}

// 这里检查整个记忆目录，不能限于后台提取与整理允许写入的 Markdown 子集。
export function targetsMemoryFile(
  deps: ToolExecutorDeps,
  toolName: string,
  input: unknown,
): boolean {
  if (toolName !== "Write" && toolName !== "Edit") return false;
  const rootDir = deps.getMemoryRoot?.();
  if (!rootDir || !input || typeof input !== "object" || !("file_path" in input)) return false;
  const filePath = input.file_path;
  if (typeof filePath !== "string" || !filePath) return false;
  return (
    resolveContainedMemoryFilePath({
      filePath,
      rootDir,
      workingDirectory: deps.getWorkingDirectory(),
      workspaceRoot: deps.getWorkspaceRoot(),
    }) !== undefined
  );
}
