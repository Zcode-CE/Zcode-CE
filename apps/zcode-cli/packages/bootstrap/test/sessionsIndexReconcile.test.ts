import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createProjectId,
  createSessionEvent,
  createSessionId,
  sessionTurnOutcome,
  SessionEventType,
} from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { SessionsIndexProjection } from "../src/zcode-protocol-v4/sessions-index-projection.js";
import { sessionsIndexTopic } from "@zcode/shared/zcode-protocol-v4";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import type { V4GatewayHost } from "../src/zcode-protocol-v4/v4-gateway.js";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";
import { reconcileStoredSessions } from "../src/zcode-protocol/sessions-index-reconcile.js";

/**
 * 上游 3.16.2 W1：sessionsIndex/reconcile 的 CLI 侧接线。
 *
 * 钉三件事：
 * 1. 能力缺席必须报固定 unavailable —— 退化成"空结果"会让桌面把全部会话当成不存在。
 * 2. 有能力时透传：入参先过 schema，宿主返回值再过 schema（宿主 bug 不能进 wire）。
 * 3. 持久事实查询只读元数据和删除状态：workspace 归属（远端 identity 强于目录）、标题来源归一、
 *    缺失即 exists:false；不创建也不恢复 runtime，不读取会话正文。
 */

const UNAVAILABLE = "sessionsIndex/reconcile is unavailable";

function createGateway(capability?: V4GatewayHost["reconcileSessions"]) {
  const calls: unknown[] = [];
  const host = {
    sessionExists: () => false,
    emitWireFrame: () => undefined,
    executeCommand: async () => undefined,
    ...(capability
      ? {
          reconcileSessions: async (params: Parameters<NonNullable<typeof capability>>[0]) => {
            calls.push(params);
            return capability(params);
          },
        }
      : {}),
  } as unknown as V4GatewayHost;
  const gateway = new ConversationV4Gateway(host);
  return { calls, gateway };
}

const PARAMS = { workspaceId: "/work/app", sessionIds: ["s1"] };

test("冷恢复和控制轮不覆盖失败，同阶段实际完成仍发布新结果", () => {
  const id = createSessionId();
  const projection = new SessionsIndexProjection(PARAMS.workspaceId, "epoch");
  const snapshot = new ProductProjection(id, "epoch").getSnapshot();
  const metadata = { createdAt: 1, lastActivityAt: 2 };
  projection.seed({
    ...metadata,
    workspaceId: PARAMS.workspaceId,
    sessionId: id,
    title: "seed",
    phase: "error",
    sessionEnded: false,
    lastOutcome: "error",
    hasBackgroundWork: false,
  });
  const result = () => projection.getSnapshot().sessions[0]?.lastOutcome;
  projection.upsertFromConversation(snapshot, metadata);
  assert.equal(result(), "error");
  const idle = {
    ...snapshot,
    control: { ...snapshot.control, phase: "completedSuccess" as const, sessionEnded: true },
  };
  const publish = (executionKind?: "controlOnly") => {
    const event = createSessionEvent(SessionEventType.TurnComplete, id, {
      executionKind,
      resultType: "success",
    });
    return projection.upsertFromConversation(idle, {
      ...metadata,
      lastOutcome: sessionTurnOutcome(event),
    });
  };
  publish("controlOnly");
  assert.equal(result(), "error");
  const [delta] = publish();
  assert.ok(delta?.op === "session.upserted");
  assert.equal(delta.session.lastOutcome, "completed");
  assert.deepEqual(publish(), []);
  projection.upsertFromConversation(idle, { ...metadata, lastActivityAt: 3 });
  assert.equal(result(), "completed");
});

test("gateway：宿主无 reconcileSessions 能力 → 固定 unavailable 文案", async () => {
  const { gateway } = createGateway();
  try {
    await assert.rejects(() => gateway.reconcileSessions(PARAMS), { message: UNAVAILABLE });
  } finally {
    gateway.dispose();
  }
});

test("gateway：有能力时透传解析后的参数与结果（逐字段）", async () => {
  const fact = {
    sessionId: "s1",
    exists: true as const,
    deleted: false,
    title: "示例任务",
    titleSource: "custom" as const,
    createdAt: 10,
    updatedAt: 20,
  };
  const { calls, gateway } = createGateway(async () => ({ sessions: [fact] }));
  try {
    const result = await gateway.reconcileSessions(PARAMS);
    assert.deepEqual(calls, [PARAMS]);
    assert.deepEqual(result, { sessions: [fact] });
  } finally {
    gateway.dispose();
  }
});

