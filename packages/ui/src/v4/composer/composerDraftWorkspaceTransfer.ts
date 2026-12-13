import {
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
} from "./composerDraftStore.js";

/** 显式解绑项目时交接新任务。不能依赖旧 Composer 留在树上来消费请求，
 * 否则重挂载会漏交接，遗留的全局请求还会误伤下一次普通切换。 */
export function requestV4ComposerDraftWorkspaceTransfer(request: {
  sourceWorkspacePath: string;
  sourceWorkspaceIdentity?: string;
  targetWorkspacePath: string;
  targetWorkspaceIdentity?: string;
}): void {
  const {
    sourceWorkspacePath,
    sourceWorkspaceIdentity,
    targetWorkspacePath,
    targetWorkspaceIdentity,
  } = request;
  const source = readV4ComposerDraft(
    sourceWorkspacePath,
    sourceWorkspaceIdentity,
    V4_DRAFT_SCOPE_ROOT,
  );
  if (!source?.text) return;
  const target = readV4ComposerDraft(
    targetWorkspacePath,
    targetWorkspaceIdentity,
    V4_DRAFT_SCOPE_ROOT,
  );
  // 目标已有未发送正文时保留双方原稿，不能用源工作区的模型或 editor JSON 覆盖它。
  if (target?.text) return;
  persistV4ComposerDraft(targetWorkspacePath, targetWorkspaceIdentity, V4_DRAFT_SCOPE_ROOT, source);
}
