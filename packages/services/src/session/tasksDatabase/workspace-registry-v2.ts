// 0004 的校验和已随库发布。0005 只加列，保留旧计数；枚举时按当前任务覆盖未归档数。
export const WORKSPACE_REGISTRY_ACTIVE_SESSION_COUNT_MIGRATION_SQL = `
  ALTER TABLE workspace_registry ADD COLUMN active_session_count INTEGER NOT NULL DEFAULT 0;
`;
