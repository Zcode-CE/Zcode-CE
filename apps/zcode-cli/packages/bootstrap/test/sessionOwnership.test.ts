import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { createSqliteSessionStore } from "@zcode/adapters/storage";
import {
  createInMemorySessionEventStore,
  createProjectId,
  createSessionId,
  type WorkspaceId,
} from "@zcode/contracts";
import { AgentRuntime } from "@zcode/core";
import { ZCODE_WORKSPACE_IDENTITY_ENV, ZCODE_WORKSPACE_PATH_ENV } from "@zcode/shared";
import { managedSessionProject, managedSessionRoot } from "../src/app/session-worktree.js";
import type { ZCodeAppOptions } from "../src/app/types.js";
import { conversationTopic, sessionsIndexTopic } from "@zcode/shared/zcode-protocol-v4";
import { listZCodeSessions, resolveLatestSession } from "../src/sessions.js";
import { resolveSessionProject } from "../src/app/session-ownership.js";
import { buildWorkspaceRef } from "../src/zcode-protocol/workspace.js";
import { createProtocolBrowserControlBroker } from "../src/zcode-protocol/browser-control-broker.js";
import {
  activateSessionForResume,
  closeSession,
  listSessions,
} from "../src/zcode-protocol/server-operations.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import type {
  ZCodeProtocolAgentServerContext,
  ZCodeProtocolSessionRecord,
} from "../src/zcode-protocol/server-types.js";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "session-owner-"));
  const cwd = join(root, "repo");
  await mkdir(cwd);
  const dbPath = join(root, "session.sqlite");
  const store = createSqliteSessionStore({ dbPath, backupRootDir: join(root, "backup") });
  const env: NodeJS.ProcessEnv = { ...process.env, ZCODE_DATA_BASE_DIR: root };
  delete env[ZCODE_WORKSPACE_IDENTITY_ENV];
  delete env[ZCODE_WORKSPACE_PATH_ENV];
  const workspace = buildWorkspaceRef({ workspacePath: cwd });
  const context = {
    deps: {
      sessionStore: store,
      cwd,
      env,
      createSessionEventStore: () => createInMemorySessionEventStore(),
      // 只装配恢复所需的真实 runtime 与 SQLite，避免用例启动插件缓存安装和浏览器进程。
      createZCodeApp: async (options: Omit<ZCodeAppOptions, "providerRegistry">) => {
        const { sessionId, runtimeConfig, eventStore } = options;
        assert.ok(sessionId && runtimeConfig && eventStore);
        const runtime = new AgentRuntime(
          sessionId,
          {
            ...runtimeConfig,
            verifySessionDirectory: async (directory, project) =>
              (await managedSessionProject(directory, managedSessionRoot(env))) === project,
          },
          {
            eventStore,
            sessionStore: store,
            modelFactory: () => assert.fail("激活不应启动模型"),
          },
        );
        return {
          sessionId,
          runtime,
          resume: runtime.resumeFromStore.bind(runtime),
          close: () => runtime.beginShutdown(),
        };
      },
    },
    sessions: new Map(),
    appRuntimePreferences: { dynamicWorkflowEnabled: false },
    requestClient: async () => ({ memoryEnabled: false, nativeSearchEnhancementsEnabled: true }),
    v4Interactions: {
      hasPendingForSession: () => false,
      initializeAskUserQuestionAutoResolutionEnabled: async () => {},
    },
  } as unknown as ZCodeProtocolAgentServerContext;
  const gateway = createConversationV4Gateway(context);
  context.v4Gateway = gateway;
  t.after(async () => {
    for (const { app } of context.sessions.values()) await app?.close?.();
    gateway.dispose();
    store.close();
    await rm(root, { force: true, recursive: true });
  });
  const seed = async (
    label: string,
    directory = cwd,
    ownerProjectPath?: string,
    workspaceID?: string,
  ) => {
    const id = createSessionId(label);
    await store.createSession({
      id,
      title: label,
      projectID: createProjectId("same"),
      slug: label,
      version: "test",
      directory,
      ownerProjectPath,
      workspaceID: workspaceID as WorkspaceId | undefined,
    });
    return id;
  };
  return { root, cwd, dbPath, store, env, workspace, context, gateway, seed };
}

