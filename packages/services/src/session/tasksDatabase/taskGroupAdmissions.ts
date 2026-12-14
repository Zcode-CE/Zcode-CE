// Modified by ZCode: 依据 zai-org/ZCode 82a618d4 (Apache-2.0) packages/services/src/task-groups/
// migration-v6.ts 和 repository.ts 适配已有的登记表；CE 不执行该迁移，也不生成官方创建回执。
import type { DatabaseSync } from "node:sqlite";

export const TASK_GROUP_ADMISSIONS_ID = "0006_task_group_admissions";
// 官方迁移 runner 以 JSON.stringify([冻结 SQL]) 计算 SHA-256，不是 sqlite_schema.sql 的哈希。
const checksum = "0af559d04bb3f1a1dab12d6533d59292d232b09ea3ef3ef6ca3c9373bd663019";

// SQLite 保存建表 SQL 时去掉 IF NOT EXISTS。只忽略空白和大小写，连同列顺序、约束、
// 复合主键及附加触发器一起核验，防止有相同列名的另一套表把整理操作写进其他数据。
const expected =
  "create table task_group_admissions(workspace_key text not null,task_id text not null," +
  "system_kind text,user_organized integer not null default 0,creation_id text," +
  "primary key(workspace_key,task_id))";

export function assertTaskGroupAdmissions(db: DatabaseSync, appliedChecksum: unknown): void {
  const sql = db
    .prepare(`SELECT sql FROM sqlite_schema
    WHERE name='task_group_admissions' AND type='table'
    AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE tbl_name='task_group_admissions'
      AND type <> 'table' AND sql IS NOT NULL)`)
    .get()?.sql;
  if (
    appliedChecksum !== checksum ||
    typeof sql !== "string" ||
    sql
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/\s*([(),])\s*/g, "$1") !== expected
  ) {
    throw Object.assign(
      new Error(`Task database migration mismatch: ${TASK_GROUP_ADMISSIONS_ID}`),
      {
        kind: "checksum_mismatch",
        migrationId: TASK_GROUP_ADMISSIONS_ID,
      },
    );
  }
}

export function hasTaskGroupAdmissions(db: DatabaseSync): boolean {
  // 不能只看表名：没有这条官方迁移时，CE 不应读写用户库中的同名表。
  const row = db
    .prepare("SELECT checksum FROM tasks_schema_migration WHERE id=?")
    .get(TASK_GROUP_ADMISSIONS_ID);
  if (!row) return false;
  assertTaskGroupAdmissions(db, row.checksum);
  return true;
}

// 用户移动、取消分组和删除都是明确的整理；迟到的创建回包或系统标签不能覆盖这次决定。
export function prepareMarkTaskOrganized(db: DatabaseSync) {
  if (!hasTaskGroupAdmissions(db)) return;
  return db.prepare(`INSERT INTO task_group_admissions(workspace_key,task_id,user_organized) VALUES(?,?,1)
    ON CONFLICT(workspace_key,task_id) DO UPDATE SET user_organized=1 WHERE user_organized=0`);
}

export function prepareSystemAdmission(db: DatabaseSync) {
  if (!hasTaskGroupAdmissions(db)) return null;
  // 混用旧 CE 时，已有分组或显式顶层序可能早于登记，按用户整理保留。已确认过的系统
  // 类型不重入；首次迟到的标记只更新 system_kind，不清理回执或改写用户整理状态。
  return db.prepare(`INSERT INTO task_group_admissions(workspace_key,task_id,system_kind,user_organized)
    VALUES (@key, @taskId, @kind,
      EXISTS (SELECT 1 FROM task_group_members WHERE workspace_key=@key AND task_id=@taskId)
      OR EXISTS (SELECT 1 FROM task_group_view_node_orders WHERE node_type='task' AND node_key=json_array(@key,@taskId)))
    ON CONFLICT(workspace_key,task_id) DO UPDATE SET system_kind=excluded.system_kind
      WHERE system_kind IS NULL
    RETURNING user_organized, creation_id,
      EXISTS (SELECT 1 FROM task_group_members WHERE workspace_key=@key AND task_id=@taskId) AS grouped`);
}
