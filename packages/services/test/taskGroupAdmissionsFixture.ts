// Modified by ZCode: 复用 zai-org/ZCode 82a618d4 (Apache-2.0) packages/services/src/task-groups/migration-v6.ts
// 的冻结 SQL，在临时任务库重现官方 v3.17.1 的账本和独立表；不调用 CE 的兼容判断。
import type { DatabaseSync } from "node:sqlite";

export const admissionsId = "0006_task_group_admissions";
export const admissionsChecksum =
  "0af559d04bb3f1a1dab12d6533d59292d232b09ea3ef3ef6ca3c9373bd663019";

export function installOfficialTaskGroupAdmissions(db: DatabaseSync) {
  db.exec(`
CREATE TABLE IF NOT EXISTS task_group_admissions (
  workspace_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  system_kind TEXT,
  user_organized INTEGER NOT NULL DEFAULT 0,
  creation_id TEXT,
  PRIMARY KEY (workspace_key, task_id)
);`);
  db.prepare(
    "INSERT INTO tasks_schema_migration (id, checksum, time_applied) VALUES (?, ?, 1)",
  ).run(admissionsId, admissionsChecksum);
}
