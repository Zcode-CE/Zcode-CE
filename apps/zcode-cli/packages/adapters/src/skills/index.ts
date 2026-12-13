// Modified by ZCode: 自上游 zai-org/ZCode 82a618d4（Apache-2.0）移植长描述与子项扫描诊断，适配 CE 按需刷新。
// ============================================================
// Node Skill Adapter
// ============================================================

import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
  SkillContent,
  SkillDiagnostic,
  SkillLoadOutcome,
  SkillMetadata,
  SkillOperationOptions,
  SkillPort,
  SkillRoot,
} from "@zcode/contracts";
import { getSkillDescriptionTruncation } from "@zcode/shared";
import { readSkillFile, resolveSkillWorkspace } from "@zcode/shared/skill-path-policy";
import {
  resolveDefaultSkillRoots,
  type ResolvedSkillRoot,
  type SkillRootResolutionOptions,
} from "./roots.js";
import { scanSkillFilesUnderRoot } from "./scan.js";
import {
  readSkillRestrictions,
  resolveSkillSession,
  type SkillSessionOptions,
} from "./session-policy.js";

const SAFE_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "when_to_use",
  "license",
  "metadata",
]);
const DEFAULT_MAX_SKILL_BYTES = 100_000;
const MAX_PLUGIN_MANIFEST_SEARCH_DEPTH = 5;
const PLUGIN_MANIFEST_RELATIVE_PATHS = [
  ".zcode-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
] as const;

export interface NodeSkillAdapterOptions extends SkillRootResolutionOptions {
  // 被禁用的 SKILL.md 绝对路径集合（来自 config.json 的 skill.<path>.enable=false）。
  // 命中的 skill 在发现阶段直接剔除，使 discover/load/inspect 全链路保持一致。
  disabledPaths?: Iterable<string>;
}

export class NodeSkillAdapter implements SkillPort {
  private readonly fixedDisabledPaths: readonly string[];
  private readonly startup?: Promise<{ session: SkillSessionOptions; roots: ResolvedSkillRoot[] }>;
  private readonly pluginNameBySkillRoot = new Map<string, Promise<string | undefined>>();

  constructor(private readonly options: NodeSkillAdapterOptions = {}) {
    this.fixedDisabledPaths = Array.from(options.disabledPaths ?? [], (path) => resolve(path));
    if (options.session) {
      // 会话期间上级新建 .git 不应扩大信任范围。只保留已准入的根；不缓存文件列表或正文。
      this.startup = this.prepareSession(options.session);
    }
  }

