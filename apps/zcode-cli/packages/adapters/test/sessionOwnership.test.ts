import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { CreateSessionInput, ProjectId, SessionId, WorkspaceId } from "@zcode/contracts";
import { readSessionDatabaseBackupManifest } from "../src/storage/session-store/migration-backup.js";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { createDatabaseAt, ledgerIds, tempDir } from "./migrationFixtures.js";

const project = "/repo";
const tree = "/trees/feature";
const remote = "host-one" as WorkspaceId;
const foreign = "host-two" as WorkspaceId;

function input(id: string, fields: Partial<CreateSessionInput> = {}): CreateSessionInput {
  return {
    id: id as SessionId,
    slug: id,
    title: id,
    directory: project,
    projectID: "shared" as ProjectId,
    version: "test",
    ...fields,
  };
}

function fixture(t: TestContext) {
  const root = tempDir();
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  t.after(() => {
    store.close();
    rmSync(root, { force: true, recursive: true });
  });
  return { dbPath, store };
}

test("0026 升级只加两个可空列，原始归属不回填，重开保留唯一的可独立读取的 0026 快照", async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const options = { dbPath: join(root, "db.sqlite"), backupRootDir: join(root, "backups") };
  createDatabaseAt(options.dbPath, 26);
  using db = new DatabaseSync(options.dbPath);
  db.exec(`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
    values ('legacy', 'p', 'legacy', '/repo', 'original', 'old', 1, 2);
    insert into session_purge (session_id, root_id, operation_id, retained_artifacts, workspace_path, state)
    values ('gone', 'gone', 'operation', '[]', '/old', 'deleted')`);
  const oldLedger = db.prepare("select * from schema_migration order by id").all();
  const oldSession = db.prepare("select * from session").get();
  const oldPurge = db.prepare("select * from session_purge").get();
  const store = await SqliteSessionStore.openStartup(options);
  try {
    assert.deepEqual(
      { ...db.prepare("select * from session").get() },
      {
        ...oldSession,
        owner_project_path: null,
      },
    );
    assert.deepEqual(
      { ...db.prepare("select * from session_purge").get() },
      {
        ...oldPurge,
        owner_project_path: null,
      },
    );
    const migration = db
      .prepare("select * from schema_migration where id = ?")
      .get("0027_session_owner_project_path");
    assert.equal(migration?.app_version, "0.17.3");
    assert.equal(
      migration?.checksum,
      "ea9866cacfe9ee4712a4f4fbf2abcdc01d9b4699570cf101e7a4294aa5714947",
    );
    await store.createSession(input("legacy", { ownerProjectPath: project }));
    await store.createSession(input("new", { ownerProjectPath: project }));
  } finally {
    store.close();
  }
  const ledger = db.prepare("select * from schema_migration order by id").all();
  const reopened = new SqliteSessionStore(options);
  try {
    assert.equal((await reopened.getSession("legacy" as SessionId))?.ownerProjectPath, undefined);
    assert.equal((await reopened.getSession("new" as SessionId))?.ownerProjectPath, project);
    assert.equal((await reopened.getSessionDeletionState("gone" as SessionId))?.status, "deleted");
    assert.deepEqual(db.prepare("select * from schema_migration order by id").all(), ledger);
  } finally {
    reopened.close();
  }
  const copies = readdirSync(options.backupRootDir);
  assert.equal(copies.length, 1);
  const directory = join(options.backupRootDir, copies[0]!);
  using prior = new DatabaseSync(join(directory, "db.sqlite"), { readOnly: true });
  assert.deepEqual(readSessionDatabaseBackupManifest(directory)?.migrations, ledgerIds(prior));
  assert.equal(prior.prepare("pragma integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(prior.prepare("pragma foreign_key_check").all(), []);
  assert.deepEqual(prior.prepare("select * from schema_migration order by id").all(), oldLedger);
  assert.deepEqual(prior.prepare("select * from session").all(), [oldSession]);
  assert.deepEqual(prior.prepare("select * from session_purge").all(), [oldPurge]);
});

test("0027 部分结构只补缺列，不改已有归属", (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const options = { dbPath: join(root, "db.sqlite"), backupRootDir: join(root, "backups") };
  createDatabaseAt(options.dbPath, 26);
  using db = new DatabaseSync(options.dbPath);
  db.exec(`alter table session_purge add column owner_project_path text;
    insert into session_purge (session_id, root_id, operation_id, retained_artifacts, workspace_path, state, owner_project_path)
    values ('gone', 'gone', 'op', '[]', '/tree', 'deleted', '/source')`);
  new SqliteSessionStore(options).close();
  assert.equal(
    db.prepare("select owner_project_path from session_purge").get()?.owner_project_path,
    "/source",
  );
  assert.equal(
    db
      .prepare("select name from pragma_table_info('session') where name='owner_project_path'")
      .get()?.name,
    "owner_project_path",
  );
});

test("首次归属不被重复创建或普通更新改写，分叉与幂等重放沿用父归属", async (t) => {
  const { store } = fixture(t);
  const parent = input("parent", {
    directory: tree,
    workspaceID: remote,
    ownerProjectPath: project,
  });
  await store.createSession(parent);
  await store.createSession({ ...parent, ownerProjectPath: "/wrong" });
  await store.updateSession({ id: parent.id, title: "renamed" });
  for (const fields of [
    { workspaceID: foreign },
    { directory: project },
    { parentID: "other" as SessionId },
  ]) {
    await assert.rejects(store.createSession({ ...parent, ...fields }), /conflict/i);
  }
  const saved = await store.getSession(parent.id);
  assert.equal(saved?.ownerProjectPath, project);
  assert.equal(saved?.workspaceID, remote);
  assert.equal(saved?.directory, tree);
  assert.equal(saved?.title, "renamed");
  const child = input("child", {
    parentID: parent.id,
    taskType: "fork",
    directory: tree,
    workspaceID: remote,
  });
  const fact = {
    parentSessionId: parent.id,
    sourceCommandId: "fork-1",
    forkTarget: {
      productTurnId: "p",
      transcriptTurnId: "t",
      orderedMessageIds: ["m"],
      boundaryMessageId: "m",
    },
  };
  const fork = await store.createForkedSessionWithMetadata(child, fact);
  assert.equal(fork.ownerProjectPath, project);
  const replay = await store.createForkedSessionWithMetadata(
    { ...child, ownerProjectPath: "/wrong" },
    fact,
  );
  assert.deepEqual(replay, fork);
  await assert.rejects(
    store.createSession({ ...child, id: "spoof" as SessionId, workspaceID: foreign }),
    /conflict/i,
  );
});

test("同项目 ID 不跨身份或目录认领；旧工作树证明、删除状态和归档过滤先于截取", async (t) => {
  const { dbPath, store } = fixture(t);
  const rows: CreateSessionInput[] = [
    input("legacy", { workspaceID: remote }),
    input("tree", { workspaceID: remote, directory: tree, ownerProjectPath: project }),
    input("verified", { workspaceID: remote, directory: tree }),
    input("lookalike", { workspaceID: remote, directory: `${tree}-copy` }),
    input("other-owner", { workspaceID: remote, ownerProjectPath: "/different" }),
    input("other-host", { workspaceID: foreign, ownerProjectPath: project }),
    input("archived", { workspaceID: remote, ownerProjectPath: project }),
    input("local", { ownerProjectPath: project }),
    input("path-id", { workspaceID: project as WorkspaceId }),
    input("soft", { workspaceID: remote }),
    input("deleting", { workspaceID: remote }),
  ];
  for (const [index, row] of rows.entries())
    await store.createSession({ ...row, time: { created: index } });
  await store.updateSession({ id: "archived" as SessionId, timeArchived: 1, timeUpdated: 7 });
  using db = new DatabaseSync(dbPath);
  db.exec(`update session set time_deleted=0 where id='soft';
    insert into session_purge (session_id, root_id, operation_id, retained_artifacts, workspace_path, state)
    values ('deleting', 'deleting', 'op', '[]', '/repo', 'deleting')`);
  const list = async (filters: Parameters<typeof store.listSessions>[0]) =>
    (await store.listSessions({ ownerProjectPath: project, ...filters })).map((row) => row.id);
  assert.deepEqual(await list({ workspaceID: remote, limit: 1 }), ["tree"]);
  assert.deepEqual(await list({ workspaceID: remote }), ["tree", "legacy"]);
  assert.deepEqual(await list({ workspaceID: remote, legacyDirectories: [tree], limit: 2 }), [
    "verified",
    "tree",
  ]);
  assert.deepEqual(await list({ workspaceID: remote, includeArchived: true }), [
    "archived",
    "tree",
    "legacy",
  ]);
  assert.deepEqual(await list({ workspaceID: null }), ["local"]);
  assert.deepEqual(await list({}), ["path-id", "local"]);
  assert.deepEqual(await list({ workspaceID: foreign }), ["other-host"]);
  assert.deepEqual((await store.listLegacySessionDirectories(remote)).sort(), [
    project,
    tree,
    `${tree}-copy`,
  ]);
  assert.deepEqual(await store.listLegacySessionDirectories(undefined, project), [project]);
  assert.deepEqual(await store.listLegacySessionDirectories(null), []);
});

test("只读预检区分归档、软删和凭据，原写入触发器有效，旧认领不能覆盖明确归属或删除状态", async (t) => {
  const { dbPath, store } = fixture(t);
  const ids = ["legacy", "owned", "archived", "soft", "deleting"] as SessionId[];
  for (const id of ids)
    await store.createSession(
      input(id, {
        ownerProjectPath: id === "legacy" || id === "soft" ? undefined : project,
      }),
    );
  using db = new DatabaseSync(dbPath);
  db.exec(`update session set time_archived=0 where id='archived';
    update session set time_deleted=0 where id='soft';
    insert into session_purge (session_id, root_id, operation_id, retained_artifacts, workspace_path, workspace_identity, state, owner_project_path)
    values ('deleting', 'deleting', 'op', '[]', '/old', 'host-one', 'deleting', null),
           ('gone', 'gone', 'op2', '[]', '/tree', 'host-two', 'deleted', '/origin')`);
  const state = (id: string) => store.getSessionDeletionState(id as SessionId);
  const version = db.prepare("pragma data_version").get();
  assert.equal(await state("absent"), null);
  assert.equal((await state("archived"))?.archived, true);
  assert.equal((await state("archived"))?.status, "present");
  assert.equal((await state("soft"))?.status, "softDeleted");
  const deleting = await state("deleting");
  assert.equal(deleting?.status, "deleting");
  assert.equal(deleting?.workspaceID, remote);
  assert.equal(deleting?.directory, "/old");
  assert.equal(deleting?.ownerProjectPath, undefined);
  const gone = await state("gone");
  assert.equal(gone?.status, "deleted");
  assert.equal(gone?.workspaceID, foreign);
  assert.equal(gone?.ownerProjectPath, "/origin");
  assert.deepEqual(db.prepare("pragma data_version").get(), version);
  await assert.rejects(store.createSession(input("soft")), /conflict/i);
  await assert.rejects(store.updateSession({ id: "deleting" as SessionId, title: "write" }), {
    code: "SESSION_DELETING",
  });
  assert.equal(
    await store.claimLegacySessionWorkspace({
      sessionIDs: ids,
      directory: project,
      workspaceID: remote,
    }),
    1,
  );
  assert.equal((await state("legacy"))?.workspaceID, remote);
  assert.equal((await state("owned"))?.workspaceID, undefined);
  assert.equal((await state("soft"))?.workspaceID, undefined);
});

test("在场、运行、待执行按目标单独判断，已结算输入和空闲暖实例不阻塞", async (t) => {
  const { dbPath, store } = fixture(t);
  const { id } = await store.createSession(input("busy"));
  const other = await store.createSession(input("other"));
  const busy = async () => (await store.getSessionDeletionState(id))?.busy;
  using db = new DatabaseSync(dbPath);
  const presence = db.prepare("insert into session_runtime_presence values (?, ?, ?)");
  presence.run(id, "local", process.pid);
  assert.equal(await busy(), false);
  presence.run(id, "foreign", process.pid + 1);
  assert.equal(await busy(), true);
  const metadata = await store.getSessionDeletionState(id, { skipActivity: true });
  assert.equal(metadata?.status, "present");
  assert.equal(metadata?.busy, "unchecked");
  db.exec("delete from session_runtime_presence where owner_id='foreign'");
  await store.saveSessionInput({
    id: "q",
    sessionID: id,
    kind: "text",
    delivery: "queue",
    payload: { text: "later" },
  });
  assert.equal(await busy(), true);
  assert.equal((await store.getSessionDeletionState(other.id))?.busy, false);
  await store.settleSessionInput({ id: "q", sessionID: id, status: "cancelled" });
  assert.equal(await busy(), false);
  db.exec(
    `insert into turn_usage (session_id, turn_id, status, started_at) values ('busy', 'turn', 'running', 1)`,
  );
  assert.equal(await busy(), true);
  db.exec("update turn_usage set status='completed'");
  assert.equal(await busy(), false);
  db.exec(`insert into dwf_run (id, parent_session_id, caps_max_concurrency, status, time_created, time_updated)
    values ('workflow', 'busy', 1, 'pending', 1, 1)`);
  assert.equal(await busy(), true);
  db.exec("update dwf_run set status='cancelled'");
  assert.equal(await busy(), false);
});
