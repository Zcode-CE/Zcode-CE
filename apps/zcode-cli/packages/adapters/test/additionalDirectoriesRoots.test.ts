import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createNodeCustomCommandAdapter } from "../src/commands/index.js";
import { createNodeSkillAdapter } from "../src/skills/index.js";
import { resolveDefaultCustomCommandRoots } from "../src/commands/roots.js";
import { resolveDefaultSkillRoots } from "../src/skills/roots.js";

/**
 * 上游 3.16.2 X16：附加目录必须进入能力发现（自定义命令 / 技能），不只是进入环境 prompt。
 *
 * 断言打在最终消费点 `discoverCommands` / `discoverSkills` 的结果上，而不是 root 数组：
 * root 造对了但扫描顺序/去重错了，用户看到的仍然是"命令不在面板里"。
 * 产品规则与协议见 .local/reports/upstream/version-3.16.2/X16-CLI-SPEC.md。
 *
 * 运行：cd apps/zcode-cli/packages/adapters && node --import tsx --test test/additionalDirectoriesRoots.test.ts
 * 注意：本地直接跑要装源码解析钩子（CI 上由 pnpm test 统一装）：
 *   node --import tsx --import ../../../../packages/services/test/support/zcodeSourceResolver.mjs --test <file>
 */

async function withWorkspace<T>(
  run: (paths: { app: string; backend: string; home: string }) => Promise<T>,
  noGit = false,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "x16-roots-"));
  const app = join(root, "app");
  const backend = join(root, "backend");
  const home = join(root, "home");
  try {
    await mkdir(app, { recursive: true });
    await mkdir(home, { recursive: true });
    // 开发者可能把 TMPDIR 指到仓库里；用夹具自己的边界隔离与 Git 无关的用例。
    if (!noGit) await mkdir(join(root, ".git"));
    // 附加目录下的原生 + 兼容两套命令/技能目录，证明两条 root 都被扫到。
    await mkdir(join(backend, ".zcode", "commands"), { recursive: true });
    await mkdir(join(backend, ".agents", "commands"), { recursive: true });
    await mkdir(join(backend, ".zcode", "skills", "extra-skill"), { recursive: true });
    await writeFile(join(backend, ".zcode", "commands", "deploy.md"), "Deploy the app.\n");
    await writeFile(join(backend, ".agents", "commands", "review.md"), "Review the diff.\n");
    await writeFile(join(backend, ".zcode", "skills", "extra-skill", "SKILL.md"), "# Extra\n");
    return await run({ app, backend, home });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test("判据 1：附加目录的命令与技能被真正发现（含 .zcode 与 .agents 两套目录）", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    const commands = createNodeCustomCommandAdapter({
      additionalDirectories: [backend],
      homeDirectory: home,
    });
    const commandOutcome = await commands.discoverCommands({ workingDirectory: app });
    const names = commandOutcome.commands.map((command) => command.name).sort();
    assert.deepEqual(names, ["deploy", "review"]);
    for (const command of commandOutcome.commands) {
      assert.equal(command.scope, "project");
      assert.equal(command.rootPath.startsWith(resolve(backend)), true, command.rootPath);
    }

    const skills = createNodeSkillAdapter({
      additionalDirectories: [backend],
      homeDirectory: home,
    });
    const skillOutcome = await skills.discoverSkills({ workingDirectory: app });
    const extra = skillOutcome.skills.find((skill) => skill.name === "extra-skill");
    assert.ok(extra, "附加目录的技能必须进入发现结果");
    assert.equal(extra.scope, "project");
    assert.equal(extra.rootPath, resolve(backend, ".zcode", "skills"));
  });
});

test("附加目录中技能描述超限只截断元数据，不影响正文加载", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const adapter = createNodeSkillAdapter({
      additionalDirectories: [backend],
      homeDirectory: home,
    });
    const path = join(backend, ".zcode", "skills", "extra-skill", "SKILL.md");
    const full = `${"文".repeat(1022)}𠮷`;
    const prefix = "文".repeat(1023);
    for (const [description, expected] of [
      [full, full],
      [`${full}尾`, full],
      [`${prefix}𠮷`, prefix],
    ] as const) {
      await writeFile(path, `---\nname: extra-skill\ndescription: ${description}\n---\n# Extra\n`);
      const result = await adapter.discoverSkills({ workingDirectory: app });
      assert.equal(
        result.skills.find((skill) => skill.name === "extra-skill")?.description,
        expected,
      );
      if (description === expected) {
        assert.deepEqual(result.diagnostics, []);
        continue;
      }
      assert.equal(result.diagnostics.length, 1);
      assert.partialDeepStrictEqual(result.diagnostics[0], {
        code: "skill_description_too_long",
        severity: "warning",
        skillName: "extra-skill",
        path,
      });
      const loaded = await adapter.loadSkill({ workingDirectory: app, name: "extra-skill" });
      assert.equal(loaded.metadata.description, expected);
      assert.equal(loaded.content, "# Extra");
      assert.equal(loaded.truncated, false);
    }
  });
});