test("项目列表先过滤再分页，已验证的工作树保留执行目录，冒名与移走不能授权", async (t) => {
  const { root, cwd, store, env, context, workspace, gateway, seed } = await fixture(t);
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", cwd, ...args], { env });
  await git("init", "-q");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  const tree = join(root, ".zcode", "worktrees", "1a2b", "repo");
  await git("worktree", "add", "--no-checkout", "--detach", tree);
  const fake = join(root, ".zcode", "worktrees", "1a2c", "repo");
  await mkdir(fake, { recursive: true });
  await writeFile(join(fake, ".git"), `gitdir: ${join(cwd, ".git", "worktrees", "repo")}\n`);
  assert.equal(
    (await resolveSessionProject(buildWorkspaceRef({ workspacePath: tree }), env)).workspacePath,
    cwd,
  );
  const legacy = await seed("legacy", tree);
  const current = await seed("current", tree, cwd);
  await seed("fake", fake);
  const other = await seed("other", cwd, join(root, "another"));
  const remote = await seed("remote", cwd, cwd, `remote:docker:box:${cwd}`);
  for (const [i, id] of [legacy, current, other, remote].entries()) {
    await store.updateSession({ id, timeUpdated: Date.now() + i + 1 });
  }
  const options = { directory: cwd, env, sessionStore: store };
  assert.equal((await resolveLatestSession(options))?.id, current);
  assert.deepEqual(
    (await listZCodeSessions(options)).map((row) => row.id),
    [current, legacy],
  );
  const byId = () =>
    listSessions(context, { workspace, sessionIds: [legacy, current, other, remote] });
  assert.deepEqual(
    (await byId()).sessions.map((row) => row.sessionId),
    [legacy, current],
  );
  const preflight = () =>
    gateway.reconcileSessions({
      workspaceId: cwd,
      sessionIds: [legacy, current, other, remote],
      checkDeletion: true,
    });
  assert.deepEqual(
    (await preflight()).sessions.map((row) => row.exists && row.canDelete),
    [true, true, false, false],
  );
  const { initialFrame } = await gateway.subscribeSessionsIndex({
    topic: sessionsIndexTopic(cwd),
    connectionId: "desktop",
    clientMode: "desktop-continuous",
  });
  assert.ok(initialFrame?.payload.kind === "snapshot");
  assert.deepEqual(
    new Set(initialFrame.payload.snapshot.sessions.map((row) => row.sessionId)),
    new Set([legacy, current]),
  );
  const activated = await activateSessionForResume(context, { sessionId: current, workspace });
  assert.equal(activated.record.executionDirectory, tree);
  assert.equal(activated.record.workspace.workspaceKey, cwd);
  assert.equal(activated.record.app.runtime.isSessionPersisted(), true);
  assert.equal(
    (await activateSessionForResume(context, { sessionId: current })).record,
    activated.record,
  );
  assert.equal((await closeSession(context, { sessionId: current, workspace })).closed, true);
  await rename(tree, join(root, "moved"));
  assert.deepEqual(
    (await listZCodeSessions(options)).map((row) => row.id),
    [current],
  );
  assert.deepEqual(
    (await preflight()).sessions.map((row) => row.exists && row.canDelete),
    [false, false, false, false],
  );
  await assert.rejects(
    activateSessionForResume(context, { sessionId: current, workspace }),
    /workspace|directory/i,
  );
  assert.equal((await store.getSession(current))?.directory, tree);
  assert.equal((await store.getSession(legacy))?.ownerProjectPath, undefined);
});

test("首次持久化保留初始项目与远端身份，侧聊沿用父项目，错项目不能读父消息", async (t) => {
  const { cwd, store } = await fixture(t);
  const sessionId = createSessionId();
  const identity = `remote:docker:box:${cwd}` as WorkspaceId;
  const deps = {
    eventStore: createInMemorySessionEventStore(),
    sessionStore: store,
    modelFactory: () => assert.fail("历史分叉不应启动模型"),
  };
  const runtime = new AgentRuntime(
    sessionId,
    {
      workingDirectory: cwd,
      workspaceIdentity: identity,
    },
    deps,
  );
  await runtime.ensureSessionPersistedForExternalActivity("parent");
  const parent = await store.getSession(sessionId);
  assert.equal(parent?.ownerProjectPath, cwd);
  const { forkedSessionId } = await runtime.createSelectionSideConversation({
    sourceCommandId: "selection",
  });
  const child = await store.getSession(forkedSessionId);
  assert.equal(child?.ownerProjectPath, cwd);
  assert.equal(child?.workspaceID, identity);
  const wrong = new AgentRuntime(sessionId, { workingDirectory: cwd }, deps);
  const read = t.mock.method(store, "messages");
  await assert.rejects(wrong.createSelectionSideConversation({ sourceCommandId: "foreign" }));
  await assert.rejects(wrong.resumeFromStore());
  assert.equal(read.mock.callCount(), 0);
});

