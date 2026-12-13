import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createNodeSkillAdapter } from "@zcode/adapters/skills";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createInMemorySessionEventStore,
  createModelId,
  createModelProviderId,
  createRootTraceContext,
  createSessionId,
  type Model,
  type ModelRequest,
} from "@zcode/contracts";
import { AgentRuntime } from "@zcode/core";
import { getSkillReferenceCatalog } from "../src/zcode-protocol/skill-reference-catalog.js";
import { inspectZCodeSkill, listZCodeSkills } from "../src/skills.js";
import { createConfig } from "@zcode/adapters/config";

/**
 * Composer 的 `$` 引用面板目录：内置技能包（bundled-skills）不得出现在里面（task-98）。
 *
 * 为什么必须锁这一层：bundled 技能由内置命令（/workflow）加载，不是用户管理或引用的对象；
 * 上游 v3.14.3 在 toResult 里加了 `.filter((skill) => skill.source !== "bundled")`，我方原本没有，
 * 而 create-app.ts 确实把 bundled root 注入了 AgentRuntime ⇒ 不滤掉就会在 `$` 面板里列出
 * dynamic-workflows（且因为本地化条目不可达，显示的是英文原文）。
 *
 * 断言打在最终消费点：不是「filter 写对了」，而是协议方法返回给 UI 的那个数组里没有它。
 *
 * 运行：cd apps/zcode-cli/packages/bootstrap && node --import tsx --import ../../../../packages/services/test/support/zcodeSourceResolver.mjs --test test/skillReferenceCatalogBundled.test.ts
 */

const WORKSPACE = { workspacePath: "/tmp", workspaceKey: "/tmp" };

function skill(overrides: Record<string, unknown>) {
  return {
    name: "x",
    description: "d",
    path: "/p/x/SKILL.md",
    directory: "/p/x",
    rootPath: "/p",
    scope: "user",
    source: "agents",
    safeToAutoLoad: true,
    frontmatterKeys: [],
    ...overrides,
  };
}

/** 一个最小可用的协议上下文：只提供 session 路径真正会读到的那两样。 */
function contextWithCatalog(skills: unknown[]) {
  const record = {
    app: {
      getSkillCatalog: async () => ({ skills, diagnostics: [], totalDiscovered: skills.length }),
    },
  };
  return {
    sessions: new Map([["sess_test", record]]),
    deps: {},
    logger: undefined,
  } as never;
}

test("bundled 技能不进引用面板（会话 authority 路径）", async () => {
  const context = contextWithCatalog([
    skill({ name: "dynamic-workflows", source: "bundled", scope: "system" }),
    skill({ name: "docx", source: "plugin", scope: "plugin", pluginName: "documents" }),
    skill({ name: "my-skill", source: "agents", scope: "project" }),
  ]);
  const result = await getSkillReferenceCatalog(context, {
    workspace: WORKSPACE,
    sessionId: "sess_test",
  });

  assert.equal(result.authority, "session");
  assert.deepEqual(
    result.skills.map((s) => s.name),
    ["docx", "my-skill"],
    "bundled 必须被滤掉，其余按原序保留",
  );
});

test("过滤是按 source 判的，不是按名字：同名但非 bundled 的技能要保留", async () => {
  const context = contextWithCatalog([
    skill({
      name: "dynamic-workflows",
      source: "plugin",
      scope: "plugin",
      pluginName: "zcode-guide",
    }),
  ]);
  const result = await getSkillReferenceCatalog(context, {
    workspace: WORKSPACE,
    sessionId: "sess_test",
  });
  assert.deepEqual(
    result.skills.map((s) => s.name),
    ["dynamic-workflows"],
    "名字不是判据——用户自己装的一份仍要可见",
  );
});

test("scope 映射与上游一致：plugin→plugin、project→workspace、其余→user", async () => {
  const context = contextWithCatalog([
    skill({ name: "a", source: "plugin", scope: "plugin" }),
    skill({ name: "b", source: "agents", scope: "project" }),
    skill({ name: "c", source: "agents", scope: "user" }),
  ]);
  const result = await getSkillReferenceCatalog(context, {
    workspace: WORKSPACE,
    sessionId: "sess_test",
  });
  assert.deepEqual(
    result.skills.map((s) => s.scope),
    ["plugin", "workspace", "user"],
  );
});

