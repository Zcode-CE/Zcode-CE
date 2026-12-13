import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ZCODE_AGENT_PROVIDER, type ZCodeTaskMeta } from "@zcode/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type {
  ZCodeGroupedTaskRef,
  ZCodeGroupedTaskView,
} from "../src/session/zcodeTaskListTypes.js";

const local = { workspacePath: "/work/app" };
const remote = { ...local, workspaceIdentity: "remote:docker:a:/work/app" };
const both = { workspaceScopes: [local, remote] };
const task = (taskId: string, scope = local) => ({ ...scope, taskId });
const root = (ref: ZCodeGroupedTaskRef) => ({ type: "task" as const, task: ref });
const group = (groupId: string) => ({ type: "group" as const, groupId });
const label = (ref: ZCodeGroupedTaskRef) =>
  `${ref.workspaceIdentity ? "remote" : "local"}:${ref.taskId}`;
const layout = (view: ZCodeGroupedTaskView) =>
  view.nodes.map((node) =>
    node.type === "task" ? label(node.task) : [node.group.title, ...node.tasks.map(label)],
  );

async function fixture(t: TestContext, path = ":memory:") {
  const repo = new TaskIndexRepo(path);
  t.after(() => repo.close());
  const a = task("same");
  const b = task("same", remote);
  const hidden = task("hidden");
  const last = task("last");
  const x = task("x");
  const y = task("y");
  const remoteX = task("x", remote);
  for (const ref of [a, b, hidden, last, x, remoteX, y]) {
    await repo.syncTaskMeta({
      meta: {
        ...ref,
        title: ref.taskId,
        traceId: ref.taskId,
        mode: "default",
        createdAt: 1,
        updatedAt: 1,
        provider: ZCODE_AGENT_PROVIDER,
      } as ZCodeTaskMeta,
    });
  }
  const { id } = await repo.createTaskGroup({ title: "mixed" });
  const { id: other } = await repo.createTaskGroup({ title: "other" });
  await repo.applyGroupedTaskViewOrder({
    ...both,
    topLevelNodes: [root(a), group(other), root(b), root(hidden), group(id), root(last)],
    groups: [{ groupId: id, taskRefs: [x, remoteX, y] }],
  });
  return { repo, id, other, a, b, hidden, last, x, remoteX, y };
}

test("关闭工作区并只加载部分行时，交换可见排序槽，不挤掉同名远端、未加载任务和空组；重启仍一致", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grouped-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { repo, id, a, last, x, y } = await fixture(t, join(dir, "index.sqlite"));
  await repo.applyGroupedTaskViewOrder({
    workspaceScopes: [local],
    previous: { topLevelNodes: [root(a), root(last)], groups: [{ groupId: id, taskRefs: [x, y] }] },
    topLevelNodes: [root(last), root(a)],
    groups: [{ groupId: id, taskRefs: [y, x] }],
  });
  repo.close();
  assert.deepEqual(layout(await repo.queryGroupedTaskView(both)), [
    "local:last",
    ["other"],
    "remote:same",
    "local:hidden",
    ["mixed", "local:y", "remote:x", "local:x"],
    "local:same",
  ]);
});

test("部分视图向组首插入时，已有可见行不能跨过中间的隐藏成员", async (t) => {
  const { repo, id, a, x, y } = await fixture(t);
  await repo.applyGroupedTaskViewOrder({
    workspaceScopes: [local],
    previous: { topLevelNodes: [root(a)], groups: [{ groupId: id, taskRefs: [x, y] }] },
    topLevelNodes: [],
    groups: [{ groupId: id, taskRefs: [a, x, y] }],
  });
  assert.deepEqual(layout(await repo.queryGroupedTaskView(both)).filter(Array.isArray), [
    ["other"],
    ["mixed", "local:same", "local:x", "remote:x", "local:y"],
  ]);
});