test("远端同目录错误身份或键不得读取正文、修复旧绑定或加入常驻会话", async (t) => {
  const { cwd, context, workspace, gateway, store, seed } = await fixture(t);
  const identity = `remote:docker:one:${cwd}`;
  const other = buildWorkspaceRef({
    workspacePath: cwd,
    workspaceIdentity: `remote:docker:two:${cwd}`,
  });
  const sessionId = await seed("cold", cwd, cwd, identity);
  const legacy = await seed("legacy", cwd);
  const read = t.mock.method(store, "messages");
  const params = { sessionId, workspace: other };
  await assert.rejects(activateSessionForResume(context, params));
  await assert.rejects(activateSessionForResume(context, { sessionId: legacy, workspace: other }));
  await assert.rejects(
    activateSessionForResume(context, {
      sessionId,
      workspace: { ...workspace, workspaceKey: identity },
    }),
  );
  assert.equal((await store.getSession(legacy))?.workspaceID, undefined);
  const live = buildWorkspaceRef({ workspacePath: cwd, workspaceIdentity: identity });
  context.sessions.set(sessionId, {
    workspace: live,
    persistence: "immediate",
  } as ZCodeProtocolSessionRecord);
  await assert.rejects(activateSessionForResume(context, params));
  for (const clientMode of ["desktop-continuous", "web-remote-replayable"]) {
    await assert.rejects(
      gateway.subscribe({
        topic: conversationTopic(sessionId),
        clientMode,
        connectionId: clientMode,
        workspace: other,
      }),
    );
  }
  assert.equal(read.mock.callCount(), 0);
});

test("进程绑定优先于启动 cwd，预检只读；授权清单只认领精确的无归属旧任务", async (t) => {
  const { root, cwd, env, context, store, gateway, seed } = await fixture(t);
  const remote = `remote:docker:box:${cwd}`;
  const foreign = `remote:docker:other:${cwd}`;
  const legacy = await seed("legacy");
  const sibling = await seed("sibling");
  const current = await seed("current", cwd, cwd);
  const foreignRow = await seed("foreign", cwd, cwd, foreign);
  env[ZCODE_WORKSPACE_PATH_ENV] = cwd;
  env[ZCODE_WORKSPACE_IDENTITY_ENV] = remote;
  context.deps.cwd = root;
  const reconcile = (workspaceId: string, sessionIds: string[]) =>
    gateway.reconcileSessions({ workspaceId, sessionIds, checkDeletion: true });
  assert.equal((await reconcile(remote, [legacy])).sessions[0]?.exists, false);
  assert.equal((await store.getSession(legacy))?.workspaceID, undefined);
  const foreignFacts = await reconcile(foreign, [foreignRow]);
  assert.deepEqual(foreignFacts.sessions, [
    { sessionId: foreignRow, exists: false, deleted: false },
  ]);
  const { initialFrame } = await gateway.subscribeSessionsIndex({
    topic: sessionsIndexTopic(remote),
    connectionId: "desktop",
    clientMode: "desktop-continuous",
    legacyTaskIds: [legacy, current, foreignRow],
  });
  assert.ok(initialFrame?.payload.kind === "snapshot");
  assert.deepEqual(
    initialFrame.payload.snapshot.sessions.map((session) => session.sessionId),
    [legacy],
  );
  assert.equal((await store.getSession(sibling))?.workspaceID, undefined);
  assert.equal((await store.getSession(current))?.workspaceID, undefined);
  assert.equal((await store.getSession(foreignRow))?.workspaceID, foreign);
  assert.deepEqual(
    (await listSessions(context, {})).sessions.map((row) => row.sessionId),
    [legacy],
  );
  await assert.rejects(
    activateSessionForResume(context, {
      sessionId: foreignRow,
      workspace: buildWorkspaceRef({ workspacePath: cwd, workspaceIdentity: foreign }),
    }),
  );
});