  private async prepareSession(input: SkillSessionOptions) {
    const workspace = await resolveSkillWorkspace(input.workingDirectory);
    const session = await resolveSkillSession(input, workspace);
    const roots = await resolveDefaultSkillRoots(
      input.workingDirectory,
      { ...this.options, session },
      undefined,
      workspace,
    );
    const seen = new Set<string>();
    return {
      session,
      roots: roots.filter((root) => {
        // 同一路径可能分别得到用户和项目授权，不能沿用另一来源的边界。
        const key = `${root.source}\0${root.pluginId ?? ""}\0${root.boundary ?? ""}\0${root.path}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    };
  }

  /** 工作流只共享已准入的本地技能，不重新解析工作树、附加目录，也不引入插件和内置根。 */
  localSkillPort(): SkillPort {
    return {
      discoverSkills: (request, options) => this.discoverSkills(request, options, true),
      loadSkill: (request, options) => this.loadSkill(request, options, true),
    };
  }

  async discoverSkills(
    request: { workingDirectory: string; roots?: SkillRoot[] },
    options?: SkillOperationOptions,
    localOnly = false,
  ): Promise<SkillLoadOutcome> {
    const diagnostics: SkillDiagnostic[] = [];
    const selected = new Map<string, SkillMetadata>();
    let totalDiscovered = 0;
    for await (const { metadata } of this.readSkills(request, diagnostics, localOnly, options)) {
      totalDiscovered++;
      // 同名不同路径保留各自身份；同一路径按根优先级取首次命中。
      if (!selected.has(metadata.path)) selected.set(metadata.path, metadata);
    }
    return {
      skills: Array.from(selected.values()).sort((a, b) => a.name.localeCompare(b.name)),
      diagnostics,
      totalDiscovered,
    };
  }

  async loadSkill(
    request: { name: string; workingDirectory: string; roots?: SkillRoot[]; maxBytes?: number },
    options?: SkillOperationOptions,
    localOnly = false,
  ): Promise<SkillContent> {
    // 与发现共用逐文件读取；不从先前的 metadata.path 重开可能已换链的文件。
    for await (const { metadata, bytes, rawContent } of this.readSkills(
      request,
      [],
      localOnly,
      options,
    )) {
      if (!matchesSkillRequest(metadata, request.name)) continue;
      const bytesRead = Math.max(
        0,
        Math.min(bytes.length, request.maxBytes ?? DEFAULT_MAX_SKILL_BYTES),
      );
      const text = bytesRead === bytes.length ? rawContent : bytes.toString("utf8", 0, bytesRead);
      return {
        metadata,
        content: stripFrontmatter(text).trim(),
        baseDirectory: metadata.directory,
        bytesRead,
        sizeBytes: bytes.length,
        truncated: bytesRead < bytes.length,
      };
    }
    throw new Error(`Skill not found: ${request.name}`);
  }

  private async *readSkills(
    request: { workingDirectory: string; roots?: SkillRoot[] },
    diagnostics: SkillDiagnostic[],
    localOnly: boolean,
    options?: SkillOperationOptions,
  ) {
    throwIfAborted(options);
    const startup = await this.startup;
    const policy = await readSkillRestrictions(this.fixedDisabledPaths, startup?.session);
    if (!policy.enabled) return;
    const roots =
      startup?.roots ??
      (await resolveDefaultSkillRoots(request.workingDirectory, this.options, request.roots));

    for (const root of roots) {
      throwIfAborted(options);
      if (localOnly && (root.source === "plugin" || root.source === "bundled")) continue;
      if (
        root.source === "plugin" &&
        (!policy.pluginsEnabled ||
          (root.pluginId &&
            (policy.disabledPlugins.has(root.pluginId) ||
              (root.scope === "system" && policy.suppressedBuiltins.has(root.pluginId)))))
      )
        continue;
      const skillPaths = await this.skillFilesUnderRoot(root, diagnostics);
      for (const path of skillPaths) {
        throwIfAborted(options);
        let file;
        try {
          file = await readSkillFile(path, root, policy.disabledPaths);
        } catch (error) {
          if (!isNotFoundError(error)) {
            diagnostics.push({
              code: "skill_read_failed",
              severity: "warning",
              message: error instanceof Error ? error.message : `Failed to read skill: ${path}`,
              path,
            });
          }
          continue;
        }
        if (!file) continue;
        const rawContent = file.bytes.toString("utf8");
        const metadata = await this.parseSkill(path, root, diagnostics, rawContent);
        throwIfAborted(options);
        if (metadata) yield { metadata, bytes: file.bytes, rawContent };
      }
    }
  }

  private async skillFilesUnderRoot(
    skillRoot: ResolvedSkillRoot,
    diagnostics: SkillDiagnostic[],
  ): Promise<string[]> {
    try {
      // manifest 的 skills 项既可指向单个技能目录，也可指向包含多个技能的根目录。
      // 共享 scan helper 会检查根自身的 SKILL.md，再扫描一层子目录，排除策略与桌面端一致。
      // 信任边界：plugin-scope 内容不可信，不跟随符号链接（目录级与文件级逃逸
      // 一并拒绝）；用户级根保持跟随，symlink 技能导入能力不变。
      return await scanSkillFilesUnderRoot(skillRoot.path, {
        boundary: skillRoot.boundary,
        followSymbolicLinks: skillRoot.source !== "plugin",
        onEntryError:
          skillRoot.source === "plugin"
            ? undefined
            : (path, error) => {
                diagnostics.push({
                  code: "skill_scan_failed",
                  severity: "warning",
                  message:
                    error instanceof Error
                      ? error.message
                      : `Failed to scan skill directory: ${path}`,
                  path,
                });
              },
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return [];
      }
      diagnostics.push({
        code: "skill_scan_failed",
        severity: "warning",
        message:
          error instanceof Error ? error.message : `Failed to scan skill root: ${skillRoot.path}`,
        path: skillRoot.path,
      });
      return [];
    }
  }

  private async parseSkill(
    path: string,
    root: SkillRoot,
    diagnostics: SkillDiagnostic[],
    rawContent: string,
  ): Promise<SkillMetadata | null> {
    const frontmatter = extractFrontmatter(rawContent);
    // 无 frontmatter 的手写 skill 仍可按目录名加载，避免设置页/CLI 出现无修复价值的错误。
    const parsed = frontmatter
      ? parseFlatYaml(frontmatter, path, diagnostics)
      : { values: {}, keys: [] };
    const name =
      parseScalar(parsed.values.name) ?? (frontmatter ? undefined : basename(dirname(path)));
    if (!name) {
      diagnostics.push({
        code: "skill_missing_name",
        severity: "error",
        message: `Skill frontmatter must include a name: ${path}`,
        path,
      });
      return null;
    }
    const rawDescription = parseScalar(parsed.values.description);
    if (!rawDescription && frontmatter) {
      diagnostics.push({
        code: "skill_missing_description",
        severity: "error",
        message: `Skill frontmatter must include a description: ${path}`,
        path,
        skillName: name,
      });
      return null;
    }
    const description = rawDescription ?? "";
    const truncation = getSkillDescriptionTruncation(description, name, path);
    if (truncation) diagnostics.push(truncation.diagnostic);

    // 第三方/旧版 skill 常带 version、homepage 等扩展字段。
    // 这些字段不影响加载，不再作为 warning 暴露，只保留 safeToAutoLoad 的保守判断。
    const pluginAlias = await this.resolvePluginSkillAlias(name, root);

    return {
      name,
      description: truncation?.description ?? description,
      whenToUse: parseScalar(parsed.values.when_to_use),
      ...pluginAlias,
      path,
      directory: dirname(path),
      rootPath: root.path,
      scope: root.scope,
      source: root.source,
      safeToAutoLoad: parsed.keys.every((key) => SAFE_FRONTMATTER_KEYS.has(key)),
      frontmatterKeys: parsed.keys,
      policy: {
        allowImplicitInvocation: true,
      },
    };
  }

  private async resolvePluginSkillAlias(
    skillName: string,
    root: SkillRoot,
  ): Promise<Pick<SkillMetadata, "pluginId" | "pluginName" | "qualifiedName"> | undefined> {
    if (root.source !== "plugin") return undefined;
    const pluginName = await this.resolvePluginName(root.path);
    if (!pluginName) return undefined;

    return {
      ...(root.pluginId ? { pluginId: root.pluginId } : {}),
      pluginName,
      qualifiedName: `${pluginName}:${skillName}`,
    };
  }

  private async resolvePluginName(skillRootPath: string): Promise<string | undefined> {
    const resolvedRoot = resolve(skillRootPath);
    let cached = this.pluginNameBySkillRoot.get(resolvedRoot);
    if (!cached) {
      cached = readPluginNameForSkillRoot(resolvedRoot);
      this.pluginNameBySkillRoot.set(resolvedRoot, cached);
    }
    return cached;
  }
}

export function createNodeSkillAdapter(options: NodeSkillAdapterOptions = {}): NodeSkillAdapter {
  return new NodeSkillAdapter(options);
}

function extractFrontmatter(content: string): string | null {
  const normalized = content.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) return null;
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return null;
  return lines.slice(1, endIndex).join("\n");
}

function stripFrontmatter(content: string): string {
  const normalized = content.replace(/^\uFEFF/, "");
  if (!normalized.startsWith("---")) return content;
  const lines = normalized.split(/\r?\n/);
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (endIndex <= 0) return content;
  return lines.slice(endIndex + 1).join("\n");
}

function parseFlatYaml(
  frontmatter: string,
  path: string,
  diagnostics: SkillDiagnostic[],
): { values: Record<string, string>; keys: string[] } {
  const values: Record<string, string> = {};
  const keys: string[] = [];
  const lines = frontmatter.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0 || line.trim().startsWith("#")) continue;
    if (/^\s/.test(line)) continue;

    const separator = line.indexOf(":");
    if (separator <= 0) {
      diagnostics.push({
        code: "skill_invalid_frontmatter",
        severity: "warning",
        message: `Invalid frontmatter line ${index + 1} in ${basename(path)}`,
        path,
      });
      continue;
    }

    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    keys.push(key);
    const blockStyle = parseBlockScalarStyle(value);
    if (blockStyle) {
      // Agent 侧只读顶层 `description: >` 会把后续缩进行跳过，
      // 导致 `.agents/skills` 的合法多行触发说明注入给模型时只剩 `>`。
      const block = readBlockScalar(lines, index + 1, blockStyle);
      values[key] = block.value;
      index = block.nextIndex - 1;
    } else {
      values[key] = value;
    }
  }

  return { values, keys };
}

function parseBlockScalarStyle(value: string): "folded" | "literal" | null {
  if (/^>[+-]?$/.test(value)) return "folded";
  if (/^\|[+-]?$/.test(value)) return "literal";
  return null;
}

function readBlockScalar(
  lines: string[],
  startIndex: number,
  style: "folded" | "literal",
): { value: string; nextIndex: number } {
  const rawLines: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length > 0 && !/^\s/.test(line)) {
      break;
    }
    rawLines.push(line);
    index += 1;
  }

  const indent = rawLines.reduce<number | null>((current, line) => {
    if (line.trim().length === 0) return current;
    const lineIndent = leadingWhitespaceLength(line);
    return current === null ? lineIndent : Math.min(current, lineIndent);
  }, null);
  const contentLines = rawLines.map((line) =>
    line.trim().length === 0 ? "" : line.slice(indent ?? 0),
  );
  return {
    value: style === "folded" ? foldBlockScalarLines(contentLines) : contentLines.join("\n").trim(),
    nextIndex: index,
  };
}

function leadingWhitespaceLength(value: string): number {
  const match = /^(\s*)/.exec(value);
  return match?.[1]?.length ?? 0;
}

function foldBlockScalarLines(lines: string[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join(" "));
        current = [];
      }
      continue;
    }
    current.push(trimmed);
  }
  if (current.length > 0) {
    paragraphs.push(current.join(" "));
  }
  return paragraphs.join("\n").trim();
}

function parseScalar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function matchesSkillRequest(skill: SkillMetadata, requestName: string): boolean {
  return skill.name === requestName || skill.qualifiedName === requestName;
}

async function readPluginNameForSkillRoot(skillRootPath: string): Promise<string | undefined> {
  let current = resolve(skillRootPath);
  for (let depth = 0; depth <= MAX_PLUGIN_MANIFEST_SEARCH_DEPTH; depth++) {
    for (const relativePath of PLUGIN_MANIFEST_RELATIVE_PATHS) {
      const pluginName = await readPluginNameFromManifest(join(current, relativePath));
      if (pluginName) return pluginName;
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function readPluginNameFromManifest(manifestPath: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { name?: unknown };
    return typeof manifest.name === "string" && manifest.name.trim().length > 0
      ? manifest.name.trim()
      : undefined;
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    return undefined;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function throwIfAborted(options: SkillOperationOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw new Error("Skill operation cancelled");
  }
}