test("独立发现、检查与会话按来源准入声明根；损坏配置修复后只刷新开关", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zcode-configured-skills-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const workspace = join(home, "work");
  const workingDirectory = join(workspace, "src");
  const userConfigPath = join(home, "user.json");
  const projectConfigPath = join(home, "explicit.json");
  const projectFile = join(workspace, ".zcode", "config.json");
  const shared = join(home, "shared");
  const outside = join(home, "work-other");
  const root = join(workspace, "catalog");
  const config = { userConfigPath, workingDirectory, projectConfigPath };
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(join(workspace, ".zcode"));
  await mkdir(workingDirectory);
  const write = async (dir: string, name: string) => {
    await mkdir(join(dir, name), { recursive: true });
    const file = join(dir, name, "SKILL.md");
    await writeFile(file, `Body-${name}`);
    return file;
  };
  const denied = await write(shared, "denied");
  await write(shared, "shared");
  await write(root, "project");
  await write(outside, "outside");
  await write(join(workspace, ".agents", "skills"), "normal");
  await writeFile(
    userConfigPath,
    JSON.stringify({
      plugins: { enabled: false },
      skill: { [denied]: { enable: false } },
      skills: { roots: [shared], [denied]: { enable: true } },
    }),
  );
  await writeFile(projectFile, JSON.stringify({ skills: { roots: [outside] } }));
  await writeFile(
    projectConfigPath,
    JSON.stringify({
      skills: { roots: ["../catalog", outside], [denied]: { enable: true } },
    }),
  );
  const first = await listZCodeSkills(config);
  assert.deepEqual(
    first.skills.map(({ name, scope }) => [name, scope]),
    [
      ["normal", "project"],
      ["project", "project"],
      ["shared", "user"],
    ],
  );
  assert.equal(
    (await inspectZCodeSkill({ ...config, name: "project" })).skill.content,
    "Body-project",
  );
  for (const name of ["denied", "outside"]) {
    await assert.rejects(inspectZCodeSkill({ ...config, name }), /Skill not found/);
  }
  await writeFile(projectFile, "{");
  const session = createConfig(config).sources.skills;
  const adapter = createNodeSkillAdapter({ homeDirectory: home, session });
  const request = { workingDirectory, name: "project" };
  await assert.rejects(adapter.loadSkill(request), /config/i);
  await writeFile(projectFile, "{}");
  await write(join(workspace, "late-root"), "late");
  await writeFile(projectConfigPath, JSON.stringify({ skills: { roots: ["../late-root"] } }));
  assert.equal((await adapter.loadSkill(request)).content, "Body-project");
  await assert.rejects(adapter.loadSkill({ workingDirectory, name: "late" }), /Skill not found/);
  assert.ok((await listZCodeSkills(config)).skills.some(({ name }) => name === "late"));
});

test("从另一仓库的链接打开子目录，项目声明与禁用均来自实际工作树", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zcode-aliased-skills-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const workspace = join(home, "work");
  const link = join(home, "app");
  const standard = join(workspace, ".agents", "skills", "hidden");
  const actual = join(workspace, "custom", "actual");
  const alias = join(workspace, "other", "alias");
  for (const dir of [
    join(home, ".git"),
    join(workspace, ".git"),
    join(workspace, "src"),
    standard,
    actual,
    alias,
  ]) {
    await mkdir(dir, { recursive: true });
  }
  try {
    await symlink(join(workspace, "src"), link, "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("当前系统不允许创建符号链接");
  }
  for (const dir of [standard, actual, alias]) await writeFile(join(dir, "SKILL.md"), "Body");
  const userConfigPath = join(home, "user.json");
  await writeFile(userConfigPath, JSON.stringify({ plugins: { enabled: false } }));
  await writeFile(
    join(home, "zcode.json"),
    JSON.stringify({ skills: { roots: [join(workspace, "other")] } }),
  );
  await writeFile(
    join(workspace, "zcode.json"),
    JSON.stringify({
      skills: { roots: ["../custom"], [join(standard, "SKILL.md")]: { enable: false } },
    }),
  );
  const { skills } = await listZCodeSkills({ workingDirectory: link, userConfigPath });
  assert.deepEqual(
    skills.map((skill) => skill.name),
    ["actual"],
  );
});