test("旧 WSL 污染仅允许匹配进程与精确历史形态的恢复入口修复", async (t) => {
  const { cwd, env, context, store, gateway, seed } = await fixture(t);
  const remote = `remote:wsl:Ubuntu:${cwd}`;
  const legacy = await seed("wsl", `${cwd}/${remote}`);
  const wrong = await seed("wrong", `${cwd}/extra/${remote}`);
  env[ZCODE_WORKSPACE_PATH_ENV] = cwd;
  env[ZCODE_WORKSPACE_IDENTITY_ENV] = remote;
  const before = await gateway.reconcileSessions({ workspaceId: remote, sessionIds: [legacy] });
  assert.equal(before.sessions[0]?.exists, false);
  assert.equal((await store.getSession(legacy))?.workspaceID, undefined);
  await assert.rejects(activateSessionForResume(context, { sessionId: wrong }));
  assert.equal((await store.getSession(wrong))?.workspaceID, undefined);
  const activated = await activateSessionForResume(context, { sessionId: legacy });
  assert.equal(activated.record.executionDirectory, cwd);
  assert.equal(activated.record.workspace.workspaceKey, remote);
  assert.equal((await store.getSession(legacy))?.workspaceID, remote);
  assert.equal((await store.getSession(legacy))?.directory, cwd);
});

test("恢复单飞不能向另一工作区交付在途帧", async (t) => {
  const start = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const gateway = new ConversationV4Gateway({
    sessionExists: () => false,
    emitWireFrame: () => {},
    executeCommand: async () => undefined,
    resumePersistedSession: async () => {
      start.resolve();
      await resume.promise;
      return { status: "resumed" };
    },
  });
  t.after(() => gateway.dispose());
  const subscribe = (workspacePath: string) =>
    gateway.subscribe({
      topic: conversationTopic("shared-id"),
      connectionId: workspacePath,
      clientMode: "web-remote-replayable",
      workspace: buildWorkspaceRef({ workspacePath }),
    });
  const first = subscribe("/project/a");
  await start.promise;
  const rejected = assert.rejects(subscribe("/project/b"), /workspace/i);
  resume.resolve();
  assert.equal((await first).ack.mode, "snapshot");
  await rejected;
});

test("归档允许按 ID 恢复；软删、删除凭据和错误归属不得恢复或判为可删除", async (t) => {
  const { cwd, dbPath, context, workspace, store, gateway, seed } = await fixture(t);
  const archived = await seed("archived", cwd, cwd);
  await store.updateSession({ id: archived, timeArchived: 50 });
  const soft = await seed("soft");
  const deleting = await seed("deleting");
  const db = new DatabaseSync(dbPath);
  db.prepare("update session set time_deleted=1 where id=?").run(soft);
  db.prepare(
    "insert into session_purge(session_id,root_id,operation_id,retained_artifacts,workspace_path,state) values(?,?,'test','[]',?,'deleting')",
  ).run(deleting, deleting, cwd);
  db.close();
  const ids = [archived, soft, deleting];
  const query = await gateway.reconcileSessions({
    workspaceId: cwd,
    sessionIds: ids,
    checkDeletion: true,
  });
  assert.deepEqual(
    query.sessions.map((row) => row.exists && row.canDelete),
    [true, false, false],
  );
  assert.deepEqual(
    (await listSessions(context, { workspace, includeArchived: true })).sessions.map(
      (row) => row.sessionId,
    ),
    [archived],
  );
  const open = (id: typeof archived) =>
    new AgentRuntime(
      id,
      { workingDirectory: cwd },
      {
        sessionStore: store,
        eventStore: createInMemorySessionEventStore(),
        modelFactory: () => assert.fail("恢复不会调用模型"),
      },
    );
  const runtime = open(archived);
  await runtime.resumeFromStore();
  assert.equal(runtime.isSessionPersisted(), true);
  assert.equal((await store.getSession(archived))?.time.archived, 50);
  const reads = t.mock.method(store, "messages");
  for (const sessionId of [soft, deleting]) {
    await assert.rejects(open(sessionId).resumeFromStore());
    await assert.rejects(activateSessionForResume(context, { sessionId, workspace }));
  }
  assert.equal(reads.mock.callCount(), 0);
});

