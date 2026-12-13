import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";
import { buildRemoteWorkspaceIdentity } from "@zcode/shared";
import { getWorkspaceHash } from "../src/paths.js";
import { createSettingService } from "../src/setting/settingService.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createWorkspaceRegistryService } from "../src/session/workspaceRegistry.js";
import {
  createFilesMaintenancePort,
  createSettingsMaintenancePort,
  createSqliteWorkspaceMaintenancePort,
  createWorkspaceMaintenance,
  type WorkspaceMaintenancePorts,
} from "../src/workspace-maintenance/index.js";

/**
 * 工作区显示与数据清理（docs/development/workspace-registry.md §2.5）。
 *
 * 这批断言针对的是不可撤销的操作，所以覆盖的是「删错」与「删不干净」两个方向：
 * 计数驱动确认框文案；purge 必须幂等、注册表行最后删、运行中拒绝、互斥。
 */

const KEY = "/repo/a";
const OTHER = "/repo/b";

type Call = string;

function fakePorts(overrides: Partial<WorkspaceMaintenancePorts> = {}) {
  const calls: Call[] = [];
  const tables: Record<string, number> = {
    tasks: 3,
    automations: 1,
    automationRuns: 2,
    offPeakTasks: 1,
  };
  let groups = 2;
  let registry = 1;
  let settingsRemaining = 2;
  let legacySnapshots = 4;
  let checkpoints = 2;
  let running = false;
  let failOn: string | null = null;
  const ports: WorkspaceMaintenancePorts = {
    database: {
      async acquirePurgeLock() {
        calls.push("lock");
        return async () => {
          calls.push("unlock");
        };
      },
      async measure(category) {
        return tables[category] ?? 0;
      },
      async purge(category, workspaceKey) {
        calls.push(`db:${category}:${workspaceKey}`);
        if (failOn === category) {
          failOn = null;
          throw new Error("interrupted");
        }
        const count = tables[category] ?? 0;
        tables[category] = 0;
        return count;
      },
      async measureEmptyTaskGroups() {
        return groups;
      },
      async purgeEmptyTaskGroups(workspaceKey) {
        calls.push(`db:taskGroups:${workspaceKey}`);
        const count = groups;
        groups = 0;
        return count;
      },
      async measureRegistryRow() {
        return registry;
      },
      async purgeRegistryRow(workspaceKey) {
        calls.push(`db:registry:${workspaceKey}`);
        const count = registry;
        registry = 0;
        return count;
      },
    },
    files: {
      async measure() {
        return { legacySnapshots, checkpoints };
      },
      async purge() {
        calls.push("files");
        const deleted = { legacySnapshots, checkpoints };
        legacySnapshots = 0;
        checkpoints = 0;
        return deleted;
      },
    },
    settings: {
      async setHidden(key, value) {
        calls.push(`hidden:${key}:${value}`);
        return true;
      },
      async measure() {
        return settingsRemaining;
      },
      async purge() {
        calls.push("settings");
        const count = settingsRemaining;
        settingsRemaining = 0;
        return count;
      },
    },
    registryChanged() {
      calls.push("invalidate");
    },
    activity: {
      async hasRunningWork() {
        return running;
      },
    },
    audit: {
      async record(entry) {
        calls.push(`audit:${entry.action}`);
      },
    },
    ...overrides,
  };
  return {
    ports,
    calls,
    setRunning(value: boolean) {
      running = value;
    },
    failNext(category: string) {
      failOn = category;
    },
  };
}