test("gateway：非法入参在调用宿主前被 schema 拒绝", async () => {
  const { calls, gateway } = createGateway(async () => ({ sessions: [] }));
  try {
    await assert.rejects(() => gateway.reconcileSessions({ workspaceId: "/work/app" }));
    await assert.rejects(() => gateway.reconcileSessions({ ...PARAMS, extra: 1 }));
    assert.deepEqual(calls, []);
  } finally {
    gateway.dispose();
  }
});

test("gateway：宿主返回越界形状（exists:true 缺 title）必须拒绝，不得下发", async () => {
  const { gateway } = createGateway(
    async () => ({ sessions: [{ sessionId: "s1", exists: true, deleted: false }] }) as never,
  );
  try {
    await assert.rejects(() => gateway.reconcileSessions(PARAMS));
  } finally {
    gateway.dispose();
  }
});

type StoredSession = {
  id: string;
  directory: string;
  workspaceID?: string;
  title: string;
  titleSource?: string;
  time: { created: number; updated: number };
};

function createStore(sessions: StoredSession[]) {
  const requested: string[] = [];
  return {
    requested,
    store: {
      getSession: async (sessionId: string) => {
        requested.push(sessionId);
        const found = sessions.find((session) => session.id === sessionId);
        // 只提供被测代码读取的字段；其余字段由 store 保证存在，本测试不模拟它们。
        return (found ?? null) as never;
      },
    },
  };
}

test("bridge 查询：本地 workspace 缺 identity 的会话正常命中，缺记录返回 exists:false", async () => {
  const { store } = createStore([
    {
      id: "s1",
      directory: "/work/app",
      title: "任务一",
      titleSource: "custom",
      time: { created: 1, updated: 2 },
    },
  ]);
  const result = await reconcileStoredSessions({
    store,
    workspaceId: "/work/app",
    sessionIds: ["s1", "gone"],
  });
  assert.deepEqual(result.sessions, [
    {
      sessionId: "s1",
      exists: true,
      deleted: false,
      title: "任务一",
      titleSource: "custom",
      createdAt: 1,
      updatedAt: 2,
    },
    { sessionId: "gone", exists: false, deleted: false },
  ]);
});

test("bridge 查询：目录不一致 / 其他 identity 的会话不算命中", async () => {
  const { store } = createStore([
    { id: "other-dir", directory: "/work/elsewhere", title: "t", time: { created: 1, updated: 1 } },
    {
      id: "other-identity",
      directory: "/work/app",
      workspaceID: "remote:docker:box:/work/app",
      title: "t",
      time: { created: 1, updated: 1 },
    },
  ]);
  const result = await reconcileStoredSessions({
    store,
    workspaceId: "/work/app",
    sessionIds: ["other-dir", "other-identity"],
  });
  assert.deepEqual(
    result.sessions.map((fact) => fact.exists),
    [false, false],
  );
});

test("bridge 查询：远端 identity 必须精确匹配 identity 而非目录", async () => {
  const remoteIdentity = "remote:docker:box:/work/app";
  const { store } = createStore([
    { id: "local", directory: "/work/app", title: "本地", time: { created: 1, updated: 1 } },
    {
      id: "remote",
      directory: "/work/app",
      workspaceID: remoteIdentity,
      title: "远端",
      time: { created: 5, updated: 6 },
    },
  ]);
  const result = await reconcileStoredSessions({
    store,
    workspaceId: remoteIdentity,
    sessionIds: ["local", "remote"],
  });
  assert.deepEqual(result.sessions, [
    { sessionId: "local", exists: false, deleted: false },
    {
      sessionId: "remote",
      exists: true,
      deleted: false,
      title: "远端",
      titleSource: "generated",
      createdAt: 5,
      updatedAt: 6,
    },
  ]);
});

test("bridge 查询：重复 ID 只查一次（分批上限之内去重）", async () => {
  const { requested, store } = createStore([
    {
      id: "s1",
      directory: "/work/app",
      title: "t",
      titleSource: "default",
      time: { created: 1, updated: 1 },
    },
  ]);
  const result = await reconcileStoredSessions({
    store,
    workspaceId: "/work/app",
    sessionIds: ["s1", "s1"],
  });
  assert.deepEqual(requested, ["s1"]);
  assert.equal(result.sessions.length, 1);
});

