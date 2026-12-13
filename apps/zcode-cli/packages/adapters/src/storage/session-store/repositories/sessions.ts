// Modified by ZCode: 按 82a618d4 分列提交会话更新，保留 CE 的归档、时间和标题语义。
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  SESSION_TASK_TYPES,
  type ClaimLegacySessionWorkspaceInput,
  type CreateSessionInput,
  type FileDiff,
  type ListSessionsInput,
  type RepairLegacyRemoteSessionWorkspaceInput,
  type RepairRemoteSessionPathsInput,
  type SessionId,
  type SessionInfo,
  type SessionRevert,
  type UpdateSessionInput,
  type SessionTaskType,
  type WorkspaceId,
} from "@zcode/contracts";
import { decodeSessionRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import type { SessionRow } from "../rows.js";

const VISIBLE_SESSION = `time_deleted is null
  and not exists (select 1 from session_purge where session_id = session.id)`;

export function createSession(
  db: DatabaseSync,
  input: CreateSessionInput,
  operation: "create" | "fork" = "create",
): SessionInfo {
  const timeCreated = input.time?.created ?? Date.now();
  const timeUpdated = input.time?.updated ?? timeCreated;
  const values: SQLInputValue[] = [
    input.id,
    input.projectID,
    input.workspaceID ?? null,
    input.parentID ?? null,
    input.traceID ?? null,
    input.taskType ?? "interactive",
    input.slug,
    input.directory,
    input.path ?? null,
    input.title,
    input.titleSource ?? "first_input",
    input.titleMessageID ?? null,
    input.version,
    input.shareURL ?? null,
    encodeJson(input.permission),
    timeCreated,
    timeUpdated,
    input.titleSource || input.titleMessageID ? timeUpdated : null,
    input.ownerProjectPath ?? null,
  ];

  // 旧分叉入口也会直接调用 createSession。在同一条 SQL 中核对父行和身份；
  // 已有归属由父行决定，旧 NULL 父行只能使用本次已证明的归属，不反向回填。
  let owner = "?";
  if (
    operation === "fork" ||
    input.taskType === "fork" ||
    input.taskType === "selection_side_chat"
  ) {
    owner = `coalesce(parent.owner_project_path, ?) from session as parent
      where parent.id = ? and parent.workspace_id is ? and parent.directory = ?
        and parent.time_deleted is null`;
    values.push(input.parentID ?? null, input.workspaceID ?? null, input.directory);
  }

  // 导入重试允许刷新元数据，但同 ID 不得重新绑定项目、工作区、父行或执行目录。
  const result = db
    .prepare(`
    insert into session (
      id, project_id, workspace_id, parent_id, trace_id, task_type, slug, directory, path,
      title, title_source, title_message_id, version, share_url,
      permission, time_created, time_updated, time_title_updated, owner_project_path
    ) select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${owner}
    on conflict(id) do update set
      trace_id = coalesce(session.trace_id, excluded.trace_id),
      task_type = excluded.task_type,
      slug = excluded.slug,
      title = excluded.title,
      title_source = excluded.title_source,
      title_message_id = excluded.title_message_id,
      version = excluded.version,
      share_url = excluded.share_url,
      permission = coalesce(excluded.permission, session.permission),
      time_title_updated = excluded.time_title_updated,
      time_updated = excluded.time_updated
    where session.workspace_id is excluded.workspace_id and session.directory = excluded.directory
      and session.parent_id is excluded.parent_id and session.time_deleted is null
  `)
    .run(...values);
  if (!result.changes) throw new Error("Session ownership or deletion state conflict");
  return mustGetSession(db, input.id);
}

export async function updateSession(
  db: DatabaseSync,
  input: UpdateSessionInput,
): Promise<SessionInfo> {
  // 终态、标题和归档可从不同连接同时到达。整行读改写会把刚提交的其他列冲回旧值。
  const fields: string[] = [];
  const values: SQLInputValue[] = [];
  const set = (column: string, value: SQLInputValue | undefined) => {
    if (value === undefined) return;
    fields.push(`${column} = ?`);
    values.push(value);
  };
  set("directory", input.directory);
  set("path", input.path);
  set("title", input.title);
  set("title_source", input.titleSource);
  set("title_message_id", input.titleMessageID);
  set("share_url", input.shareURL);
  if (input.summary !== undefined) {
    set("summary_additions", input.summary?.additions ?? null);
    set("summary_deletions", input.summary?.deletions ?? null);
    set("summary_files", input.summary?.files ?? null);
    set("summary_diffs", encodeJson(input.summary?.diffs));
  }
  if (input.revert !== undefined) set("revert", encodeJson(input.revert));
  if (input.permission !== undefined) set("permission", encodeJson(input.permission));
  set("time_compacting", input.timeCompacting);
  set("time_archived", input.timeArchived);
  const now = Date.now();
  if (input.titleSource !== undefined || input.titleMessageID !== undefined) {
    set("time_title_updated", now);
  } else if (input.title !== undefined) {
    fields.push("time_title_updated = case when title <> ? then ? else time_title_updated end");
    values.push(input.title, now);
  }
  const timeUpdated = input.timeUpdated ?? now;
  if (input.lastOutcome !== undefined) {
    // 与时间水位在同一条 SQL 内判断，旧终态不能借 max(time_updated) 获得新版本。
    fields.push("last_outcome = case when time_updated <= ? then ? else last_outcome end");
    values.push(timeUpdated, input.lastOutcome);
  }
  fields.push("time_updated = max(time_updated, ?)");
  values.push(timeUpdated, input.id);
  const sources = input.title !== undefined ? input.expectedTitleSources : undefined;
  const guard = sources?.length
    ? ` and coalesce(title_source, 'first_input') in (${sources.map(() => "?").join(",")})`
    : "";
  if (sources?.length) values.push(...sources);
  db.prepare(`update session set ${fields.join(", ")} where id = ?${guard}`).run(...values);
  const session = getSession(db, input.id);
  if (!session) throw new Error(`Session not found: ${input.id}`);
  return session;
}

export function getSession(db: DatabaseSync, sessionID: SessionId): SessionInfo | null {
  const row = db.prepare("select * from session where id = ?").get(sessionID) as
    | SessionRow
    | undefined;
  return row ? decodeSessionRow(row) : null;
}

function workspaceFilter(
  values: SQLInputValue[],
  workspaceID: WorkspaceId | null | undefined,
  ownerProjectPath?: string,
): string {
  if (workspaceID === undefined && ownerProjectPath !== undefined) {
    // 本地历史可能显式保存了路径身份；不能因此匹配同目录下的任一远端身份。
    values.push(ownerProjectPath);
    return "(workspace_id is null or workspace_id = ?)";
  }
  values.push(workspaceID ?? null);
  return "workspace_id is ?";
}

export function listLegacySessionDirectories(
  db: DatabaseSync,
  workspaceID: WorkspaceId | null | undefined,
  ownerProjectPath?: string,
): string[] {
  const values: SQLInputValue[] = [];
  const scope = workspaceFilter(values, workspaceID, ownerProjectPath);
  return db
    .prepare(`select distinct directory from session
      where ${scope} and owner_project_path is null and ${VISIBLE_SESSION}`)
    .all(...values)
    .map((row) => String(row.directory));
}

export async function listSessions(
  db: DatabaseSync,
  input: ListSessionsInput = {},
): Promise<SessionInfo[]> {
  const clauses = [VISIBLE_SESSION];
  const values: SQLInputValue[] = [];

  if (input.projectID) {
    clauses.push("project_id = ?");
    values.push(input.projectID);
  }

  if (input.workspaceID !== undefined || input.ownerProjectPath !== undefined) {
    clauses.push(workspaceFilter(values, input.workspaceID, input.ownerProjectPath));
  }

  if (input.ownerProjectPath !== undefined) {
    const owner = "coalesce(owner_project_path, directory) = ?";
    values.push(input.ownerProjectPath);
    if (input.legacyDirectories?.length) {
      // 只对旧空归属生效；工作树证明集合和归属过滤都在 limit 之前应用。
      clauses.push(`(${owner} or (owner_project_path is null
        and directory in (select value from json_each(?))))`);
      values.push(JSON.stringify(input.legacyDirectories));
    } else {
      clauses.push(owner);
    }
  }

  if (input.directory) {
    clauses.push("directory = ?");
    values.push(input.directory);
  }

  if (input.path !== undefined) {
    if (input.path.length === 0) {
      clauses.push("(path is null or path = '')");
    } else {
      clauses.push("(path = ? or path like ?)");
      values.push(input.path, `${input.path}/%`);
    }
  }

  if (input.roots) {
    clauses.push("parent_id is null");
  }

  const taskTypes = normalizeSessionTaskTypes(input.taskTypes);
  if (taskTypes.length > 0) {
    clauses.push(`task_type in (${taskTypes.map(() => "?").join(", ")})`);
    values.push(...taskTypes);
  }

  if (!input.includeArchived) {
    clauses.push("time_archived is null");
  }

  const where = `where ${clauses.join(" and ")}`;
  const limitValue = input.limit && input.limit > 0 ? input.limit : undefined;
  const limit = limitValue === undefined ? "" : " limit ?";
  if (limitValue !== undefined) {
    values.push(limitValue);
  }
  const rows = db
    .prepare(`select * from session ${where} order by time_updated desc, id desc${limit}`)
    .all(...values) as unknown as SessionRow[];
  return rows.map(decodeSessionRow);
}

export function claimLegacySessionWorkspace(
  db: DatabaseSync,
  input: ClaimLegacySessionWorkspaceInput,
): number {
  const sessionIDs = [...new Set(input.sessionIDs)];
  if (sessionIDs.length === 0) return 0;
  // 3.3.6 的 SSH/WSL session 没有 workspace_id，3.4 sessions-index 又按完整
  // identity 严格查询，升级后历史任务全部不可见。这里只认 host tasks-index 给出的精确
  // taskId allowlist，并叠加实际目录和 NULL identity，不能退化成按路径批量认领。
  const result = db
    .prepare(
      `update session
       set workspace_id = ?
       where workspace_id is null and owner_project_path is null and ${VISIBLE_SESSION}
         and directory = ?
         and id in (${sessionIDs.map(() => "?").join(", ")})`,
    )
    .run(input.workspaceID, input.directory, ...sessionIDs);
  return Number(result.changes);
}

export function repairLegacyRemoteSessionWorkspace(
  db: DatabaseSync,
  input: RepairLegacyRemoteSessionWorkspaceInput,
): boolean {
  // 3.4.2 把 WSL identity 当成执行路径，生产路径还可能先被 path.resolve
  // 拼到真实 cwd 后落库。只按单 session 和完整旧目录精确迁移，禁止模糊搜索或批量认领。
  const result = db
    .prepare(
      `update session
       set project_id = ?, workspace_id = ?, directory = ?, path = ?
       where id = ? and ${VISIBLE_SESSION}
         and workspace_id is null and owner_project_path is null
         and directory = ?
         and (path is null or path = ?)`,
    )
    .run(
      input.projectID,
      input.workspaceID,
      input.workspacePath,
      input.workspacePath,
      input.sessionID,
      input.legacyWorkspaceDirectory,
      input.legacyWorkspaceDirectory,
    );
  return Number(result.changes) === 1;
}

export function repairRemoteSessionPaths(
  db: DatabaseSync,
  input: RepairRemoteSessionPathsInput,
): boolean {
  // 路径自愈曾复用全字段 updateSession，把读取快照中的标题、权限、回滚和
  // 归档状态覆盖到并发新值上。维护性迁移只能拥有路径字段，并用旧路径做 CAS。
  const result = db
    .prepare(
      `update session
       set directory = ?, path = ?, time_updated = max(time_updated, ?)
       where id = ? and ${VISIBLE_SESSION}
         and workspace_id = ?
         and directory = ?
         and ((? is null and path is null) or path = ?)`,
    )
    .run(
      input.directory,
      input.path,
      input.timeUpdated,
      input.sessionID,
      input.workspaceID,
      input.expectedDirectory,
      input.expectedPath,
      input.expectedPath,
    );
  return Number(result.changes) === 1;
}

export async function setRevert(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  },
): Promise<void> {
  await updateSession(db, {
    id: input.sessionID,
    revert: input.revert,
    summary: input.summary
      ? {
          additions: input.summary.additions,
          deletions: input.summary.deletions,
          files: input.summary.files,
          diffs: input.summary.diffs,
        }
      : undefined,
  });
}

export async function clearRevert(db: DatabaseSync, sessionID: SessionId): Promise<void> {
  await updateSession(db, {
    id: sessionID,
    revert: null,
    summary: null,
  });
}

export function touchSession(db: DatabaseSync, sessionID: SessionId, timeUpdated: number): void {
  db.prepare("update session set time_updated = max(time_updated, ?) where id = ?").run(
    timeUpdated,
    sessionID,
  );
}

function normalizeSessionTaskTypes(taskTypes: readonly SessionTaskType[] | undefined): string[] {
  if (!taskTypes || taskTypes.length === 0) return [];
  const valid = new Set<string>(SESSION_TASK_TYPES);
  return [...new Set(taskTypes.filter((taskType) => valid.has(taskType)))];
}

function mustGetSession(db: DatabaseSync, sessionID: SessionId): SessionInfo {
  const session = getSession(db, sessionID);
  if (!session) {
    throw new Error(`Session not found after write: ${sessionID}`);
  }
  return session;
}