test("同名按用户、主项目、附加目录顺序选择，配置变更不能增加会话根或解除固定禁用", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const userConfigPath = join(home, "config.json");
    const projectConfigPath = join(app, "zcode.json");
    const user = join(home, ".agents", "skills", "extra-skill");
    const project = join(app, ".zcode", "skills", "extra-skill");
    const fixed = join(app, ".zcode", "skills", "fixed");
    const outside = join(home, "other");
    for (const [dir, text] of [
      [user, "User"],
      [project, "Project"],
      [fixed, "Fixed"],
      [outside, "Other"],
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), text);
    }
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      additionalDirectories: [backend],
      disabledPaths: [join(fixed, "SKILL.md")],
      session: { workingDirectory: app, userConfigPath, projectConfigPaths: [projectConfigPath] },
    });
    // 工具执行目录可随 cd 改变，技能范围不能跟着漂移。
    const request = { name: "extra-skill", workingDirectory: backend };
    assert.equal((await adapter.loadSkill(request)).content, "User");
    await writeFile(
      userConfigPath,
      JSON.stringify({
        skills: {
          [join(user, "SKILL.md")]: { enable: false },
          [join(fixed, "SKILL.md")]: { enable: true },
        },
      }),
    );
    assert.equal((await adapter.loadSkill(request)).content, "Project");
    await writeFile(
      projectConfigPath,
      JSON.stringify({
        skills: { roots: [outside] },
        skill: { [join(project, "SKILL.md")]: { enable: false } },
      }),
    );
    const listed = await adapter.discoverSkills(request);
    assert.deepEqual(
      listed.skills.map((skill) => skill.path),
      [join(backend, ".zcode", "skills", "extra-skill", "SKILL.md")],
    );
    assert.equal((await adapter.loadSkill(request)).content, "# Extra");
    await writeFile(userConfigPath, "{");
    await assert.rejects(adapter.loadSkill(request), /config/i);
    await writeFile(userConfigPath, "{}");
    assert.equal((await adapter.loadSkill(request)).content, "User");
    await rm(user, { recursive: true });
    assert.equal((await adapter.loadSkill(request)).content, "# Extra");
  });
});

test("不可读子项不隐藏同根其他技能；普通文件链接不是技能，插件链接不跟随", async (t) => {
  await withWorkspace(async ({ app, backend, home }) => {
    const skills = join(backend, ".zcode", "skills");
    const link = join(skills, "loop");
    const plain = join(home, "plain.txt");
    await writeFile(plain, "Not a skill");
    try {
      await symlink(plain, join(skills, "not-a-directory"), "file");
      await symlink(link, link, "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      t.skip("当前系统不允许创建符号链接");
      return;
    }
    const adapter = createNodeSkillAdapter({ homeDirectory: home });
    const root = { path: skills, priority: 1, scope: "project", source: "zcode" } as const;
    const request = { workingDirectory: backend, roots: [root] };
    const result = await adapter.discoverSkills(request);
    assert.deepEqual(
      result.skills.map((skill) => skill.name),
      ["extra-skill"],
    );
    assert.deepEqual(
      result.diagnostics.map(({ code, path }) => [code, path]),
      [["skill_scan_failed", link]],
    );
    const plugin = {
      workingDirectory: app,
      roots: [{ ...root, source: "plugin" as const }],
      name: "extra-skill",
    };
    assert.equal((await adapter.loadSkill(plugin)).content, "# Extra");
    const path = join(skills, "extra-skill", "SKILL.md");
    await rm(path);
    await symlink(plain, path, "file");
    await assert.rejects(adapter.loadSkill(plugin), /Skill not found/);
    const disabled = createNodeSkillAdapter({ homeDirectory: home, disabledPaths: [plain] });
    await assert.rejects(
      disabled.loadSkill({ ...request, name: "extra-skill" }),
      /Skill not found/,
    );
  });
});

test("移除初始工作树标记或请求传根都不能扩大技能范围", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      session: { workingDirectory: app, projectConfigPaths: [] },
    });
    const request = { workingDirectory: app };
    assert.deepEqual((await adapter.discoverSkills(request)).skills, []);
    const parent = join(app, "..");
    const directory = join(parent, ".zcode", "skills", "other");
    await mkdir(directory, { recursive: true });
    await rm(join(app, ".git"), { recursive: true });
    await writeFile(join(directory, "SKILL.md"), "Outside");
    assert.deepEqual((await adapter.discoverSkills(request)).skills, []);
    await assert.rejects(
      adapter.loadSkill({
        ...request,
        name: "extra-skill",
        roots: [
          {
            path: join(backend, ".zcode", "skills"),
            source: "zcode",
            scope: "project",
            priority: 1,
          },
        ],
      }),
      /Skill not found/,
    );
  });
});

