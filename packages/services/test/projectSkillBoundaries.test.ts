import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("设置列表与激活遵守实际工作树和开关来源，用户授权根保留链接导入", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zcode-skill-bounds-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  // 配置路径在模块加载时确定；必须先隔离 HOME，避免操作真实用户配置。
  const { createSkillsService } = await import("../src/skills/skillsService.js");
  const service = createSkillsService({ isDesktopRuntime: true });
  const worktree = join(home, "workspace");
  const workspacePath = join(worktree, "app");
  const standard = join(workspacePath, ".agents", "skills");
  const configured = join(worktree, "custom");
  const shared = join(home, "shared");
  const outside = join(home, "workspace-other");
  const config = join(home, ".zcode", "cli", "config.json");
  const project = join(worktree, "zcode.json");
  for (const dir of [standard, shared, join(worktree, ".git"), join(home, ".zcode", "cli")]) {
    await mkdir(dir, { recursive: true });
  }
  const write = async (dir: string, text: string) => {
    await mkdir(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    await writeFile(path, text);
    return path;
  };
  const blocked = await write(join(configured, "blocked"), "Blocked");
  const local = await write(join(configured, "local"), "Local");
  const privateFile = await write(join(outside, "external"), "Outside");
  const imported = await write(join(home, "imports", "imported"), "Shared");
  const meta = join(outside, "meta.json");
  await writeFile(meta, JSON.stringify({ slug: "outside" }));
  await writeFile(
    config,
    JSON.stringify({ skills: { roots: [shared], [blocked]: { enable: false } } }),
  );
  await writeFile(
    project,
    JSON.stringify({
      skills: { roots: ["../custom", outside] },
      skill: { [blocked]: { enable: true } },
    }),
  );
  try {
    await symlink(outside, join(worktree, ".agents"), "dir");
    await symlink(outside, join(workspacePath, ".zcode"), "dir");
    await symlink(join(outside, "external"), join(standard, "child"), "dir");
    await mkdir(join(standard, "file"));
    await symlink(privateFile, join(standard, "file", "SKILL.md"), "file");
    await symlink(meta, join(configured, "local", "_meta.json"), "file");
    await symlink(join(home, "imports", "imported"), join(shared, "imported"), "dir");
    await mkdir(join(outside, "skills", "return"), { recursive: true });
    await symlink(local, join(outside, "skills", "return", "SKILL.md"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("当前系统不允许创建符号链接");
  }
  const { skills } = await service.list({ workspacePath });
  assert.deepEqual(
    skills.map(({ name, scope, enabled }) => [name, scope, enabled]),
    [
      ["blocked", "workspace", false],
      ["imported", "user", true],
      ["local", "workspace", true],
    ],
  );
  assert.equal(skills.find(({ name }) => name === "local")?.metadata, undefined);
  const prompt = "$external $child $file $return $blocked $local $imported";
  const activated = await service.buildPromptContext({ workspacePath, prompt });
  assert.deepEqual(activated.activatedSkillNames, ["imported", "local"]);
  assert.match(activated.prompt, /Shared/);
  assert.doesNotMatch(activated.prompt, /Outside|Blocked/);
  const importedId = skills.find(({ name }) => name === "imported")!.id;
  await service.setEnabled({ workspacePath, skillId: importedId, enabled: false });
  assert.deepEqual(
    (await service.buildPromptContext({ workspacePath, prompt })).activatedSkillNames,
    ["local"],
  );
  await service.setEnabled({ workspacePath, skillId: importedId, enabled: true });
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
    skills: { roots: [shared], [blocked]: { enable: false } },
  });
  await rm(local);
  await symlink(privateFile, local, "file");
  await writeFile(
    project,
    JSON.stringify({ skills: { roots: ["../custom"], [imported]: { enable: false } } }),
  );
  assert.deepEqual(await service.buildPromptContext({ workspacePath, prompt }), {
    prompt,
    activatedSkillNames: [],
  });
  await writeFile(project, "{");
  assert.deepEqual((await service.list({ workspacePath })).skills, []);
});