test("同一会话下一轮按当前技能重建一次列表；system 快照、压缩与冷恢复不复活旧技能", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "zcode-live-skills-"));
  const workspacePath = join(home, "workspace");
  const dir = join(workspacePath, ".zcode", "skills", "draft");
  const path = join(dir, "SKILL.md");
  const userConfigPath = join(home, "config.json");
  const sessionId = createSessionId("skill-refresh");
  const trace = createRootTraceContext({ sessionId });
  const store = createSqliteSessionStore({
    dbPath: join(home, "session.sqlite"),
    backupRootDir: join(home, "backup"),
  });
  t.after(async () => {
    store.close();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(workspacePath, ".git"), { recursive: true });
  // 拦在模型边界：真实 runtime、SQLite、权限执行器和请求投影，不依赖外部供应商。
  const requests: ModelRequest[] = [];
  const model: Model = {
    providerId: createModelProviderId("local-test"),
    modelId: createModelId("skills-test"),
    properties: {
      requiresMfjsToolSchema: false,
      contextWindow: 128000,
      inputFormat: {
        supportsText: true,
        supportsImage: false,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
    },
    optionSpecs: {
      reasoningLevel: { values: ["off"], map: "{}" },
      maxOutputTokens: { max: 4096, map: "{}" },
    },
    options: {},
    bind: () => model,
    async generateText(request) {
      requests.push(request);
      if (guidePending) {
        guidePending = false;
        await runtime.steerTurn({
          delivery: "guide",
          input: "Guide disabled",
          toolDisallowlist: ["Skill"],
        });
      }
      return { text: "Noted.", finishReason: "stop", usage: { inputTokens: 200, outputTokens: 4 } };
    },
    async *streamText(request) {
      summaryRequests.push(JSON.stringify(request.messages));
      yield { type: "text_start", id: "summary" };
      yield { type: "text_delta", id: "summary", text: "Summary of prior turns." };
      yield { type: "text_end", id: "summary" };
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 200, outputTokens: 6 } };
    },
  };
  let guidePending = false;
  const summaryRequests: string[] = [];
  const open = () =>
    new AgentRuntime(
      sessionId,
      {
        workingDirectory: workspacePath,
        modelStreaming: "off",
        titleGeneration: { enabled: false },
        modelSelection: { providerId: model.providerId, modelId: model.modelId },
        toolAllowlist: ["Skill"],
      },
      {
        eventStore: createInMemorySessionEventStore(),
        sessionStore: store,
        modelFactory: () => model,
        skillPort: createNodeSkillAdapter({
          homeDirectory: home,
          session: { workingDirectory: workspacePath, userConfigPath, projectConfigPaths: [] },
        }),
      },
    );
  const runtime = open();
  const catalog = async () =>
    getSkillReferenceCatalog(
      {
        sessions: new Map([
          [sessionId, { app: { getSkillCatalog: () => runtime.getSkillCatalog(trace) } }],
        ]),
      } as never,
      { sessionId, workspace: { workspacePath, workspaceKey: workspacePath } },
    );
  const listing = () =>
    requests
      .at(-1)!
      .messages.map(({ content }) => JSON.stringify(content))
      .filter((text) => text.includes("The following skills are available"));
  const system = () => requests.at(-1)!.messages.filter(({ role }) => role === "system");
  const write = async (name: string, version: string) => {
    await writeFile(
      path,
      `---\nname: ${name}\ndescription: version-${version}\n---\nBody-${version}\n`,
    );
  };
  await runtime.executeTurn("First question");
  const firstSystem = system();
  assert.deepEqual(listing(), []);
  await mkdir(dir, { recursive: true });
  await write("draft", "one");
  assert.deepEqual(
    (await catalog()).skills.map((item) => item.name),
    ["draft"],
  );
  await runtime.executeTurn("Second question");
  assert.deepEqual(system(), firstSystem);
  assert.equal(listing().length, 1);
  assert.match(listing()[0], /draft: version-one/);
  assert.doesNotMatch(listing()[0], /Body-one/);
  await write("draft", "two");
  await runtime.executeTurn("Third question");
  assert.equal(listing().length, 1);
  assert.match(listing()[0], /draft: version-two/);
  assert.doesNotMatch(listing()[0], /version-one/);
  const loaded = await runtime
    .getToolExecutor()
    .execute({ id: "load", name: "Skill", input: { skill: "draft" } });
  assert.equal(loaded.success, true, loaded.error?.message);
  assert.match(String(loaded.output), /Body-two/);
  // 已出现在模型清单的项目技能换成越界链接后，不得向工具或下一轮请求泄露内容。
  const external = join(home, "outside.md");
  await writeFile(external, "---\nname: draft\ndescription: hidden\n---\nHidden\n");
  await rm(path);
  try {
    await symlink(external, path, "file");
    const redirected = await runtime
      .getToolExecutor()
      .execute({ id: "redirect", name: "Skill", input: { skill: "draft" } });
    assert.equal(redirected.success, false);
    assert.deepEqual((await catalog()).skills, []);
    await runtime.executeTurn("Redirected");
    assert.deepEqual(listing(), []);
    await rm(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  await write("draft", "two");
  await runtime.executeTurn("Repaired");
  assert.match(listing()[0], /draft: version-two/);
  const unchanged = listing();
  await runtime.executeTurn("Unchanged");
  assert.deepEqual(listing(), unchanged);
  guidePending = true;
  await runtime.executeTurn("Guide enabled");
  assert.match(JSON.stringify(requests.at(-2)?.messages), /Guide enabled/);
  assert.match(JSON.stringify(requests.at(-2)?.messages), /The following skills are available/);
  assert.match(JSON.stringify(requests.at(-1)?.messages), /Guide disabled/);
  assert.doesNotMatch(
    JSON.stringify(requests.at(-1)?.messages),
    /The following skills are available/,
  );
  assert.equal(
    requests.at(-1)?.tools?.some(({ name }) => name === "Skill"),
    false,
  );
  await runtime.executeTurn("Without skills", undefined, { toolDisallowlist: ["Skill"] });
  assert.deepEqual(listing(), []);
  assert.ok(!requests.at(-1)?.tools?.some(({ name }) => name === "Skill"));
  await write("renamed", "three");
  await runtime.executeTurn("Renamed");
  assert.match(listing()[0], /renamed: version-three/);
  assert.doesNotMatch(listing()[0], /draft: version-/);
  await writeFile(userConfigPath, JSON.stringify({ skills: { [path]: { enable: false } } }));
  await runtime.executeTurn("Disabled");
  assert.deepEqual(listing(), []);
  assert.deepEqual((await catalog()).skills, []);
  const blocked = await runtime
    .getToolExecutor()
    .execute({ id: "deny", name: "Skill", input: { skill: "renamed" } });
  assert.equal(blocked.success, false);
  assert.match(blocked.error!.message, /Skill not found/);
  await writeFile(userConfigPath, "{}");
  await runtime.executeTurn("Restored");
  assert.match(listing()[0], /renamed: version-three/);
  await rm(path);
  await runtime.executeTurn("Deleted");
  assert.deepEqual(listing(), []);
  assert.deepEqual((await catalog()).skills, []);
  assert.ok(JSON.stringify(requests.at(-1)!.messages).includes("First question"));
  await write("temporary", "four");
  await runtime.executeTurn("Before compaction");
  assert.match(listing()[0], /temporary: version-four/);
  await rm(path);
  await runtime.executeTurn("/compact");
  assert.equal(summaryRequests.length, 1);
  assert.doesNotMatch(summaryRequests[0]!, /The following skills are available/);
  await runtime.executeTurn("After compaction");
  assert.deepEqual(listing(), []);
  await write("fresh", "five");
  const resumed = open();
  await resumed.resumeFromStore();
  await resumed.executeTurn("Cold resume");
  assert.equal(listing().length, 1);
  assert.match(listing()[0], /fresh: version-five/);
  assert.doesNotMatch(listing()[0], /version-four/);
});