test("关闭中先摘除实例，浏览器释放仍发给原工作区和原连接代次", async (t) => {
  const { context, workspace, seed } = await fixture(t);
  const sessionId = await seed("browser");
  const { record } = await activateSessionForResume(context, { sessionId, workspace });
  const calls = t.mock.method(context, "requestClient");
  const broker = createProtocolBrowserControlBroker(context);
  await broker.execute({
    sessionId,
    browserId: "local",
    browserGeneration: 3,
    command: { method: "list" },
  });
  const shutdown = record.app.close!.bind(record.app);
  record.app.close = async () => {
    assert.equal(context.sessions.has(sessionId), false);
    await broker.closeSession!({ sessionId });
    await shutdown();
  };
  await closeSession(context, { sessionId, workspace });
  assert.partialDeepStrictEqual(calls.mock.calls.at(-1)?.arguments[1], {
    sessionId,
    workspaceKey: workspace.workspaceKey,
    browserId: "local",
    browserGeneration: 3,
    command: { method: "closeSession" },
  });
});

test("实例关闭核对项目和运行状态，预检期间换代不能关闭新实例，v4 删除可丢弃空草稿", async (t) => {
  const { cwd, store, workspace, context, gateway, seed } = await fixture(t);
  const sessionId = await seed("warm", cwd, cwd);
  let closed = 0;
  const record = {
    app: {
      sessionId,
      runtime: { hasResidencyBlockingWork: () => false, isSessionPersisted: () => true },
      close: async () => {
        closed++;
      },
    },
    workspace,
    eventStore: createInMemorySessionEventStore(),
    persistence: "immediate",
    activeAbortController: new AbortController(),
  } as unknown as ZCodeProtocolSessionRecord;
  context.sessions.set(sessionId, record);
  const close = () => closeSession(context, { workspace, sessionId });
  const check = () =>
    gateway.reconcileSessions({ workspaceId: cwd, sessionIds: [sessionId], checkDeletion: true });
  const busy = (await check()).sessions[0]!;
  assert.ok(busy.exists && busy.canDelete === false);
  await assert.rejects(close());
  record.activeAbortController = undefined;
  await assert.rejects(
    closeSession(context, {
      sessionId,
      workspace: buildWorkspaceRef({ workspacePath: `${cwd}-other` }),
    }),
  );
  const read = store.getSessionDeletionState.bind(store);
  const replaced = { ...record };
  const spy = t.mock.method(store, "getSessionDeletionState", async (id: typeof sessionId) => {
    const state = await read(id);
    context.sessions.set(sessionId, replaced);
    return state;
  });
  const stale = (await check()).sessions[0]!;
  assert.ok(stale.exists && stale.canDelete === false);
  context.sessions.set(sessionId, record);
  await assert.rejects(close());
  spy.mock.restore();
  assert.equal(closed, 0);
  assert.equal(context.sessions.get(sessionId), replaced);
  assert.equal((await close()).closed, true);
  assert.ok(await store.getSession(sessionId));
  const draft = createSessionId();
  const draftRecord = {
    ...record,
    persistence: "deferred",
    app: {
      ...record.app,
      sessionId: draft,
      runtime: { hasResidencyBlockingWork: () => false, isSessionPersisted: () => false },
    },
  } as unknown as ZCodeProtocolSessionRecord;
  context.sessions.set(draft, draftRecord);
  const remove = (workspaceId: string, commandId = workspaceId) =>
    gateway.handleCommand({
      type: "deleteSession",
      payload: { workspaceId },
      sessionId: draft,
      commandId,
      issuedAt: 1,
      clientId: "test",
      baseRevision: 0,
    });
  assert.notEqual((await remove(`${cwd}-other`)).status, "accepted");
  const staleDeletion = remove(cwd, "replaced");
  context.sessions.set(draft, { ...draftRecord });
  assert.notEqual((await staleDeletion).status, "accepted");
  assert.equal(closed, 1);
  assert.equal((await remove(cwd)).status, "accepted");
  assert.equal((await remove(`${cwd}-other`, cwd)).status, "rejected");
  assert.equal(context.sessions.has(draft), false);
  assert.equal(closed, 2);
});