test("重启后按持久结果校准，归档不删除，旧记录和未知结果不补成功", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zcode-index-outcome-"));
  const dbPath = join(root, "db.sqlite");
  const options = { dbPath, backupRootDir: join(root, "backup") };
  const writer = createSqliteSessionStore(options);
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases = ["completed", "interrupted", "error", "old", "invalid", "archived"] as const;
  const ids = cases.map((name) => createSessionId(name));
  try {
    for (const [index, name] of cases.entries()) {
      const id = ids[index]!;
      await writer.createSession({
        id,
        projectID: createProjectId("test-project"),
        slug: name,
        title: name,
        directory: PARAMS.workspaceId,
        version: "test",
        time: { created: 1 },
      });
      if (name === "old" || name === "invalid") continue;
      await writer.updateSession({
        id,
        lastOutcome: name === "archived" ? "error" : name,
        timeUpdated: 20,
      });
      if (name === "archived") {
        await writer.updateSession({ id, timeArchived: 30, timeUpdated: 30 });
      }
      if (name === "error") {
        await writer.updateSession({ id, lastOutcome: "completed", timeUpdated: 10 });
        await writer.updateSession({ id, title: "保留失败", timeUpdated: 25 });
      }
      if (name === "completed") {
        // 并发的列级写入不能互相覆盖；自动标题的来源检查也必须基于提交时的值。
        await Promise.all([
          writer.updateSession({ id, title: "用户自定义", titleSource: "custom", timeUpdated: 30 }),
          writer.updateSession({
            id,
            title: "迟到的自动标题",
            titleSource: "generated",
            expectedTitleSources: ["first_input"],
            timeUpdated: 32,
          }),
          writer.updateSession({ id, lastOutcome: "completed", timeUpdated: 31 }),
        ]);
      }
    }
  } finally {
    writer.close();
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("update session set last_outcome = 'unrecognized' where id = ?").run(ids[4]!);
  } finally {
    db.close();
  }
  const store = createSqliteSessionStore(options);
  const gateway = createConversationV4Gateway({
    deps: { sessionStore: store },
    sessions: new Map(),
  } as unknown as Parameters<typeof createConversationV4Gateway>[0]);
  try {
    const { sessions } = await gateway.reconcileSessions({ ...PARAMS, sessionIds: ids });
    assert.deepEqual(
      sessions.map((s) => s.exists && !s.deleted && s.lastOutcome),
      ["completed", "interrupted", "error", undefined, undefined, "error"],
    );
    assert.ok(
      sessions[0]?.exists &&
        sessions[0].title === "用户自定义" &&
        sessions[0].titleSource === "custom" &&
        sessions[0].updatedAt === 31,
    );
    assert.ok(
      sessions[2]?.exists && sessions[2].updatedAt === 25 && sessions[2].title === "保留失败",
    );
    assert.equal("lastOutcome" in sessions[3]!, false);
    assert.equal("lastOutcome" in sessions[4]!, false);
    for (const clientMode of ["desktop-continuous", "web-remote-replayable"]) {
      const { initialFrame } = await gateway.subscribeSessionsIndex({
        connectionId: clientMode,
        clientMode,
        topic: sessionsIndexTopic(PARAMS.workspaceId),
      });
      assert.ok(initialFrame?.payload.kind === "snapshot");
      const byId = new Map(
        initialFrame.payload.snapshot.sessions.map((summary) => [summary.sessionId, summary]),
      );
      assert.equal(byId.get(ids[0]!)?.lastOutcome, "completed");
      assert.equal(byId.get(ids[1]!)?.phase, "completedInterrupted");
      assert.equal(byId.get(ids[2]!)?.phase, "error");
      assert.equal(byId.get(ids[2]!)?.sessionEnded, false);
      assert.ok(byId.has(ids[3]!) && !("lastOutcome" in byId.get(ids[3]!)!));
      assert.ok(byId.has(ids[4]!) && !("lastOutcome" in byId.get(ids[4]!)!));
      assert.equal(byId.has(ids[5]!), false);
    }
    assert.equal(
      (await store.listSessions({ includeArchived: true })).some((s) => s.id === ids[5]),
      true,
    );
  } finally {
    gateway.dispose();
    store.close();
  }
});
