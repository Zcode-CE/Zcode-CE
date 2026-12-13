import assert from "node:assert/strict";
import test from "node:test";
import {
  getArchivedTaskPage,
  groupArchivedTasksByWorkspace,
} from "../src/workspace-archived-tasks/groupArchivedTasks.js";
import { deleteArchivedTask } from "../src/workspace-archived-tasks/deleteArchivedTask.js";

/**
 * W4 批次 1 的纯逻辑：归档任务按工作区分组（跨工作区视图）。
 * 组顺序按首次出现、组内保持原顺序、标签由调用方（展示名/路径末段）给出。
 */

const tasks = [
  { id: "t1", workspacePath: "/work/a" },
  { id: "t2", workspacePath: "/work/b" },
  { id: "t3", workspacePath: "/work/a" },
  { id: "t4", workspacePath: "/work/c" },
];

test("按工作区分组：组顺序取首次出现，组内保持原顺序", () => {
  const groups = groupArchivedTasksByWorkspace(
    tasks,
    (task) => task.workspacePath,
    (_task, key) => key,
  );
  assert.deepEqual(
    groups.map((group) => group.key),
    ["/work/a", "/work/b", "/work/c"],
  );
  assert.deepEqual(
    groups[0]?.items.map((task) => task.id),
    ["t1", "t3"],
  );
});

test("标签由调用方给出，单工作区也只有一个组", () => {
  const groups = groupArchivedTasksByWorkspace(
    [{ id: "solo", workspacePath: "/work/a" }],
    (task) => task.workspacePath,
    () => "Backend",
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.label, "Backend");
});

test("归档单组也默认收起，同路径工作区独立展开与分页，计数保留完整成员", () => {
  const rows = Array.from({ length: 22 }, (_, index) => ({
    workspacePath: "/repo",
    workspaceIdentity: index === 0 ? "remote" : undefined,
    taskId: String(Math.max(0, index - 1)),
  }));
  const [remote, local] = groupArchivedTasksByWorkspace(
    rows,
    (task) => task.workspaceIdentity ?? task.workspacePath,
    () => "Repo",
  );
  const expanded = new Set<string>();
  assert.deepEqual(getArchivedTaskPage(local!, expanded, 20).items, []);
  expanded.add("/repo");
  assert.deepEqual(getArchivedTaskPage(local!, expanded, 20).items, rows.slice(1, 21));
  assert.equal(getArchivedTaskPage(local!, expanded, 20).hasMore, true);
  assert.deepEqual(getArchivedTaskPage(remote!, expanded, 20).items, []);
  assert.deepEqual(getArchivedTaskPage(local!, expanded, 40).items, rows.slice(1));
  assert.equal(local!.items.length, 21);
});

test("确认删除时已恢复的任务不能删除或清草稿；成功后只清精确目标", async () => {
  const target = { workspacePath: "/repo", workspaceIdentity: "remote", taskId: "shared" };
  const removed: (typeof target)[] = [];
  let archived = false;
  const service = {
    deleteArchivedTask: async (task: { workspaceIdentity?: string }) =>
      task.workspaceIdentity === "remote" && archived,
  };
  const remove = () => deleteArchivedTask(service, target, (task) => removed.push(task));
  await remove();
  assert.deepEqual(removed, []);
  archived = true;
  await remove();
  assert.deepEqual(removed, [target]);
});
