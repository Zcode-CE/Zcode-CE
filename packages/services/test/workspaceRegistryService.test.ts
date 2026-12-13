import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ServiceCollection } from "../src/collection.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";
import {
  createWorkspaceRegistryService,
  IWorkspaceRegistryService,
} from "../src/session/workspaceRegistry.js";
import { createWorkspaceRegistryRepo } from "../src/session/workspaceRegistryRepo.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const DAY = 24 * 60 * 60 * 1000;

async function countChildProcesses(): Promise<number | null> {
  if (process.platform !== "linux") return null;
  const text = (await readFile(`/proc/self/task/${process.pid}/children`, "utf8")).trim();
  return text ? text.split(/\s+/).length : 0;
}

function withTempDb(run: (db: DatabaseSync, path: string) => void | Promise<void>) {
  return (async () => {
    const dir = await mkdtemp(join(tmpdir(), "ws-registry-service-"));
    const path = join(dir, "tasks-index.sqlite");
    const db = new DatabaseSync(path);
    try {
      await run(db, path);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  })();
}

function insertTask(
  db: DatabaseSync,
  row: { key: string; taskId: string; updatedAt: number; archived?: number },
) {
  db.prepare(
    "INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, created_at, updated_at, pinned, archived, deleted) VALUES (?,?,?,?,?,?,?,0,?,0)",
  ).run(
    row.key,
    row.key,
    null,
    row.taskId,
    row.taskId,
    row.updatedAt,
    row.updatedAt,
    row.archived ?? 0,
  );
}

test("默认视图 = 最近活跃窗口 ∪ 置顶；窗口外的条目只在全集里", async () => {
  const now = 1_800_000_000_000;
  const service = createWorkspaceRegistryService({
    readHiddenKeys: async () => undefined,
    now: () => now,
    listEntries: async () => [
      {
        workspaceKey: "/proj/recent",
        workspacePath: "/proj/recent",
        firstSeenAt: now - 2 * DAY,
        lastActivityAt: now - DAY,
        sessionCount: 3,
        activeSessionCount: 3,
        sources: ["task-index"],
      },
      {
        workspaceKey: "/proj/stale",
        workspacePath: "/proj/stale",
        firstSeenAt: now - 400 * DAY,
        lastActivityAt: now - 200 * DAY,
        sessionCount: 9,
        activeSessionCount: 9,
        sources: ["task-index"],
      },
      {
        workspaceKey: "/proj/pinned-stale",
        workspacePath: "/proj/pinned-stale",
        firstSeenAt: now - 400 * DAY,
        lastActivityAt: now - 300 * DAY,
        sessionCount: 1,
        activeSessionCount: 1,
        sources: ["task-index"],
      },
    ],
  });

  const result = await service.listWorkspaceRegistry({ pinnedKeys: ["/proj/pinned-stale"] });
  assert.equal(result.windowDays, 30, "默认窗口必须是产品决定的 30 天");
  assert.deepEqual(
    result.entries.map((entry) => entry.workspaceKey).sort(),
    ["/proj/pinned-stale", "/proj/recent", "/proj/stale"],
    "全集必须包含窗口外的条目（「能全看」）",
  );
  assert.deepEqual(
    result.defaultView.map((entry) => entry.workspaceKey),
    ["/proj/recent", "/proj/pinned-stale"],
    "默认视图 = 窗口内 ∪ 置顶，且按最近活动降序",
  );

  const withoutPinned = await service.listWorkspaceRegistry();
  assert.ok(
    !withoutPinned.defaultView.some((entry) => entry.workspaceKey === "/proj/pinned-stale"),
    "没有置顶偏好时，窗口外条目不得进入默认视图",
  );
});

test("坏行被丢弃，且不抛错（一个坏行不得让整个侧栏变空）", async () => {
  const now = 1_800_000_000_000;
  const service = createWorkspaceRegistryService({
    readHiddenKeys: async () => undefined,
    now: () => now,
    listEntries: async () => [
      {
        workspaceKey: "",
        workspacePath: "",
        firstSeenAt: 0,
        lastActivityAt: 0,
        sessionCount: 0,
        activeSessionCount: 0,
        sources: [],
      } as never,
      {
        workspaceKey: "/proj/ok",
        workspacePath: "/proj/ok",
        firstSeenAt: now,
        lastActivityAt: now,
        sessionCount: 1,
        activeSessionCount: 1,
        sources: ["task-index"],
      },
    ],
  });
  const result = await service.listWorkspaceRegistry();
  assert.deepEqual(
    result.entries.map((entry) => entry.workspaceKey),
    ["/proj/ok"],
  );
});

test("列出 50 个工作区不产生子进程；另一窗口持写锁时可重读未变化的列表", async (t) => {
  await withTempDb(async (db, path) => {
    runTasksDatabaseMigrations(db, {});
    for (let i = 0; i < 50; i++) {
      insertTask(db, { key: `/proj/ws-${i}`, taskId: `t${i}`, updatedAt: 1000 - i });
    }
    const repo = new TaskIndexRepo(path, 0);
    try {
      const tasks = () => db.prepare("SELECT * FROM tasks ORDER BY task_id").all();
      const original = tasks();
      const before = await countChildProcesses();
      const entries = await repo.listWorkspaceRegistryEntries();
      if (before !== null) assert.equal(await countChildProcesses(), before);
      else t.diagnostic("非 Linux：未计数子进程");
      assert.equal(entries.length, 50);
      assert.ok(
        entries.every((entry) => entry.sessionCount === 1 && entry.activeSessionCount === 1),
      );
      assert.deepEqual(tasks(), original);
      assert.deepEqual(createWorkspaceRegistryRepo({ database: db }).list(), entries);
      db.exec("BEGIN IMMEDIATE");
      db.exec("UPDATE tasks SET archived = 1");
      assert.deepEqual(await repo.listWorkspaceRegistryEntries(), entries);
      db.exec("COMMIT");
      assert.ok(
        (await repo.listWorkspaceRegistryEntries()).every((e) => e.activeSessionCount === 0),
      );
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      repo.close();
    }
  });
});

test("同路径最后一个活动任务删除后仅该身份归零，保留登记、其他来源和历史峰值", async () => {
  await withTempDb(async (db, path) => {
    runTasksDatabaseMigrations(db, {});
    const local = "/work/app";
    const remote = "remote:docker:a:/work/app";
    const registry = createWorkspaceRegistryRepo({ database: db });
    registry.upsertMany([
      {
        workspaceKey: "/external",
        workspacePath: "/external",
        firstSeenAt: 10,
        lastActivityAt: 11,
        sessionCount: 3,
        activeSessionCount: 2,
        sources: ["session-store"],
      },
    ]);
    for (const key of [local, remote]) insertTask(db, { key, taskId: "same", updatedAt: 12 });
    db.prepare(
      "UPDATE tasks SET workspace_path = ?, workspace_identity = ? WHERE workspace_key = ?",
    ).run(local, remote, remote);
    const repo = new TaskIndexRepo(path);
    const service = createWorkspaceRegistryService({
      listEntries: () => repo.listWorkspaceRegistryEntries(),
      readHiddenKeys: async () => undefined,
    });
    try {
      await service.listWorkspaceRegistry();
      db.prepare("UPDATE tasks SET deleted = 1 WHERE workspace_key = ?").run(remote);
      const { entries } = await service.listWorkspaceRegistry();
      assert.deepEqual(
        Object.fromEntries(entries.map((e) => [e.workspaceKey, e.activeSessionCount])),
        {
          [local]: 1,
          [remote]: 0,
          "/external": 2,
        },
      );
      const stored = registry.list().find((e) => e.workspaceKey === remote);
      assert.equal(stored?.sessionCount, 1);
      assert.equal(stored?.activeSessionCount, 0);
      db.exec("UPDATE tasks SET deleted = 1");
      assert.equal(
        (await service.listWorkspaceRegistry()).entries.find((e) => e.workspaceKey === local)
          ?.activeSessionCount,
        0,
      );
    } finally {
      repo.close();
    }
  });
});

test("缺少注册表服务时客户端可回落到显式列出", () => {
  const services = new ServiceCollection();
  assert.equal(services.getOptional(IWorkspaceRegistryService), undefined);
});

test("注册表仓储与任务索引共用同一份枚举语义（归档-only 的 workspace 也在册）", async () => {
  await withTempDb(async (db, path) => {
    runTasksDatabaseMigrations(db, {});
    const now = Date.now();
    insertTask(db, {
      key: "/proj/only-archived",
      taskId: "t-archived",
      updatedAt: now,
      archived: 1,
    });
    const repo = new TaskIndexRepo(path);
    try {
      const entries = await repo.listWorkspaceRegistryEntries();
      assert.deepEqual(
        entries.map((entry) => entry.workspaceKey),
        ["/proj/only-archived"],
      );
    } finally {
      repo.close();
    }
    // 对照：仓储层与「直接读库」口径一致（持久层必须留下该行，
    // 否则「会话看起来丢了」会以另一种形式回归）。
    const verify = new DatabaseSync(path);
    try {
      const direct = createWorkspaceRegistryRepo({ database: verify });
      assert.ok(
        direct.list().some((entry) => entry.workspaceKey === "/proj/only-archived"),
        "持久层必须留下归档-only 的 workspace",
      );
    } finally {
      verify.close();
    }
  });
});
