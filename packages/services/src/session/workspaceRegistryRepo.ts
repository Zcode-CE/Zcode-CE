import type { DatabaseSync } from "node:sqlite";
import {
  resolveWorkspaceRegistryKey,
  type WorkspaceRegistryEntry,
  type WorkspaceRegistrySource,
} from "@zcode/shared";
import { taskIndexTransaction } from "./tasksDatabase/taskIndexRows.js";

interface WorkspaceRegistryRow {
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  first_seen_at: number;
  last_activity_at: number;
  session_count: number;
  active_session_count: number;
  sources?: string;
}

export interface WorkspaceRegistryRepo {
  list(): WorkspaceRegistryEntry[];
  upsertMany(entries: readonly WorkspaceRegistryEntry[]): void;
}

function parseSources(raw: string): WorkspaceRegistrySource[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WorkspaceRegistrySource[]) : [];
  } catch {
    return [];
  }
}

function toEntry(row: WorkspaceRegistryRow): WorkspaceRegistryEntry {
  const key = row.workspace_key;
  return {
    workspaceKey: key,
    workspacePath: row.workspace_path,
    ...(key !== row.workspace_path || row.workspace_identity?.trim() === key
      ? { workspaceIdentity: key }
      : {}),
    firstSeenAt: row.first_seen_at,
    lastActivityAt: row.last_activity_at,
    sessionCount: row.session_count,
    activeSessionCount: row.active_session_count,
    sources: row.sources === undefined ? ["task-index"] : parseSources(row.sources),
  };
}

function listRegistered(database: DatabaseSync): WorkspaceRegistryEntry[] {
  const rows = database
    .prepare(`SELECT workspace_key, workspace_path, workspace_identity, first_seen_at,
      last_activity_at, session_count, active_session_count, sources
    FROM workspace_registry ORDER BY last_activity_at DESC`)
    .all() as unknown as WorkspaceRegistryRow[];
  return rows.map(toEntry);
}

export function enumerateTaskIndexWorkspaceEntries(
  database: DatabaseSync,
): WorkspaceRegistryEntry[] {
  const rows = database
    .prepare(`SELECT workspace_key, workspace_path, workspace_identity,
      MIN(created_at) AS first_seen_at, MAX(updated_at) AS last_activity_at,
      COUNT(*) AS session_count, COUNT(*) FILTER (WHERE archived = 0) AS active_session_count
    FROM tasks WHERE deleted = 0 GROUP BY workspace_key`)
    .all() as unknown as WorkspaceRegistryRow[];
  return rows.map(toEntry);
}

// 只有任务索引知道归档状态。历史总数保留峰值，当前可打开的数量允许下降。
function mergeEntry(
  previous: WorkspaceRegistryEntry | undefined,
  entry: WorkspaceRegistryEntry,
): WorkspaceRegistryEntry {
  if (!previous) return { ...entry, sources: [...new Set(entry.sources)].sort() };
  const firstSeenAt = Math.min(previous.firstSeenAt, entry.firstSeenAt);
  const lastActivityAt = Math.max(previous.lastActivityAt, entry.lastActivityAt);
  const sessionCount = Math.max(previous.sessionCount, entry.sessionCount);
  const activeSessionCount =
    previous.sources.includes("task-index") && !entry.sources.includes("task-index")
      ? previous.activeSessionCount
      : entry.activeSessionCount;
  const workspaceIdentity = previous.workspaceIdentity ?? entry.workspaceIdentity;
  const workspacePath = previous.workspacePath || entry.workspacePath;
  const sameSources = entry.sources.every((source) => previous.sources.includes(source));
  if (
    sameSources &&
    firstSeenAt === previous.firstSeenAt &&
    lastActivityAt === previous.lastActivityAt &&
    sessionCount === previous.sessionCount &&
    activeSessionCount === previous.activeSessionCount &&
    workspacePath === previous.workspacePath &&
    workspaceIdentity === previous.workspaceIdentity
  )
    return previous;
  return {
    workspaceKey: entry.workspaceKey,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    firstSeenAt,
    lastActivityAt,
    sessionCount,
    activeSessionCount,
    sources: sameSources
      ? previous.sources
      : [...new Set([...previous.sources, ...entry.sources])].sort(),
  };
}

function recentFirst(a: WorkspaceRegistryEntry, b: WorkspaceRegistryEntry): number {
  return b.lastActivityAt - a.lastActivityAt;
}

