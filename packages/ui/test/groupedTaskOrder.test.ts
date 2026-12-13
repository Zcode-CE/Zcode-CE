import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeGroupedTaskViewStructure, ZCodeTaskGroup } from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { buildGroupedTaskViewFromSessions } from "../src/lib/buildGroupedTaskViewFromSessions.js";
import { taskKey } from "../src/workspace-grouped-tasks/ids.js";
import { buildGroupedOrderChange, sameGroupedOrder } from "../src/workspace-grouped-tasks/order.js";
import { GroupedTaskSnapshotReader } from "../src/workspace-grouped-tasks/snapshot.js";
import { moveTaskByMenu, moveTaskOverTask } from "../src/workspace-grouped-tasks/view.js";

const local = { workspacePath: "/work/app" };
const remote = { ...local, workspaceIdentity: "remote:docker:a:/work/app" };
const task = {
  ...local,
  taskId: "same",
  title: "local",
  createdAt: 1,
  updatedAt: 2,
} as ZCodeTaskMeta;
const other = { ...task, ...remote, title: "remote" };
const group = (id: string): ZCodeTaskGroup => ({
  id,
  title: id,
  color: "gray",
  createdAt: 1,
  updatedAt: 2,
});
const structure: ZCodeGroupedTaskViewStructure = {
  groups: [group("A"), group("B"), group("untouched")],
  members: [
    {
      ...local,
      workspaceKey: local.workspacePath,
      taskId: "same",
      groupId: "A",
      addedAt: 5,
      sortOrder: 20,
    },
    {
      ...remote,
      workspaceKey: remote.workspaceIdentity,
      taskId: "same",
      groupId: "B",
      addedAt: 5,
      sortOrder: 10,
    },
  ],
  topLevelOrders: [],
};

test("同路径同 taskId 拖到另一身份的同名行：原组和目标组按身份提交，未动的组和顶层不写", () => {
  const origin = buildGroupedTaskViewFromSessions({
    structure,
    taskIndexItems: [other, task],
    sessions: [],
  });
  const next = moveTaskOverTask(origin, {
    activeTaskKey: taskKey(task),
    overTaskKey: taskKey(other),
    position: "after",
  });
  const delta = buildGroupedOrderChange(origin, next, [local, remote]);
  const a = { ...local, taskId: "same" };
  const b = { ...remote, taskId: "same" };
  assert.deepEqual(delta?.previous, {
    topLevelNodes: [],
    groups: [
      { groupId: "A", taskRefs: [a] },
      { groupId: "B", taskRefs: [b] },
    ],
  });
  assert.deepEqual(delta?.groups, [
    { groupId: "A", taskRefs: [] },
    { groupId: "B", taskRefs: [b, a] },
  ]);
  assert.deepEqual(delta?.topLevelNodes, []);
  assert.equal(sameGroupedOrder(origin, next), false);
  assert.equal(moveTaskByMenu(origin, task, "removed"), origin);
  const updated = buildGroupedTaskViewFromSessions({
    structure,
    taskIndexItems: [task, other],
    sessions: [{ ...other, title: "running" }],
  });
  assert.equal(sameGroupedOrder(origin, updated), true);
  assert.equal(buildGroupedOrderChange(origin, updated, [local, remote]), null);
});

test("只加载一个工作区时不把另一身份的成员或摘要当成顶层任务，移出后保留原组作为锚点", () => {
  const origin = buildGroupedTaskViewFromSessions({
    structure,
    taskIndexItems: [task],
    sessions: [other],
  });
  const next = moveTaskByMenu(origin, task, null);
  assert.deepEqual(
    next.nodes.map((n) => (n.type === "task" ? n.task.title : n.group.id)),
    ["A", "local", "B", "untouched"],
  );
  const delta = buildGroupedOrderChange(origin, next, [local]);
  assert.deepEqual(delta?.groups, [{ groupId: "A", taskRefs: [] }]);
  assert.deepEqual(delta?.topLevelNodes[1], { type: "task", task: { ...local, taskId: "same" } });
});

test("排序只依据持久化时间，活动帧不能让未存序节点换位", () => {
  const old = { ...task, createdAt: 4 };
  const recent = { ...task, taskId: "another", title: "recent", createdAt: 5 };
  const view = buildGroupedTaskViewFromSessions({
    structure: { groups: [], members: [], topLevelOrders: [] },
    taskIndexItems: [old, recent],
    sessions: [{ ...old, createdAt: 10, updatedAt: 20 }],
  });
  assert.deepEqual(
    view.nodes.map((node) => node.type === "task" && node.task.title),
    ["recent", "local"],
  );
});

test("旧请求迟到不覆盖新快照；重连后废弃旧来源，同版失败可重读", async () => {
  const stale = Promise.withResolvers<ZCodeGroupedTaskViewStructure>();
  let first = true;
  const service = {
    listGroupedTaskViewStructure: async () => {
      if (!first) return structure;
      first = false;
      return stale.promise;
    },
    listTasks: async () => [task],
  };
  const reader = new GroupedTaskSnapshotReader(service, [local]);
  const old = reader.load("old");
  const current = await reader.load("new");
  stale.resolve({ groups: [], members: [], topLevelOrders: [] });
  assert.equal(await old, undefined);
  assert.equal((await reader.load("new"))?.structure.groups[0]?.id, "A");
  const pending = reader.load("later");
  reader.invalidate();
  assert.equal(await pending, undefined);
  let failed = true;
  const reconnected = new GroupedTaskSnapshotReader(
    {
      ...service,
      listTasks: async () => {
        if (failed) throw new Error("offline");
        return [other];
      },
    },
    [remote],
  );
  await assert.rejects(reconnected.load("new"), /offline/);
  failed = false;
  assert.deepEqual(
    (await reconnected.load("new"))?.taskIndexItems.map((row) => row.title),
    ["remote"],
  );
  assert.deepEqual(
    current?.taskIndexItems.map((row) => row.title),
    ["local"],
  );
});
