/**
 * 启动预热目标上限(X12,移植上游 v3.15.1)。
 *
 * 钉住的契约:启动只预热 active workspace 一个。会话 CLI 没有 idle 回收,
 * 预热 3 个 = 每个窗口常驻 3 份 Agent 进程内存;recentProjects 保持 dormant,
 * 预热失败也不扫描补位。
 *
 * 运行:cd packages/desktop && node --import tsx --test test/startupWorkspaceWarmup.test.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { appSettingsSchema, appSettingsPatchSchema } from "@zcode/shared";
import test from "node:test";
import {
  STARTUP_AGENT_WARMUP_LIMIT,
  resolveStartupAgentWarmupTargets,
  resolveStartupWindowBootstrap,
} from "../src/main/startupWorkspace.js";

const remote = {
  kind: "remote",
  workspacePath: "/project",
  target: { kind: "docker", container: "test" },
  lastOpenedAt: 2,
  lastConnectionStatus: "connected",
};

test("显式空标签不重开旧目录；关闭的远端仅可手动重连，损坏条目单独剔除", () => {
  const bad = { ...remote, target: { kind: "docker" } };
  const settings = appSettingsSchema.parse({
    lastOpenTabs: ["/stale"],
    lastWorkspaceSession: [],
    closedRemoteWorkspaceSessions: [bad, remote],
  });
  assert.deepEqual(settings.lastWorkspaceSession, []);
  assert.deepEqual(settings.closedRemoteWorkspaceSessions, [remote]);
  assert.deepEqual(
    appSettingsSchema
      .parse({ lastOpenTabs: ["/old"] })
      .lastWorkspaceSession.map((e) => e.workspacePath),
    ["/old"],
  );
  assert.deepEqual(
    appSettingsSchema.parse({ lastWorkspaceSession: [bad] }).lastWorkspaceSession,
    [],
  );
  const shifted = appSettingsSchema.parse({
    lastWorkspaceSession: [bad, remote, { kind: "local", workspacePath: "/active" }],
    lastActiveTabIndex: 2,
    closedRemoteWorkspaceSessions: null,
  });
  assert.equal(shifted.lastActiveTabIndex, 1);
  assert.equal(shifted.lastWorkspaceSession[shifted.lastActiveTabIndex]?.workspacePath, "/active");
  assert.equal(
    appSettingsPatchSchema.safeParse({ closedRemoteWorkspaceSessions: [bad] }).success,
    false,
  );
});

test("远端处于焦点时也检查真正要预热的本地主目录，不改为附加目录", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "warmup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const settingsFile = join(home, "settings.json");
  const workspacePath = join(home, "missing");
  await writeFile(
    settingsFile,
    JSON.stringify({
      lastWorkspaceSession: [remote, { kind: "local", workspacePath }],
      lastActiveTabIndex: 0,
      recentProjects: [home],
    }),
  );
  const startup = await resolveStartupWindowBootstrap({
    settingsFile,
    conversationWorkspaceDir: join(home, "conversations"),
  });
  assert.equal(startup.unavailableWorkspacePath, workspacePath);
  assert.deepEqual(startup.agentWarmupTargets, [{ workspacePath }]);
});

test("STARTUP_AGENT_WARMUP_LIMIT 收敛为 1(只预热 active workspace)", () => {
  assert.equal(STARTUP_AGENT_WARMUP_LIMIT, 1);
});

test("多工作区恢复时只返回 active workspace", () => {
  const targets = resolveStartupAgentWarmupTargets(
    {
      recentProjects: ["/projects/b", "/projects/c", "/projects/d"],
    },
    { workspacePath: "/projects/active" },
  );
  assert.deepEqual(
    targets.map((target) => target.workspacePath),
    ["/projects/active"],
  );
});

test("active workspace 路径退化(空串)时回落到最近项目,且仍只取 1 个", () => {
  // 上游语义:candidates 顺序 active → recent;空串 key 不可用被跳过,
  // 第一个可用 recent 接替;上限仍为 1。
  const targets = resolveStartupAgentWarmupTargets(
    { recentProjects: ["/projects/b", "/projects/c"] },
    { workspacePath: "" },
  );
  assert.deepEqual(
    targets.map((target) => target.workspacePath),
    ["/projects/b"],
  );
});

test("recentProjects 与 active 重复时按 identity key 去重", () => {
  const targets = resolveStartupAgentWarmupTargets(
    { recentProjects: ["/projects/active"] },
    { workspacePath: "/projects/active" },
  );
  assert.deepEqual(
    targets.map((target) => target.workspacePath),
    ["/projects/active"],
  );
});