test("旧客户端只提交可见分组，归档、置顶恢复后保留原顶层位置；只删除明确入组任务的顶层序", async (t) => {
  const { repo, id, a, b, hidden } = await fixture(t);
  await repo.updateTaskState({ ...hidden, patch: { archived: true } });
  await repo.updateTaskState({ ...b, patch: { pinned: true } });
  await repo.applyGroupedTaskViewOrder({
    ...both,
    topLevelNodes: [],
    groups: [{ groupId: id, taskRefs: [a] }],
  });
  const { topLevelOrders } = await repo.queryGroupedTaskViewStructure(both);
  assert.deepEqual(
    topLevelOrders
      .filter((n) => n.type === "task" && n.taskId === "same")
      .map((n) => n.type === "task" && n.workspaceKey),
    [remote.workspaceIdentity],
  );
  await repo.updateTaskState({ ...hidden, patch: { archived: false } });
  await repo.updateTaskState({ ...b, patch: { pinned: false } });
  assert.deepEqual(layout(await repo.queryGroupedTaskView(both)), [
    ["other"],
    "remote:same",
    "local:hidden",
    ["mixed", "local:x", "remote:x", "local:y", "local:same"],
    "local:last",
  ]);
});

test("另一个窗口已移动成员或交换排序时，旧拖拽拒绝且不回写任何节点", async (t) => {
  const { repo, id, other, a, last, x, y } = await fixture(t);
  const previous = {
    topLevelNodes: [root(a), root(last)],
    groups: [{ groupId: id, taskRefs: [x, y] }],
  };
  await repo.applyGroupedTaskViewOrder({
    ...both,
    topLevelNodes: [],
    groups: [{ groupId: other, taskRefs: [x] }],
  });
  const current = await repo.queryGroupedTaskViewStructure(both);
  await assert.rejects(
    repo.applyGroupedTaskViewOrder({
      ...both,
      previous,
      topLevelNodes: [root(last), root(a)],
      groups: previous.groups,
    }),
  );
  assert.deepEqual(await repo.queryGroupedTaskViewStructure(both), current);
  const swap = {
    ...both,
    previous: { topLevelNodes: previous.topLevelNodes, groups: [] },
    topLevelNodes: [root(last), root(a)],
    groups: [],
  };
  await repo.applyGroupedTaskViewOrder(swap);
  await assert.rejects(
    repo.applyGroupedTaskViewOrder({ ...swap, topLevelNodes: previous.topLevelNodes }),
  );
  assert.equal(layout(await repo.queryGroupedTaskView(both))[0], "local:last");
});

test("拒绝越界、重复和归属矛盾的请求，保留权威结构", async (t) => {
  const { repo, id, a, b } = await fixture(t);
  const current = await repo.queryGroupedTaskViewStructure(both);
  for (const invalid of [
    { topLevelNodes: [root(b)], groups: [] },
    { topLevelNodes: [root(a)], groups: [{ groupId: id, taskRefs: [a] }] },
    { topLevelNodes: [group(id), group(id)], groups: [] },
    {
      topLevelNodes: [],
      groups: [
        { groupId: id, taskRefs: [a] },
        { groupId: id, taskRefs: [] },
      ],
    },
  ]) {
    await assert.rejects(repo.applyGroupedTaskViewOrder({ workspaceScopes: [local], ...invalid }));
    assert.deepEqual(await repo.queryGroupedTaskViewStructure(both), current);
  }
});

test("用户移出闲时组后，重启回填不能覆盖显式顶层排序", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grouped-task-system-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = new TaskIndexRepo(join(dir, "index.sqlite"));
  t.after(() => repo.close());
  const ref = task("scheduled");
  await repo.syncTaskMeta({
    meta: {
      ...ref,
      title: "job",
      traceId: "trace",
      mode: "default",
      createdAt: 1,
      updatedAt: 1,
      provider: ZCODE_AGENT_PROVIDER,
      offPeakTaskId: "job",
    } as ZCodeTaskMeta,
  });
  const scope = { workspaceScopes: [local] };
  assert.equal((await repo.queryGroupedTaskViewStructure(scope)).members[0]?.taskId, ref.taskId);
  await repo.applyGroupedTaskViewOrder({ ...scope, topLevelNodes: [root(ref)], groups: [] });
  repo.close();
  assert.ok(layout(await repo.queryGroupedTaskView(scope)).includes("local:scheduled"));
});