export function mergeWorkspaceRegistryEntries(
  entries: readonly WorkspaceRegistryEntry[],
): WorkspaceRegistryEntry[] {
  const byKey = new Map<string, WorkspaceRegistryEntry>();
  for (const entry of entries) {
    const key = entry.workspaceKey.trim() || resolveWorkspaceRegistryKey(entry);
    byKey.set(
      key,
      mergeEntry(
        byKey.get(key),
        key === entry.workspaceKey ? entry : { ...entry, workspaceKey: key },
      ),
    );
  }
  return [...byKey.values()].sort(recentFirst);
}

function planRegistryUpdate(database: DatabaseSync, batch?: readonly WorkspaceRegistryEntry[]) {
  const current = listRegistered(database);
  const incoming = batch ?? enumerateTaskIndexWorkspaceEntries(database);
  const unmatched = new Map(incoming.map((entry) => [entry.workspaceKey, entry]));
  const changed: WorkspaceRegistryEntry[] = [];
  for (const [index, previous] of current.entries()) {
    const entry = unmatched.get(previous.workspaceKey);
    if (entry) {
      unmatched.delete(previous.workspaceKey);
      const merged = mergeEntry(previous, entry);
      if (merged !== previous) {
        current[index] = merged;
        changed.push(merged);
      }
    } else if (!batch && previous.activeSessionCount && previous.sources.includes("task-index")) {
      // 最后一条任务删除后 GROUP BY 不再返回该键。仅完整枚举可据此归零，增量登记不可。
      previous.activeSessionCount = 0;
      changed.push(previous);
    }
  }
  for (const entry of unmatched.values()) {
    current.push(entry);
    changed.push(entry);
  }
  return { current, changed };
}

function persistRegistryUpdate(database: DatabaseSync, batch?: readonly WorkspaceRegistryEntry[]) {
  // 取得写锁后重读，避免在读写间隙把另一窗口已清理的工作区重新登记。
  const { current, changed } = planRegistryUpdate(database, batch);
  if (!changed.length) return current;
  const upsert = database.prepare(`INSERT INTO workspace_registry (workspace_key, workspace_path,
      workspace_identity, first_seen_at, last_activity_at, session_count, active_session_count, sources)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(workspace_key) DO UPDATE SET
      workspace_path = excluded.workspace_path, workspace_identity = excluded.workspace_identity,
      first_seen_at = excluded.first_seen_at, last_activity_at = excluded.last_activity_at,
      session_count = excluded.session_count, active_session_count = excluded.active_session_count,
      sources = excluded.sources`);
  for (const entry of changed) {
    upsert.run(
      entry.workspaceKey,
      entry.workspacePath,
      entry.workspaceIdentity ?? null,
      entry.firstSeenAt,
      entry.lastActivityAt,
      entry.sessionCount,
      entry.activeSessionCount,
      JSON.stringify(entry.sources),
    );
  }
  return current;
}

export function refreshTaskIndexRegistry(database: DatabaseSync): WorkspaceRegistryEntry[] {
  const snapshot = taskIndexTransaction(database, "read", planRegistryUpdate);
  if (!snapshot.changed.length) return snapshot.current;
  return taskIndexTransaction(database, "write", persistRegistryUpdate).sort(recentFirst);
}

export function createWorkspaceRegistryRepo({
  database,
}: {
  database: DatabaseSync;
}): WorkspaceRegistryRepo {
  return {
    list: () => listRegistered(database),
    upsertMany(entries) {
      if (!entries.length) return;
      const batch = mergeWorkspaceRegistryEntries(entries);
      taskIndexTransaction(database, "write", (db) => persistRegistryUpdate(db, batch));
    },
  };
}

/** 显式回填可额外传入会话来源。日常枚举不打开 CLI 会话库。 */
export function backfillWorkspaceRegistry(params: {
  repo: WorkspaceRegistryRepo;
  database: DatabaseSync;
  extraEntries?: readonly WorkspaceRegistryEntry[];
  now: () => number;
}): { written: number; total: number } {
  const timestamp = params.now();
  const entries = mergeWorkspaceRegistryEntries([
    ...enumerateTaskIndexWorkspaceEntries(params.database),
    ...(params.extraEntries ?? []),
  ]);
  for (const entry of entries) {
    if (entry.firstSeenAt <= 0) entry.firstSeenAt = timestamp;
    if (entry.lastActivityAt <= 0) entry.lastActivityAt = timestamp;
  }
  params.repo.upsertMany(entries);
  return { written: entries.length, total: params.repo.list().length };
}
