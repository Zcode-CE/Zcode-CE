import type { EditorState } from "lexical";
import { logger } from "@/logger.js";
import type { V4ComposerDraft } from "./composerDraftStore.js";

/** 必须与正文取自同一次 Lexical 提交。延后读取 editor ref 时可能已切到另一作用域或卸载。 */
export function captureComposerContent(
  text: string,
  state: EditorState | undefined,
): Pick<V4ComposerDraft, "text" | "editorStateJson"> {
  if (state && text.trim()) {
    try {
      return { text, editorStateJson: JSON.stringify(state.toJSON()) };
    } catch (error) {
      logger.warn(`[v4-composer] 草稿 editorState 序列化失败: ${String(error)}`);
    }
  }
  return { text };
}