test("分组与时间线对同一闲时任务使用相同的列回填身份", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grouped-task-marker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.sqlite");
  const { repo, a } = await fixture(t, path);
  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE tasks SET off_peak_task_id = ? WHERE workspace_key = ? AND task_id = ?").run(
      "from-column",
      a.workspacePath,
      a.taskId,
    );
  } finally {
    db.close();
  }
  const scope = { workspaceScopes: [local] };
  const timeline = await repo.queryTaskList({ ...scope, kind: "timeline", sortBy: "created" });
  assert.equal(
    timeline.items.find((item) => item.taskId === a.taskId)?.offPeakTaskId,
    "from-column",
  );
  const { nodes } = await repo.queryGroupedTaskView(scope);
  const node = nodes.find((n) => n.type === "task" && n.task.taskId === a.taskId);
  assert.equal(node?.type === "task" && node.task.offPeakTaskId, "from-column");
});

test("旧身份列与主键不一致时，拖动远端任务不覆盖同路径的本机成员", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "grouped-task-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.sqlite");
  const { repo, id, other, remoteX } = await fixture(t, path);
  const db = new DatabaseSync(path);
  try {
    db.prepare(
      "UPDATE tasks SET workspace_identity = ? WHERE workspace_key = ? AND task_id = ?",
    ).run(local.workspacePath, remote.workspaceIdentity, remoteX.taskId);
  } finally {
    db.close();
  }
  await repo.applyGroupedTaskViewOrder({
    ...both,
    topLevelNodes: [],
    groups: [{ groupId: other, taskRefs: [remoteX] }],
  });
  const { members } = await repo.queryGroupedTaskViewStructure(both);
  const assignments = members.filter((m) => m.taskId === remoteX.taskId);
  assert.deepEqual(Object.fromEntries(assignments.map((m) => [m.workspaceKey, m.groupId])), {
    [local.workspacePath]: id,
    [remote.workspaceIdentity]: other,
  });
});

test("不可见成员与任务状态不跟随跨组写入改变，失败不留下半提交", async (t) => {
  const { repo, id, other, x, remoteX, y } = await fixture(t);
  const previous = { topLevelNodes: [], groups: [{ groupId: id, taskRefs: [x, y] }] };
  const change = {
    workspaceScopes: [local],
    previous,
    topLevelNodes: [],
    groups: [
      { groupId: id, taskRefs: [y] },
      { groupId: other, taskRefs: [x] },
    ],
  };
  await repo.updateTaskState({ ...remoteX, patch: { archived: true } });
  await repo.applyGroupedTaskViewOrder(change);
  await repo.updateTaskState({ ...remoteX, patch: { archived: false } });
  const after = await repo.queryGroupedTaskViewStructure(both);
  assert.deepEqual(layout(await repo.queryGroupedTaskView(both)).filter(Array.isArray), [
    ["other", "local:x"],
    ["mixed", "remote:x", "local:y"],
  ]);
  await assert.rejects(repo.applyGroupedTaskViewOrder(change));
  assert.deepEqual(await repo.queryGroupedTaskViewStructure(both), after);
});

test("取消分组原子释放全体成员，隐藏成员恢复后仍在原组位置", async (t) => {
  const { repo, id, remoteX } = await fixture(t);
  await repo.updateTaskState({ ...remoteX, patch: { archived: true } });
  await repo.deleteTaskGroup({ groupId: id });
  await repo.updateTaskState({ ...remoteX, patch: { archived: false } });
  assert.deepEqual(layout(await repo.queryGroupedTaskView(both)), [
    "local:same",
    ["other"],
    "remote:same",
    "local:hidden",
    "local:x",
    "remote:x",
    "local:y",
    "local:last",
  ]);
});
