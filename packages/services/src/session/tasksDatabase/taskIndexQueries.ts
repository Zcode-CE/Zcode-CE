import type { DatabaseSync } from "node:sqlite";
import {
  resolveWorkspaceKey,
  ZCODE_AGENT_PROVIDER,
  type ZCodeTaskMeta,
  type ZCodeProvider,
} from "@zcode/shared";
import type {
  ZCodeTaskListQuery,
  ZCodeTaskListItem,
  ZCodeTaskListResult,
  ZCodeTaskListWorkspaceScope,
} from "#src/session/zcodeTaskListTypes.js";
import {
  rowToMeta,
  taskIndexTransaction,
  TASK_META_COLUMNS,
  type TaskIndexRow,
} from "./taskIndexRows.js";

const TASK_SEARCH_SNIPPET_PREFIX_RADIUS = 20;
const TASK_SEARCH_SNIPPET_SUFFIX_RADIUS = 72;
const TASK_SEARCH_SNIPPET_MAX_CHARS = 140;
const TASK_SEARCH_SNIPPET_LIMIT = 4;

export type TaskWriteBaseline = Pick<
  ZCodeTaskMeta,
  "createdAt" | "updatedAt" | "title" | "titleOverridden" | "status"
>;

export interface TaskMetaFilter {
  workspacePath?: string;
  workspaceIdentity?: string;
  provider?: ZCodeProvider;
  pinned?: boolean;
  archived?: boolean;
  includeDeleted?: boolean;
}

export function listTaskMetas(database: DatabaseSync, params: TaskMetaFilter): ZCodeTaskMeta[] {
  // 只拼实际筛选条件，使 SQLite 能选择 deleted = 0 的部分索引。
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (!params.includeDeleted) where.push("deleted = 0");
  if (params.workspacePath) {
    where.push("workspace_key = ?");
    args.push(
      resolveWorkspaceKey({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      }),
    );
  }
  if (params.provider) {
    where.push("provider = ?");
    args.push(params.provider);
  }
  if (typeof params.pinned === "boolean") {
    where.push("pinned = ?");
    args.push(Number(params.pinned));
  }
  if (typeof params.archived === "boolean") {
    where.push("archived = ?");
    args.push(Number(params.archived));
  }
  const rows = database
    .prepare(`SELECT ${TASK_META_COLUMNS} FROM tasks
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY updated_at DESC, created_at DESC, task_id DESC`)
    .all(...args) as unknown as TaskIndexRow[];
  return rows.map(rowToMeta);
}

// 预检仅拿基线列，等待 CLI 返回期间不能持有写锁。
export function readDeletionBaselines(
  database: DatabaseSync,
  params: ZCodeTaskListWorkspaceScope,
  taskIds: readonly string[],
  requireArchived: boolean,
): Map<string, TaskWriteBaseline> {
  const rows = database
    .prepare(
      `SELECT task_id, created_at, updated_at, title, title_overridden, task_status
         FROM tasks
        WHERE workspace_key = ? AND workspace_path = ? AND provider = ? AND deleted = 0
          AND (? = 0 OR archived = 1) AND task_id IN (SELECT value FROM json_each(?))`,
    )
    .all(
      resolveWorkspaceKey(params),
      params.workspacePath,
      ZCODE_AGENT_PROVIDER,
      Number(requireArchived),
      JSON.stringify(taskIds),
    ) as unknown as Pick<
    TaskIndexRow,
    "task_id" | "created_at" | "updated_at" | "title" | "title_overridden" | "task_status"
  >[];
  const baselines = new Map<string, TaskWriteBaseline>();
  for (const row of rows) {
    baselines.set(row.task_id, {
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      title: row.title,
      titleOverridden: row.title_overridden === 1,
      status: (row.task_status ?? undefined) as ZCodeTaskMeta["status"],
    });
  }
  return baselines;
}

export function archiveStaleTasks(
  database: DatabaseSync,
  params: ZCodeTaskListWorkspaceScope & { provider?: ZCodeProvider; olderThanDays: number },
): ZCodeTaskMeta[] {
  const normalizedDays = Math.max(1, Math.floor(params.olderThanDays));
  const cutoff = Date.now() - normalizedDays * 24 * 60 * 60 * 1000;
  const where = [
    "workspace_key = ?",
    "deleted = 0",
    "archived = 0",
    "pinned = 0",
    "unread_at IS NULL",
    "updated_at < ?",
    "task_status = 'completed'",
  ];
  const args: Array<string | number> = [resolveWorkspaceKey(params), cutoff];
  if (params.provider) {
    where.push("provider = ?");
    args.push(params.provider);
  }
  // 多个窗口可能同时更新任务。筛选与归档必须看到同一批已完成的任务。
  return taskIndexTransaction(database, "write", () => {
    const rows = database
      .prepare(`SELECT ${TASK_META_COLUMNS} FROM tasks WHERE ${where.join(" AND ")}
      ORDER BY updated_at DESC, created_at DESC, task_id DESC`)
      .all(...args) as unknown as TaskIndexRow[];
    if (!rows.length) return [];
    const archive = database.prepare(
      "UPDATE tasks SET archived = 1 WHERE workspace_key = ? AND task_id = ?",
    );
    for (const row of rows) archive.run(row.workspace_key, row.task_id);
    return rows;
  }).map(rowToMeta);
}

