import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("技能列表只对超限描述告警，跨边界的代理对不拆分，显式引用仍能激活正文", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zcode-skill-description-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  // 服务在模块初始化时确定配置与审计路径，必须先隔离 HOME。
  const { createSkillsService } = await import("../src/skills/skillsService.js");
  const service = createSkillsService({ isDesktopRuntime: true });
  const workspacePath = join(home, "workspace");
  const root = join(workspacePath, ".zcode", "skills");
  await mkdir(join(workspacePath, ".git"), { recursive: true });
  const prefix = "a".repeat(1023);
  const exact = `${prefix}b`;
  const markdown = `---\nname: long\ndescription: >\n  ${prefix}𠮷\n---\nRun the full instructions.\n`;
  const path = join(root, "long", "SKILL.md");
  await mkdir(join(root, "long"), { recursive: true });
  await writeFile(path, markdown);
  await mkdir(join(root, "exact"));
  await writeFile(
    join(root, "exact", "SKILL.md"),
    `---\nname: exact\ndescription: ${exact}\n---\n`,
  );

  const { skills, diagnostics } = await service.list({ workspacePath });
  assert.deepEqual(
    skills.map(({ name, description }) => [name, description]),
    [
      ["exact", exact],
      ["long", prefix],
    ],
  );
  assert.equal(diagnostics.length, 1);
  assert.partialDeepStrictEqual(diagnostics[0], {
    code: "skill_description_too_long",
    severity: "warning",
    skillName: "long",
    path,
  });
  assert.match(diagnostics[0].message, /truncated/i);

  const context = await service.buildPromptContext({ workspacePath, prompt: "Use $long" });
  assert.deepEqual(context.activatedSkillNames, ["long"]);
  assert.match(context.prompt, /Run the full instructions\./);
  assert.equal(await readFile(path, "utf8"), markdown);
});
