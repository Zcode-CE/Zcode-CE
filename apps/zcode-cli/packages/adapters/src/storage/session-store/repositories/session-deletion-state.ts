import type { DatabaseSync } from "node:sqlite";
import type { SessionDeletionState, SessionId, WorkspaceId } from "@zcode/contracts";

interface DeletionStateRow {
  status: SessionDeletionState["status"];
  directory: string;
  owner_project_path: string | null;
  workspace_id: string | null;
  time_archived: number | null;
  time_updated: number | null;
  busy: number | null;
}

/** 单条 SELECT 固定同一快照；不能先读会话，再用稍后出现的凭据认领其归属。 */
export function getSessionDeletionState(
  db: DatabaseSync,
  sessionID: SessionId,
  options?: { skipActivity?: boolean },
): SessionDeletionState | null {
  // 旧凭据的身份或归属可能为 NULL。按凭据是否存在选整组字段，而非逐列 coalesce。
  // 本进程可能只保留了空闲的暖实例，是否繁忙另由运行时判断。
  const row = db
    .prepare(`
    select case when p.session_id is not null then p.state
                when s.time_deleted is not null then 'softDeleted' else 'present' end as status,
           case when p.session_id is not null then p.workspace_path else s.directory end as directory,
           case when p.session_id is not null then p.workspace_identity else s.workspace_id end as workspace_id,
           case when p.session_id is not null then p.owner_project_path else s.owner_project_path end as owner_project_path,
           s.time_archived, s.time_updated,
           case when ? then null else
            (exists(select 1 from session_runtime_presence where session_id = target.id and process_id <> ?)
            or exists(select 1 from session_input where session_id = target.id and status = 'admitted')
            or exists(select 1 from session_target where session_id = target.id and active_input_id is not null)
            or exists(select 1 from turn_usage where session_id = target.id and status = 'running')
            or exists(select 1 from tool_usage where session_id = target.id and status = 'running')
            or exists(select 1 from model_usage where session_id = target.id and status = 'running')
            or exists(select 1 from dwf_run where parent_session_id = target.id and status in ('running', 'pending'))
            or exists(select 1 from workflow_run where parent_session_id = target.id and status in ('running', 'pending'))
            ) end as busy
    from (select ? as id) as target
    left join session s on s.id = target.id
    left join session_purge p on p.session_id = target.id
    where p.session_id is not null or s.id is not null
  `)
    .get(options?.skipActivity ? 1 : 0, process.pid, sessionID) as DeletionStateRow | undefined;
  if (!row) return null;
  return {
    status: row.status,
    directory: row.directory,
    workspaceID: (row.workspace_id ?? undefined) as WorkspaceId | undefined,
    ownerProjectPath: row.owner_project_path ?? undefined,
    archived: row.time_archived !== null,
    updatedAt: row.time_updated ?? undefined,
    busy: row.busy === null ? "unchecked" : row.busy === 1,
  };
}