export function normalizeWorkspaceKeys(scopes: readonly ZCodeTaskListWorkspaceScope[]): string[] {
  const keys = new Set<string>();
  for (const scope of scopes) {
    const key = resolveWorkspaceKey(scope);
    if (key.trim()) keys.add(key);
  }
  return [...keys];
}

function normalizeSearchSnippetText(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, TASK_SEARCH_SNIPPET_MAX_CHARS);
}

function buildSearchSnippets(searchableText: string, normalizedSearch: string): string[] {
  if (!searchableText) return [];
  const normalizedText = searchableText.toLocaleLowerCase();
  const snippets: string[] = [];
  let lastEnd = 0;
  let searchStart = 0;
  while (snippets.length < TASK_SEARCH_SNIPPET_LIMIT && searchStart < normalizedText.length) {
    const matchIndex = normalizedText.indexOf(normalizedSearch, searchStart);
    if (matchIndex < 0) break;
    searchStart = matchIndex + normalizedSearch.length;
    const start = Math.max(0, matchIndex - TASK_SEARCH_SNIPPET_PREFIX_RADIUS);
    if (start < lastEnd) continue;
    lastEnd = Math.min(searchableText.length, searchStart + TASK_SEARCH_SNIPPET_SUFFIX_RADIUS);
    const prefix = start > 0 ? "..." : "";
    const suffix = lastEnd < searchableText.length ? "..." : "";
    snippets.push(
      normalizeSearchSnippetText(`${prefix}${searchableText.slice(start, lastEnd)}${suffix}`),
    );
  }
  if (!snippets.length) {
    const fallback = normalizeSearchSnippetText(searchableText);
    if (fallback) snippets.push(fallback);
  }
  return snippets;
}

export function rowToTaskListItem(row: TaskIndexRow): ZCodeTaskListItem {
  const item: ZCodeTaskListItem = rowToMeta(row);
  item.pinned = row.pinned === 1;
  return item;
}

export function queryTaskList(
  database: DatabaseSync,
  params: ZCodeTaskListQuery & { provider?: ZCodeProvider },
): ZCodeTaskListResult {
  const keys = normalizeWorkspaceKeys(params.workspaceScopes);
  if (!keys.length) return { items: [], total: 0, hasMore: false };
  const search = params.search?.trim().toLocaleLowerCase();
  const where = [
    "deleted = 0",
    `workspace_key IN (${keys.map(() => "?").join(", ")})`,
    params.kind === "archived" ? "archived = 1" : "archived = 0",
  ];
  const args: Array<string | number> = keys;
  if (params.provider) {
    where.push("provider = ?");
    args.push(params.provider);
  }
  if (params.kind === "pinned") where.push("pinned = 1");
  if (params.kind === "timeline") where.push("pinned = 0");
  if (params.onlyUnread) where.push("unread_at IS NOT NULL");
  if (search) {
    where.push("(LOWER(title) LIKE ? OR LOWER(searchable_text) LIKE ?)");
    const like = `%${search}%`;
    args.push(like, like);
  }
  const whereClause = where.join(" AND ");
  const limit =
    typeof params.limit === "number" && params.limit > 0 && Number.isFinite(params.limit)
      ? Math.floor(params.limit)
      : null;
  const orderBy =
    params.sortBy === "created"
      ? "created_at DESC, updated_at DESC, task_id DESC, workspace_key ASC"
      : "updated_at DESC, created_at DESC, task_id DESC, workspace_key ASC";
  // 只在确实可能有下一页时计数；分页总数与该页来自同一个读快照。
  const select =
    database.prepare(`SELECT ${TASK_META_COLUMNS}${search ? ", searchable_text" : ""} FROM tasks
   WHERE ${whereClause} ORDER BY ${orderBy}${limit === null ? "" : " LIMIT ?"}`);
  type ResultRow = TaskIndexRow & { searchable_text?: string };
  let rows: ResultRow[];
  let total: number;
  if (limit === null) {
    rows = select.all(...args) as unknown as ResultRow[];
    total = rows.length;
  } else {
    ({ rows, total } = taskIndexTransaction(database, "read", () => {
      const page = select.all(...args, limit) as unknown as ResultRow[];
      if (page.length < limit) return { rows: page, total: page.length };
      const count = database
        .prepare(`SELECT COUNT(*) AS total FROM tasks WHERE ${whereClause}`)
        .get(...args) as { total: number };
      return { rows: page, total: count.total };
    }));
  }
  const purposes = new Map<string, NonNullable<ZCodeTaskListWorkspaceScope["workspacePurpose"]>>();
  for (const scope of params.workspaceScopes)
    if (scope.workspacePurpose) purposes.set(resolveWorkspaceKey(scope), scope.workspacePurpose);
  const items = rows.map((row) => {
    const item = rowToTaskListItem(row);
    const purpose = purposes.get(row.workspace_key);
    if (purpose) item.workspacePurpose = purpose;
    if (search && row.searchable_text) {
      const snippets = buildSearchSnippets(row.searchable_text, search);
      if (snippets.length) {
        item.searchSnippet = snippets[0];
        item.searchSnippets = snippets;
      }
    }
    return item;
  });
  return { items, total, hasMore: total > items.length };
}