test("附加目录不能互借范围，换链也不能拓宽边界", async (t) => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const second = join(home, "second");
    const external = join(home, "private");
    const project = join(app, ".zcode", "skills", "live");
    const other = join(second, ".agents", "skills");
    const target = join(backend, ".zcode", "skills", "extra-skill");
    const alias = join(home, "added");
    for (const dir of [external, other, project]) await mkdir(dir, { recursive: true });
    const path = join(project, "SKILL.md");
    await writeFile(path, "Local");
    await writeFile(join(external, "SKILL.md"), "Outside");
    try {
      await symlink(backend, alias, "dir");
      await symlink(target, join(other, "cross"), "dir");
      await symlink(external, join(app, "custom"), "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return t.skip("当前系统不允许创建符号链接");
    }
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      session: { workingDirectory: app, projectConfigPaths: [] },
      extraRoots: ["custom", external, target],
      additionalDirectories: [alias, second],
    });
    const request = { workingDirectory: home, name: "live" };
    assert.deepEqual(
      (await adapter.discoverSkills(request)).skills.map((skill) => skill.name),
      ["extra-skill", "live"],
    );
    assert.equal((await adapter.loadSkill(request)).content, "Local");

    await rm(path);
    await symlink(join(external, "SKILL.md"), path, "file");
    await assert.rejects(adapter.loadSkill(request), /Skill not found/);
    await rm(alias);
    await mkdir(join(second, ".zcode", "skills", "wrong"), { recursive: true });
    await writeFile(join(second, ".zcode", "skills", "wrong", "SKILL.md"), "Second");
    await symlink(second, alias, "dir");
    const listed = await adapter.discoverSkills(request);
    assert.deepEqual(
      listed.skills.map((skill) => skill.path),
      [join(second, ".zcode", "skills", "wrong", "SKILL.md")],
    );
  });
});

test("无 Git 时项目声明根不能直接选择相邻目录", async (t) => {
  await withWorkspace(async ({ app, backend, home }) => {
    // tmpdir 位于另一工作树时这不是“无 Git”样本，不能把工作树内合法的兄弟目录断为越界。
    for (let dir = dirname(app); dir !== dirname(dir); dir = dirname(dir)) {
      if (await stat(join(dir, ".git")).catch(() => undefined)) {
        return t.skip("临时目录位于已有工作树内");
      }
    }
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      extraRoots: [join(backend, ".zcode", "skills")],
      session: { workingDirectory: app, projectConfigPaths: [] },
    });
    await assert.rejects(
      adapter.loadSkill({ workingDirectory: app, name: "extra-skill" }),
      /Skill not found/,
    );
  }, true);
});

test("树内目录链接可用，换成外部根或经外部目录链回树内也不再可用", async (t) => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const root = join(app, ".agents", "skills");
    const dir = join(app, "docs");
    const file = join(app, "local.md");
    const external = join(backend, ".zcode", "skills");
    await mkdir(dirname(root));
    await mkdir(dir);
    await writeFile(file, "Local");
    try {
      await symlink(dir, root, "dir");
      await symlink(file, join(dir, "SKILL.md"), "file");
      await symlink(file, join(external, "SKILL.md"), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return t.skip("当前系统不允许创建符号链接");
    }
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      session: { workingDirectory: app, projectConfigPaths: [] },
    });
    const request = { workingDirectory: app, name: "skills" };
    assert.equal((await adapter.loadSkill(request)).content, "Local");
    await rm(root);
    await symlink(external, root, "dir");
    assert.deepEqual((await adapter.discoverSkills(request)).skills, []);
    await assert.rejects(adapter.loadSkill(request), /Skill not found/);
    await rm(root);
    await mkdir(root);
    await symlink(external, join(root, "indirect"), "dir");
    await symlink(join(external, "extra-skill", "SKILL.md"), join(root, "SKILL.md"), "file");
    await mkdir(join(root, "safe"));
    await symlink(file, join(root, "safe", "SKILL.md"), "file");
    const { skills } = await adapter.discoverSkills(request);
    assert.deepEqual(
      skills.map((skill) => skill.name),
      ["safe"],
    );
  });
});

