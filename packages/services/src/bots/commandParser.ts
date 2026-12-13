// Modified by ZCode: 收口 botsService.ts 的显式选项匹配与微信数字回复（zai-org/ZCode aac47556，Apache-2.0）。
import type { BotCommand, SelectionPrompt, ZCodeElicitationQuestion } from "@zcode/shared";

export const BOT_ELICITATION_SUBMIT_OPTION_ID = "__submit__";
const submitAliases = ["submit", "done", "完成", "提交"];

function selectionIndex(value: string): number | undefined {
  return /^[1-9]\d*$/u.test(value) ? Number.parseInt(value, 10) - 1 : undefined;
}

export function resolveOptionByValue<
  T extends { id: string; label: string } | { value: string; label: string },
>(items: readonly T[], value: string): T | null {
  const trimmed = value.trim();
  const index = selectionIndex(trimmed);
  if (index !== undefined) return items[index] ?? null;
  const normalized = trimmed.toLowerCase();
  return (
    items.find(
      (item) =>
        ("id" in item ? item.id : item.value).trim().toLowerCase() === normalized ||
        item.label.trim().toLowerCase() === normalized,
    ) ?? null
  );
}

export function parseNumberedSelection(
  selection: SelectionPrompt,
  value: string,
): BotCommand | null {
  // 隐式回复不能按标题匹配，否则普通消息可能切换任务。
  const index = selectionIndex(value.trim());
  const option = index === undefined ? undefined : selection.options[index];
  if (!option) return null;
  if (selection.action === "queue.cancel") return parseBotCommand(option.id);
  if (selection.action === "permission.respond") return { type: selection.action, value };
  return { type: selection.action, value: option.id };
}

export function resolveElicitationQuestionValue(
  question: ZCodeElicitationQuestion,
  value: string,
  options: { includeSubmit?: boolean } = {},
): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const canSubmit = question.multiSelect && options.includeSubmit !== false;
  if (canSubmit) {
    const normalized = trimmed.toLowerCase();
    if (normalized === BOT_ELICITATION_SUBMIT_OPTION_ID || submitAliases.includes(normalized)) {
      return BOT_ELICITATION_SUBMIT_OPTION_ID;
    }
  }
  const option = resolveOptionByValue(question.options, trimmed);
  if (option) return option.value;
  return canSubmit && selectionIndex(trimmed) === question.options.length
    ? BOT_ELICITATION_SUBMIT_OPTION_ID
    : trimmed;
}

export function resolveElicitationTextValues(
  question: ZCodeElicitationQuestion,
  value: string,
): string[] | null {
  // 只有菜单显示的额外序号才表示跳过，保留名为 skip/next/跳过 的合法答案。
  if (!question.multiSelect && selectionIndex(value) === question.options.length) return null;
  const resolve = (item: string) =>
    resolveElicitationQuestionValue(question, item, { includeSubmit: false });
  if (!question.multiSelect) return [resolve(value)];
  return value
    .split(/[,\n，、]/u)
    .map((item) => item.trim())
    .filter(Boolean)
    .map(resolve);
}

function splitCommand(text: string): { name: string; rest: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) {
    return null;
  }
  const body = trimmed.slice(1);
  const firstSpace = body.search(/\s/u);
  if (firstSpace === -1) {
    return { name: body.toLowerCase(), rest: "" };
  }
  return {
    name: body.slice(0, firstSpace).toLowerCase(),
    rest: body.slice(firstSpace + 1).trim(),
  };
}

export function parseBotCommand(text: string): BotCommand {
  const parsed = splitCommand(text);
  if (!parsed) {
    return text.trim() === "0" ? { type: "selection.cancel" } : { type: "message", text };
  }

  const { name, rest } = parsed;
  switch (name) {
    case "bind":
      return rest ? { type: "bind", code: rest } : { type: "unknown", name, raw: text };
    case "help":
    case "帮助":
      return { type: "help" };
    case "cancel":
    case "取消":
      return { type: "selection.cancel" };
    case "status":
    case "状态":
      return { type: "status" };
    case "new":
    case "clear":
    case "新建":
      return { type: "new" };
    case "reconnect":
    case "重连":
      return { type: "reconnect" };
    case "workspace":
    case "project":
    case "项目":
      return rest ? { type: "workspace.set", value: rest } : { type: "workspace.list" };
    case "model":
    case "模型":
      if (!rest) {
        return { type: "model.list" };
      }
      if (rest.startsWith("provider ")) {
        return { type: "model.provider.set", value: rest.slice("provider ".length).trim() };
      }
      if (rest.startsWith("model ")) {
        return { type: "model.set", value: rest.slice("model ".length).trim() };
      }
      return { type: "model.set", value: rest };
    case "mode":
    case "模式":
      return rest ? { type: "mode.set", value: rest } : { type: "mode.list" };
    case "thoughtlevel":
    case "thought_level":
    case "thought-level":
    case "think":
    case "思考":
      return rest ? { type: "thoughtLevel.set", value: rest } : { type: "thoughtLevel.list" };
    case "task":
      return rest ? { type: "task.set", value: rest } : { type: "task.list" };
    case "reply":
    case "回复":
      return rest ? { type: "reply.set", value: rest } : { type: "reply.list" };
    case "stop":
    case "停止":
      return { type: "stop" };
    case "permission":
      return rest
        ? { type: "permission.respond", value: rest }
        : { type: "unknown", name, raw: text };
    case "elicitation":
    case "answer":
    case "回答":
      if (!rest) {
        return { type: "unknown", name, raw: text };
      }
      if (submitAliases.includes(rest.toLowerCase())) {
        return { type: "elicitation.submit" };
      }
      return { type: "elicitation.respond", value: rest };
    case "approve": {
      const [requestId, optionId] = rest.split(/\s+/u);
      return requestId && optionId
        ? { type: "approve", requestId, optionId }
        : { type: "unknown", name, raw: text };
    }
    case "deny":
      return rest ? { type: "deny", requestId: rest } : { type: "unknown", name, raw: text };
    default:
      return { type: "unknown", name, raw: text };
  }
}
