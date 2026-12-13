// Modified by ZCode: 对齐 zai-org/ZCode 82a618d4 (Apache-2.0) 的 0027 SQL。
// 两条语句间的换行和十个空格参与 checksum；重入守卫只用于执行，不改写冻结 SQL。
import type { DatabaseSync } from "node:sqlite";

const statements = {
  session: "alter table session add column owner_project_path text;",
  session_purge: "alter table session_purge add column owner_project_path text;",
};

export const SESSION_OWNER_PROJECT_PATH_MIGRATION_SQL =
  Object.values(statements).join("\n          ");

export function applySessionOwnerProjectPathMigration(db: DatabaseSync): void {
  const column = db.prepare("select 1 from pragma_table_info(?) where name = 'owner_project_path'");
  for (const [table, sql] of Object.entries(statements)) {
    if (!column.get(table)) db.exec(sql);
  }
}