test("measure 汇总每项计数，并列出不删项", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  const measure = await service.measureWorkspace({ workspacePath: KEY });

  assert.equal(measure.workspaceKey, KEY);
  assert.equal(measure.running, false);
  const byId = Object.fromEntries(measure.categories.map((item) => [item.id, item.count]));
  assert.equal(byId.tasks, 3);
  assert.equal(byId.automations, 1);
  assert.equal(byId.automationRuns, 2);
  assert.equal(byId.offPeakTasks, 1);
  assert.equal(byId.taskGroups, 2);
  assert.equal(byId.legacySnapshots, 4);
  assert.equal(byId.checkpoints, 2);
  assert.equal(byId.workspaceSettings, 2);
  // 0 计数的项不进列表：确认框不该列「删除 0 条」。
  assert.equal(byId.workspaceRegistry, 1);
  assert.deepEqual(
    measure.skipped.map((item) => item.id),
    ["cliSessions", "subagentTranscripts", "memory", "mcpTrust", "hookTrust"],
  );
});

test("identity 存在时以 identity 为单元（不是路径）", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  const measure = await service.measureWorkspace({
    workspacePath: "/local/folder",
    workspaceIdentity: "ssh://host/repo ",
  });
  assert.equal(measure.workspaceKey, "ssh://host/repo");
});

test("purge 顺序：数据 → 设置/文件 → 注册表行最后，且结果自洽", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  const result = await service.purgeWorkspace({ workspacePath: KEY });

  assert.equal(result.completed, true);
  assert.equal(result.deleted.tasks, 3);
  assert.equal(result.deleted.workspaceRegistry, 1);
  assert.deepEqual(result.remaining, {
    tasks: 0,
    taskGroups: 0,
    automations: 0,
    automationRuns: 0,
    offPeakTasks: 0,
    workspaceRegistry: 0,
    legacySnapshots: 0,
    checkpoints: 0,
    workspaceSettings: 0,
  });
  // 注册表行必须是最后一个写操作（审计在它之后写）。
  assert.deepEqual(harness.calls.slice(-4), [
    `db:registry:${KEY}`,
    "invalidate",
    "audit:purge",
    "unlock",
  ]);
});

test("purge 幂等：第二次全 0，仍判为 completed", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  await service.purgeWorkspace({ workspacePath: KEY });
  const second = await service.purgeWorkspace({ workspacePath: KEY });
  assert.deepEqual(
    Object.values(second.deleted).filter((count) => (count ?? 0) > 0),
    [],
  );
  assert.equal(second.completed, true);
});

test("中断后重试：失败时不删注册表行，重试可完成", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  harness.failNext("automations");
  await assert.rejects(() => service.purgeWorkspace({ workspacePath: KEY }));
  assert.equal(
    harness.calls.some((call) => call.startsWith("db:registry:")),
    false,
    "中途失败时不能先删注册表行（否则留下不可见孤儿）",
  );
  const retry = await service.purgeWorkspace({ workspacePath: KEY });
  assert.equal(retry.completed, true);
  assert.equal(retry.deleted.workspaceRegistry, 1);
});

test("运行中的工作区拒绝删除，且不产生任何删除", async () => {
  const harness = fakePorts();
  harness.setRunning(true);
  const service = createWorkspaceMaintenance(harness.ports);
  await assert.rejects(() => service.purgeWorkspace({ workspacePath: KEY }), /workspace_running/);
  assert.deepEqual(
    harness.calls.filter((call) => call.startsWith("db:")),
    [],
  );
});

test("清理在服务侧拒绝所有非空 identity，不能把远端键伪装成路径", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  const remote = buildRemoteWorkspaceIdentity(KEY, { kind: "docker", container: "one" });
  for (const ref of [
    { workspacePath: KEY, workspaceIdentity: ` ${remote} ` },
    { workspacePath: KEY, workspaceIdentity: "unknown-identity" },
    { workspacePath: KEY, workspaceIdentity: KEY },
    { workspacePath: remote },
  ]) {
    await assert.rejects(service.purgeWorkspace(ref), /workspace_not_local/);
  }
  assert.deepEqual(harness.calls, []);
  const result = await service.purgeWorkspace({ workspacePath: KEY, workspaceIdentity: "  " });
  assert.equal(result.deleted.tasks, 3);
});