test("通过别名进入嵌套工作树时按真实祖先找最近 .git 文件，不继承别名的父仓库", async (t) => {
  await withWorkspace(async ({ app, backend, home }) => {
    const nested = join(backend, "nested");
    const cwd = join(nested, "src");
    const link = join(app, "linked");
    await mkdir(cwd, { recursive: true });
    await mkdir(join(app, ".git"));
    await mkdir(join(backend, ".git"));
    await writeFile(join(nested, ".git"), "gitdir: ../.git/worktrees/nested");
    for (const [dir, name] of [
      [nested, "nested"],
      [app, "alias"],
    ]) {
      const root = join(dir, ".agents", "skills", name);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "SKILL.md"), name);
    }
    try {
      await symlink(cwd, link, "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      return t.skip("当前系统不允许创建符号链接");
    }
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      session: { workingDirectory: link, projectConfigPaths: [] },
      extraRoots: [join(backend, ".zcode", "skills")],
    });
    const { skills } = await adapter.discoverSkills({ workingDirectory: app });
    assert.deepEqual(
      skills.map((skill) => skill.name),
      ["nested"],
    );
  });
});

test("插件停用后同名裸名只加载本地项，限定名也不能重新启用；全局开关同步收窄", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    await mkdir(join(app, ".git"));
    const pluginId = "package@inline";
    const pluginRoot = join(backend, ".zcode", "skills");
    const manifestDir = join(backend, ".zcode", ".zcode-plugin");
    await mkdir(manifestDir);
    await writeFile(join(manifestDir, "plugin.json"), JSON.stringify({ name: "package" }));
    const localDir = join(app, ".zcode", "skills", "extra-skill");
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "SKILL.md"), "Local");
    const userConfigPath = join(home, "config.json");
    const projectConfigPath = join(app, "zcode.json");
    const adapter = createNodeSkillAdapter({
      homeDirectory: home,
      extraResolvedRoots: [
        { source: "plugin", scope: "user", priority: 1000, path: pluginRoot, pluginId },
      ],
      session: { workingDirectory: app, userConfigPath, projectConfigPaths: [projectConfigPath] },
    });
    const plugin = { name: "package:extra-skill", workingDirectory: app };
    const local = { name: "extra-skill", workingDirectory: app };
    assert.equal((await adapter.loadSkill(plugin)).content, "# Extra");
    assert.equal((await adapter.loadSkill(local)).content, "Local");
    const workflow = adapter.localSkillPort();
    await assert.rejects(workflow.loadSkill(plugin), /Skill not found/);
    assert.equal((await workflow.loadSkill(local)).content, "Local");
    await writeFile(
      projectConfigPath,
      JSON.stringify({ plugins: { enabledPlugins: { [pluginId]: false } } }),
    );
    await assert.rejects(adapter.loadSkill(plugin), /Skill not found/);
    assert.equal((await adapter.loadSkill(local)).content, "Local");
    await writeFile(userConfigPath, JSON.stringify({ features: { skill: false } }));
    await assert.rejects(adapter.loadSkill(local), /Skill not found/);
    await assert.rejects(workflow.loadSkill(local), /Skill not found/);
  });
});

test("判据 2：无附加目录时行为与改动前一致（回归）", async () => {
  await withWorkspace(async ({ app, home }) => {
    const commands = createNodeCustomCommandAdapter({ homeDirectory: home });
    const commandOutcome = await commands.discoverCommands({ workingDirectory: app });
    assert.deepEqual(commandOutcome.commands, []);

    const skills = createNodeSkillAdapter({ homeDirectory: home });
    const skillOutcome = await skills.discoverSkills({ workingDirectory: app });
    assert.deepEqual(skillOutcome.skills, []);
  });
});

test("判据 3：与主 workspace 相同的目录 / 重复目录不产生重复 root", async () => {
  await withWorkspace(async ({ app, backend, home }) => {
    const option = { extraRoots: [], homeDirectory: home, includeZcodeCommands: true };
    const baseline = await resolveDefaultCustomCommandRoots(app, option);
    const withDuplicate = await resolveDefaultCustomCommandRoots(app, {
      ...option,
      additionalDirectories: [backend, backend, app],
    });
    const added = withDuplicate.slice(baseline.length);
    // 每个附加目录贡献 .zcode + .agents 两个 root；重复项与主 workspace 自身都不追加。
    assert.deepEqual(
      added.map((root) => root.path),
      [resolve(backend, ".zcode", "commands"), resolve(backend, ".agents", "commands")],
    );

    const skillBaseline = await resolveDefaultSkillRoots(app, { homeDirectory: home });
    const skillWithDuplicate = await resolveDefaultSkillRoots(app, {
      additionalDirectories: [backend, backend, app],
      homeDirectory: home,
    });
    assert.deepEqual(
      skillWithDuplicate.slice(skillBaseline.length).map((root) => root.path),
      [resolve(backend, ".zcode", "skills"), resolve(backend, ".agents", "skills")],
    );
  });
});
