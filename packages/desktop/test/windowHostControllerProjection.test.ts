import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { createWindowHostControllerProjection } from "../src/host/windowHostControllerProjection.js";
import { createWindowHostControllerRuntime } from "../src/host/windowHostControllerService.js";
import type { IZCodeTaskService } from "@zcode/services";

test("桌面未读先筛选再分页，时间并列时与索引相同，两个身份互不覆盖", async (t) => {
  const local = { workspacePath: "/repo" };
  const remote = { ...local, workspaceIdentity: "another" };
  const row = (taskId: string, createdAt: number, unreadAt?: number) => ({
    ...local,
    taskId,
    title: taskId,
    createdAt,
    updatedAt: 10,
    unreadAt,
  });
  const runtime = createWindowHostControllerRuntime({
    createId: () => crypto.randomUUID(),
    resolveSource: (scope) => ({
      scope: scope.workspaceIdentity
        ? { kind: "remote", ...remote, remoteSessionId: "connected" }
        : { kind: "local", ...local },
      sourceAvailability: "online",
      taskService: {
        listTasks: async () => (scope.workspaceIdentity ? [] : [row("z", 2, 4), row("read", 5)]),
        listPinnedTasks: async () => [row("a", 3, 8)],
        listArchivedTasks: async () => [row("archived", 7, 9)],
      } as unknown as IZCodeTaskService,
    }),
  });
  t.after(() => runtime.service.dispose());
  const page = await runtime.service.listTaskList({
    workspaceScopes: [remote, local],
    kind: "active",
    onlyUnread: true,
    sortBy: "updated",
    limit: 2,
  });
  assert.equal(page.total, 3);
  assert.equal(page.hasMore, true);
  assert.deepEqual(
    page.items.map((row) => [row.taskId, row.workspaceIdentity, row.pinned]),
    [
      ["a", undefined, true],
      ["a", "another", true],
    ],
  );
});

test("同路径同名任务只命中指定连接；旧摘要不冲掉失败，真实完成覆盖失败", () => {
  const projection = createWindowHostControllerProjection({ createId: () => crypto.randomUUID() });
  const address = { workspacePath: "/repo", workspaceIdentity: "remote", taskId: "same" };
  const membership = { pinned: false, archived: false, active: true };
  for (const remoteSessionId of ["a", "b"]) {
    const scope = { kind: "remote" as const, ...address, remoteSessionId };
    projection.registerSource({
      scope,
      mutate: async () => {
        throw new Error("read only");
      },
    });
    const meta = { ...address, title: remoteSessionId, status: "error" } as ZCodeTaskMeta;
    projection.replaceSourceSnapshot({
      scope,
      taskIndex: [{ meta, membership }],
      sessionsIndex: [
        {
          taskId: address.taskId,
          waiting: false,
          activity: { phase: "completedSuccess", lastActivityAt: 12, hasBackgroundWork: false },
          ...(remoteSessionId === "b" ? { lastOutcome: "completed" as const } : {}),
        },
      ],
    });
  }
  const a = projection.getTask({ ...address, remoteSessionId: "a" });
  const b = projection.getTask({ ...address, remoteSessionId: "b" });
  assert.deepEqual([a?.meta.title, a?.meta.status, a?.liveStatus], ["a", "error", "error"]);
  assert.deepEqual([b?.meta.title, b?.meta.status, b?.liveStatus], ["b", "completed", "completed"]);
  assert.equal(projection.getTask(address), undefined);
  assert.equal(
    projection.getTask({ ...address, remoteSessionId: "a", workspacePath: "/other" }),
    undefined,
  );
  assert.equal(
    projection.getTask({ ...address, remoteSessionId: "a", workspaceIdentity: "other" }),
    undefined,
  );
});