test("移除只写隐藏键；写入失败时不广播成功，允许重试", async () => {
  const harness = fakePorts();
  const service = createWorkspaceMaintenance(harness.ports);
  const write = harness.ports.settings.setHidden;
  harness.ports.settings.setHidden = async () => {
    throw new Error("cannot persist");
  };
  await assert.rejects(service.removeWorkspaceFromList({ workspacePath: KEY }), /cannot persist/);
  assert.ok(!harness.calls.includes("invalidate"));
  harness.ports.settings.setHidden = write;
  const result = await service.removeWorkspaceFromList({ workspacePath: KEY });
  assert.equal(result.removed, true);
  assert.ok(harness.calls.includes(`hidden:${KEY}:true`));
  assert.ok(harness.calls.includes("audit:removeFromList"));
  assert.ok(harness.calls.includes("invalidate"));
  assert.equal(await harness.ports.database.measureRegistryRow(KEY), 1);
  assert.equal(await harness.ports.database.measure("tasks", KEY), 3);
});

/**
 * 真实 schema 上的适配器验证：建库走真实迁移路径（runTasksDatabaseMigrations），
 * 不手写 CREATE TABLE。
 *
 * 这条约束是被真实事故换来的：早先的夹具手写了上游列 `off_peak_tasks.dispatch_status`，
 * 于是单测绿、真机 `no such column`。手写 CREATE TABLE 等于把「我以为的 schema」当成事实，
 * 它永远比真实迁移乐观。因此这里的每个用例都在迁移出来的库上跑。
 */
