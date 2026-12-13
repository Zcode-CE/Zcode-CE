// Modified by ZCode: 自上游 zai-org/ZCode 82a618d4（Apache-2.0）提取两端共用的技能描述截断与诊断。
// ============================================================
// Skill scan policy (pure, no I/O)
// ============================================================
//
// 技能目录扫描的共享策略，被 @zcode/services（桌面端递归扫描）与
// apps/zcode-cli 的 @zcode/adapters（agent 端单层扫描）共同消费，
// 避免两端对扫描范围和描述上限产生分歧。
//
// 必须保持纯逻辑、不引入 node:* 依赖，否则会破坏 web bundle。

import type { SkillDiagnostic } from "./skills-types.js";

const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;

/**
 * 描述上限只约束发现时的元数据，不能因为第三方技能的描述超长就丢弃整个技能。
 * 未超限时保留原文且不生成诊断。
 */
export function getSkillDescriptionTruncation(
  value: string,
  skillName: string,
  path: string,
): { description: string; diagnostic: SkillDiagnostic } | undefined {
  if (value.length <= MAX_SKILL_DESCRIPTION_LENGTH) return undefined;

  let end = MAX_SKILL_DESCRIPTION_LENGTH;
  // 切点前是高代理项时回退一个码元，避免留下孤立的半个字符。
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= HIGH_SURROGATE_MIN && lastCode <= HIGH_SURROGATE_MAX) {
    end -= 1;
  }
  return {
    description: value.slice(0, end),
    diagnostic: {
      code: "skill_description_too_long",
      severity: "warning",
      message: `Skill description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} UTF-16 code units and was truncated: ${skillName}`,
      path,
      skillName,
    },
  };
}

/** 技能定义文件名。 */
export const SKILL_FILE_NAME = "SKILL.md";

/**
 * 递归扫描技能目录时直接跳过的子目录名。
 *
 * 只跳过 `.` 开头目录是不够的：
 * `node_modules` 等内容目录会被整棵递归吃进去，在 Windows 上把单次
 * `skills.list` 放大到 69–256s。这些目录里不会存放用户技能，统一排除。
 */
export const SKILL_SCAN_EXCLUDED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  ".cache",
  ".next",
  ".turbo",
  ".venv",
  "__pycache__",
]);

/**
 * 递归扫描的最大深度（相对扫描根，根自身为 0）。
 *
 * 真实技能布局很浅：`root/<name>/SKILL.md`，分组场景至多
 * `root/<group>/<name>/SKILL.md`。给到 8 层留足冗余，同时作为
 * symlink/junction 形成的超深目录链的兜底刹车。
 */
export const MAX_SKILL_SCAN_DEPTH = 8;

/**
 * 技能目录（含 ~/.zcode/skills 等）下默认不进入以 . 开头的子目录，
 * 避免 .agents/.cursor 等 vendored 副本与软链镜像重复列出；
 * 同时跳过 node_modules 等内容目录。
 */
const SKILL_DISCOVERY_DOT_DIR_ALLOWLIST = new Set([".system"]);

/** 判断递归扫描是否应进入某个子目录项。 */
export function shouldWalkSkillDirectoryEntry(entryName: string): boolean {
  if (SKILL_SCAN_EXCLUDED_DIRECTORY_NAMES.has(entryName)) {
    return false;
  }
  if (!entryName.startsWith(".")) {
    return true;
  }
  return SKILL_DISCOVERY_DOT_DIR_ALLOWLIST.has(entryName);
}