function createMigratedDatabase(): { databasePath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "zcode-workspace-maintenance-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const db = new DatabaseSync(databasePath);
  runTasksDatabaseMigrations(db);
  db.close();
  return {
    databasePath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function openDatabase(databasePath: string): DatabaseSync {
  return new DatabaseSync(databasePath);
}

test("跨窗口清理互斥：复测期间另一宿主不能提交，结束后可重试", async () => {
  const { databasePath, cleanup } = createMigratedDatabase();
  const first = createSqliteWorkspaceMaintenancePort({ databasePath });
  const second = createSqliteWorkspaceMaintenancePort({ databasePath });
  const harness = fakePorts({ database: first, activity: first });
  const other = createWorkspaceMaintenance(fakePorts({ database: second, activity: second }).ports);
  const measure = harness.ports.settings.measure;
  harness.ports.settings.measure = async (key) => {
    await assert.rejects(
      other.purgeWorkspace({ workspacePath: OTHER }),
      /workspace_purge_in_progress/,
    );
    return measure(key);
  };
  try {
    await createWorkspaceMaintenance(harness.ports).purgeWorkspace({ workspacePath: KEY });
    assert.equal((await other.purgeWorkspace({ workspacePath: OTHER })).completed, true);
  } finally {
    first.close();
    second.close();
    cleanup();
  }
});

test("宿主隐藏按身份隔离：同路径、并发移除、重启、任务回填、显式恢复与本机清理", async (t) => {
  const { databasePath, cleanup } = createMigratedDatabase();
  const home = mkdtempSync(join(tmpdir(), "workspace-settings-"));
  const previous = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  const db = openDatabase(databasePath);
  const database = createSqliteWorkspaceMaintenancePort({ databasePath });
  const repo = new TaskIndexRepo(databasePath);
  t.after(() => {
    db.close();
    database.close();
    repo.close();
    if (previous === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previous;
    rmSync(home, { recursive: true, force: true });
    cleanup();
  });
  const a = buildRemoteWorkspaceIdentity(KEY, { kind: "docker", container: "one" });
  const b = buildRemoteWorkspaceIdentity(KEY, { kind: "docker", container: "two" });
  const now = Date.now();
  const insert = db.prepare(`INSERT INTO tasks
    (workspace_key, workspace_path, workspace_identity, task_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (const key of [KEY, a, b]) insert.run(key, KEY, key === KEY ? null : key, "t1", now, now);
  const host = () => {
    const settings = createSettingService();
    const registry = createWorkspaceRegistryService({
      listEntries: () => repo.listWorkspaceRegistryEntries(),
      readHiddenKeys: async () => (await settings.get()).hiddenWorkspaceKeys,
    });
    const harness = fakePorts({
      database,
      activity: database,
      files: createFilesMaintenancePort({ configDir: home }),
      settings: createSettingsMaintenancePort({ read: settings.get, update: settings.update }),
    });
    return { settings, registry, maintenance: createWorkspaceMaintenance(harness.ports) };
  };
  const first = host();
  const second = host();
  await first.settings.update({
    workspaceDisplayNames: { [KEY]: "Local", [a]: "Remote" },
    workspaceAdditionalDirectories: { [KEY]: ["/local/lib"], [a]: ["/remote/lib"] },
    lastActiveTaskByWorkspace: { [KEY]: "t1", [a]: "t2" },
  });
  const initial = await first.registry.listWorkspaceRegistry();
  assert.deepEqual(new Set(initial.entries.map((e) => e.workspaceKey)), new Set([KEY, a, b]));
  const local = { workspacePath: KEY };
  const one = { workspacePath: KEY, workspaceIdentity: `  ${a} ` };
  // 同一宿主收到的连续意图必须按先后提交，即使前一个移除仍在等待磁盘。
  await Promise.all([
    first.maintenance.removeWorkspaceFromList(one),
    first.maintenance.restoreWorkspaceToList(one),
  ]);
  assert.equal((await second.settings.get()).hiddenWorkspaceKeys, undefined);
  await Promise.all([
    first.maintenance.removeWorkspaceFromList(one),
    second.maintenance.removeWorkspaceFromList(local),
  ]);
  const restarted = host();
  await restarted.settings.update({
    lastWorkspaceSession: [{ kind: "local", workspacePath: KEY }],
  });
  insert.run(a, KEY, a, "t2", now, now + 1);
  for (const client of [restarted, first, second]) {
    const result = await client.registry.listWorkspaceRegistry({ pinnedKeys: [KEY, a] });
    assert.deepEqual(
      result.entries.map((e) => e.workspaceKey),
      [b],
    );
    assert.deepEqual(
      result.defaultView.map((e) => e.workspaceKey),
      [b],
    );
    assert.deepEqual(new Set(result.hiddenKeys), new Set([a, KEY]));
  }
  assert.equal(await database.measureRegistryRow(a), 1);
  assert.equal(await database.measure("tasks", a), 2);
  assert.equal((await restarted.settings.get()).workspaceDisplayNames?.[KEY], "Local");
  await restarted.maintenance.restoreWorkspaceToList(one);
  const visible = await second.registry.listWorkspaceRegistry();
  assert.deepEqual(
    visible.entries.map((e) => e.workspaceKey),
    [a, b],
  );
  assert.equal(visible.entries[0]?.activeSessionCount, 2);
  assert.deepEqual(visible.hiddenKeys, [KEY]);
  for (const name of ["workspace-mcp-trust-v1.json", "workspace-hook-trust-v1.json"]) {
    mkdirSync(join(home, "security"), { recursive: true });
    writeFileSync(join(home, "security", name), "preserve");
  }
  for (const root of ["sessions", "checkpoints"]) {
    const directory = join(home, root, getWorkspaceHash(KEY));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "record"), "local");
  }
  const result = await first.maintenance.purgeWorkspace(local);
  assert.equal(result.completed, true);
  assert.equal(result.deleted.workspaceSettings, 4);
  assert.equal(result.deleted.legacySnapshots, 1);
  assert.equal(result.deleted.checkpoints, 1);
  assert.equal("hookTrust" in result.deleted, false);
  const saved = await restarted.settings.get();
  assert.equal(saved.hiddenWorkspaceKeys, undefined);
  assert.deepEqual(saved.workspaceDisplayNames, { [a]: "Remote" });
  assert.deepEqual(saved.workspaceAdditionalDirectories, { [a]: ["/remote/lib"] });
  assert.deepEqual(saved.lastActiveTaskByWorkspace, { [a]: "t2" });
  for (const name of ["workspace-mcp-trust-v1.json", "workspace-hook-trust-v1.json"]) {
    assert.equal(readFileSync(join(home, "security", name), "utf8"), "preserve");
  }
  const after = await restarted.registry.listWorkspaceRegistry();
  assert.deepEqual(
    after.entries.map((e) => e.workspaceKey),
    [a, b],
  );
});

test("迁移后的真实 schema：每一项 measure 的 SQL 都能执行（列名护栏）", async () => {
  const { databasePath, cleanup } = createMigratedDatabase();
  const port = createSqliteWorkspaceMaintenancePort({ databasePath });
  try {
    // 五处按 workspace_key 的统计 + 分组统计 + 注册表行 + 运行态判定：任何一处引用了
    // 真实库里不存在的列，这里都会以 no such column 失败——这正是真机上炸掉的那一类错误。
    for (const category of ["tasks", "automations", "automationRuns", "offPeakTasks"] as const) {
      assert.equal(await port.measure(category, KEY), 0);
    }
    assert.equal(await port.measureEmptyTaskGroups(KEY), 0);
    assert.equal(await port.measureRegistryRow(KEY), 0);
    assert.equal(await port.hasRunningWork(KEY), false);
  } finally {
    port.close();
    cleanup();
  }
});

test("真实 schema：按 workspace_key 精确命中，另一个工作区不受影响", async () => {
  const { databasePath, cleanup } = createMigratedDatabase();
  const now = Date.now();
  const db = openDatabase(databasePath);
  db.exec(`
    INSERT INTO tasks (workspace_key, workspace_path, task_id, task_status, created_at, updated_at)
      VALUES ('${KEY}','${KEY}','t1','completed',${now},${now}), ('${KEY}','${KEY}','t2','completed',${now},${now}), ('${OTHER}','${OTHER}','t3','completed',${now},${now});
    INSERT INTO task_groups (group_id, title, created_at, updated_at) VALUES ('own','Own',${now},${now}), ('shared','Shared',${now},${now});
    INSERT INTO task_group_members (group_id, workspace_key, workspace_path, task_id, added_at, created_at, updated_at)
      VALUES ('own','${KEY}','${KEY}','t1',${now},${now},${now}), ('shared','${KEY}','${KEY}','t2',${now},${now},${now}), ('shared','${OTHER}','${OTHER}','t3',${now},${now},${now});
    INSERT INTO task_group_workspace_bootstraps (workspace_key, created_at, updated_at) VALUES ('${KEY}',${now},${now});
    INSERT INTO task_group_view_node_orders (node_type, node_key, sort_order, created_at, updated_at)
      VALUES ('group','own',0,${now},${now}), ('group','shared',1,${now},${now}),
        ('task',json_array('${KEY}','t1'),2,${now},${now}), ('task',json_array('${OTHER}','t3'),3,${now},${now});
    INSERT INTO automations (automation_id, title, cron_expr, prompt, workspace_key, workspace_path, created_at, updated_at)
      VALUES ('a1','A','0 * * * *','p','${KEY}','${KEY}',${now},${now});
    INSERT INTO automation_runs (run_id, automation_id, workspace_key, created_at, updated_at) VALUES ('r1','a1','${KEY}',${now},${now});
    INSERT INTO off_peak_tasks (off_peak_task_id, prompt, permission_mode, workspace_key, workspace_path, status, queued_at, created_at, updated_at)
      VALUES ('o1','p','build','${KEY}','${KEY}','queued',${now},${now},${now});
    INSERT INTO workspace_registry (workspace_key, workspace_path, first_seen_at, last_activity_at, session_count, sources)
      VALUES ('${KEY}','${KEY}',${now},${now},2,'[]'), ('${OTHER}','${OTHER}',${now},${now},1,'[]');
  `);
  db.close();

  const port = createSqliteWorkspaceMaintenancePort({ databasePath });
  const service = createWorkspaceMaintenance(fakePorts({ database: port, activity: port }).ports);
  try {
    const measure = await service.measureWorkspace({ workspacePath: KEY });
    const byId = Object.fromEntries(measure.categories.map((item) => [item.id, item.count]));
    assert.equal(byId.tasks, 2);
    assert.equal(byId.automations, 1);
    assert.equal(byId.automationRuns, 1);
    assert.equal(byId.offPeakTasks, 1);
    assert.equal(measure.running, false);

    const result = await service.purgeWorkspace({ workspacePath: KEY });
    assert.equal(result.completed, true);

    const verify = openDatabase(databasePath);
    const countOf = (sql: string, key: string) =>
      Number((verify.prepare(sql).get(key) as { count: number }).count);
    assert.equal(countOf("SELECT COUNT(*) AS count FROM tasks WHERE workspace_key = ?", OTHER), 1);
    assert.equal(countOf("SELECT COUNT(*) AS count FROM tasks WHERE workspace_key = ?", KEY), 0);
    assert.equal(
      countOf("SELECT COUNT(*) AS count FROM workspace_registry WHERE workspace_key = ?", KEY),
      0,
    );
    assert.equal(
      countOf("SELECT COUNT(*) AS count FROM workspace_registry WHERE workspace_key = ?", OTHER),
      1,
    );
    const groups = verify
      .prepare("SELECT group_id FROM task_groups ORDER BY group_id")
      .all() as Array<{ group_id: string }>;
    assert.deepEqual(
      groups.map((row) => row.group_id),
      ["shared"],
    );
    assert.deepEqual(
      verify
        .prepare("SELECT node_key FROM task_group_view_node_orders ORDER BY sort_order")
        .all()
        .map((row) => row.node_key),
      ["shared", JSON.stringify([OTHER, "t3"])],
    );
    verify.close();
  } finally {
    port.close();
    cleanup();
  }
});

test("真实 schema：运行中的任务 / 已认领的闲时任务 / 运行中的自动化都让删除被拒", async () => {
  const { databasePath, cleanup } = createMigratedDatabase();
  const now = Date.now();
  const db = openDatabase(databasePath);

  const port = createSqliteWorkspaceMaintenancePort({ databasePath });
  try {
    assert.equal(await port.hasRunningWork(KEY), false, "空库不算运行中");

    db.exec(`INSERT INTO tasks (workspace_key, workspace_path, task_id, task_status, created_at, updated_at)
      VALUES ('${KEY}','${KEY}','t1','running',${now},${now});`);
    assert.equal(await port.hasRunningWork(KEY), true, "任务 running");

    db.exec("DELETE FROM tasks");
    db.exec(`INSERT INTO off_peak_tasks (off_peak_task_id, prompt, permission_mode, workspace_key, workspace_path, status, queued_at, created_at, updated_at)
      VALUES ('o1','p','build','${KEY}','${KEY}','queued',${now},${now},${now});`);
    db.exec("UPDATE off_peak_tasks SET claim_running = 1 WHERE off_peak_task_id = 'o1'");
    assert.equal(await port.hasRunningWork(KEY), true, "闲时任务已认领");

    db.exec("DELETE FROM off_peak_tasks");
    db.exec(`INSERT INTO automations (automation_id, title, cron_expr, prompt, workspace_key, workspace_path, running, created_at, updated_at)
      VALUES ('a1','A','0 * * * *','p','${KEY}','${KEY}',1,${now},${now});`);
    assert.equal(await port.hasRunningWork(KEY), true, "自动化 running");

    await assert.rejects(
      () =>
        createWorkspaceMaintenance(
          fakePorts({ database: port, activity: port }).ports,
        ).purgeWorkspace({ workspacePath: KEY }),
      /workspace_running/,
    );
  } finally {
    db.close();
    port.close();
    cleanup();
  }
});
