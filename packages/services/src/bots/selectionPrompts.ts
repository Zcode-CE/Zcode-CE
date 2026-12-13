// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 拆出菜单与权限选项展示（Apache-2.0）。
import {
  getPermissionRequestPreview,
  getSupportedBotReplyGranularities,
  normalizeBotReplyGranularity,
  type BotConfig,
  type BotPendingPermissionOption,
  type BotProvider,
  type BotReplyGranularity,
  type BotWorkspaceRef,
  type Locale,
  type SelectionPrompt,
  type ZCodePermissionOption,
  type ZCodePermissionRequest,
} from "@zcode/shared";
import { BOT_MENU_COMMAND_ORDER } from "./commandOrder.js";
import {
  formatBotMessage as msg,
  normalizeBotMessageLocale,
  type BotMessageId,
} from "./messages.js";
import { formatBotPermissionRequestSummary } from "./replyFormatter.js";

const helpMessageByCommand = {
  help: "helpHelp",
  bind: "helpBind",
  status: "helpStatus",
  new: "helpNew",
  workspace: "helpWorkspace",
  model: "helpModel",
  mode: "helpMode",
  thoughtLevel: "helpThoughtLevel",
  reply: "helpReply",
} as const satisfies Record<(typeof BOT_MENU_COMMAND_ORDER)[number], BotMessageId>;

export function buildHelpText(
  locale: Locale | undefined,
  bot: Pick<BotConfig, "allowedCommands">,
  groupRole?: "owner" | "member",
): string {
  const lines = [msg(locale, "helpTitle")];
  if (groupRole) {
    lines.push(msg(locale, "helpGroup"));
    if (groupRole === "owner") {
      lines.push("/enable · /disable · /task · /stop · /approve · /deny · /reconnect");
      if (bot.allowedCommands.workspace !== false) lines.push("/history on|off");
    }
  }
  for (const command of BOT_MENU_COMMAND_ORDER) {
    if (groupRole && (command === "bind" || command === "reply")) continue;
    if (groupRole === "member" && command !== "help" && command !== "status") continue;
    if (command !== "help" && command !== "bind" && bot.allowedCommands[command] === false)
      continue;
    lines.push(msg(locale, helpMessageByCommand[command]));
  }
  return lines.join("\n");
}

export function formatWorkspaceOptionLabel(workspace: BotWorkspaceRef, locale?: Locale): string {
  // 按钮不展示 description，远端标识必须在 label 里。
  return workspace.workspaceIdentity
    ? `${workspace.label} ${msg(locale, "selectionRemote")}`
    : workspace.label;
}

export function prepareSelection(
  selection: SelectionPrompt,
  provider: BotProvider,
  locale?: Locale,
) {
  const display = { ...selection, cancelLabel: msg(locale, "selectionCancelOption") };
  // 微信标题已经包含当前值，纯文本列表不重复标注。
  if (provider === "weixin") {
    return { display, text: formatSelectionFallback(display, locale), structured: undefined };
  }
  if (selection.currentId) {
    const suffix = msg(locale, "selectionCurrent");
    display.options = selection.options.map((option) =>
      option.id === selection.currentId
        ? { ...option, label: `${option.label} · ${suffix}` }
        : option,
    );
  }
  return { display, text: display.title, structured: display };
}

function formatSelectionFallback(
  selection: SelectionPrompt & { cancelLabel: string },
  locale?: Locale,
): string {
  // 纯文本只显示编号；供应商的模型留在下一级展示，不展开命令或远端路径。
  const lines = selection.options.map((option, index) => {
    const description = selection.action !== "model.provider.set" && option.description;
    return `${index + 1}. ${option.label}${description ? ` ${description}` : ""}`;
  });
  if (selection.showCancel === false) {
    return `${selection.title}\n${lines.join("\n")}\n\n${msg(locale, "selectionTextHintNoCancel")}`;
  }
  return `${selection.title}\n0. ${selection.cancelLabel}\n${lines.join("\n")}\n\n${msg(locale, "selectionTextHint")}`;
}

const replyOptions: Record<
  BotReplyGranularity,
  { "zh-CN": string; "en-US": string; aliases: readonly string[] }
> = {
  assistant_changes: {
    "zh-CN": "标准回复",
    "en-US": "Standard reply",
    aliases: ["assistant", "normal", "default", "standard"],
  },
  assistant_toolcalls_changes: {
    "zh-CN": "完整回复",
    "en-US": "Full reply",
    aliases: ["full", "tool", "toolcalls"],
  },
  summary_changes: {
    "zh-CN": "摘要回复",
    "en-US": "Summary reply",
    aliases: ["summary", "latest"],
  },
  streaming_card: {
    "zh-CN": "流式卡片",
    "en-US": "Streaming card",
    aliases: ["stream", "streaming", "流式"],
  },
};

export function createReplySelection(bot: BotConfig, locale?: Locale): SelectionPrompt {
  const language = normalizeBotMessageLocale(locale);
  const currentId = normalizeBotReplyGranularity(bot.provider, bot.replyMode);
  return {
    id: `reply-${Date.now()}`,
    title: msg(locale, "replySelectTitle", { mode: replyOptions[currentId][language] }),
    currentId,
    action: "reply.set",
    options: getSupportedBotReplyGranularities(bot.provider).map((id) => ({
      id,
      label: replyOptions[id][language],
    })),
  };
}

export function resolveReplyGranularityByValue(
  value: string,
  provider: BotProvider,
): BotReplyGranularity | undefined {
  const supported = getSupportedBotReplyGranularities(provider);
  // 显式 /reply 保留数字前缀语义，与微信隐式选择的纯数字判据不同。
  const index = Number.parseInt(value, 10);
  if (Number.isFinite(index) && index > 0) return supported[index - 1];
  const normalized = value.trim().toLowerCase();
  return supported.find((id) => {
    const option = replyOptions[id];
    return (
      id === normalized ||
      option.aliases.includes(normalized) ||
      option["zh-CN"] === normalized ||
      option["en-US"].toLowerCase() === normalized
    );
  });
}

const permissionKinds = {
  allowOnce: { priority: 0, command: "approve", label: "permissionAllowOnce" },
  allowAlways: { priority: 1, command: "approve", label: "permissionAllowAlways" },
  rejectOnce: { priority: 2, command: "deny", label: "permissionRejectOnce" },
  rejectAlways: { priority: 3, command: "deny", label: "permissionRejectAlways" },
  custom: { priority: 4, command: "approve" },
} as const;

type PermissionKind = keyof typeof permissionKinds;

function permissionKind(option: ZCodePermissionOption): PermissionKind {
  const text = `${option.optionId} ${option.kind} ${option.name}`.toLowerCase();
  const isAlways =
    /\b(always|persistent|permanent|remember)\b/u.test(text) ||
    /始终|永久|记住|不再询问/u.test(text);
  if (/\b(allow|approve|accept|yes)\b/u.test(text) || /允许|同意|批准/u.test(text)) {
    return isAlways ? "allowAlways" : "allowOnce";
  }
  if (/\b(deny|reject|decline|no)\b/u.test(text) || /拒绝|不允许|否/u.test(text)) {
    return isAlways ? "rejectAlways" : "rejectOnce";
  }
  return "custom";
}

export function createPermissionSelection(
  request: ZCodePermissionRequest,
  workspacePath: string,
  locale?: Locale,
): { selection: SelectionPrompt; pendingPermissionOptions: BotPendingPermissionOption[] } {
  const preview = getPermissionRequestPreview(request);
  const ordered = request.options
    .map((option) => ({ option, kind: permissionKind(option) }))
    .sort((a, b) => permissionKinds[a.kind].priority - permissionKinds[b.kind].priority);
  const options: SelectionPrompt["options"] = [];
  const pendingPermissionOptions: BotPendingPermissionOption[] = [];
  const { requestId } = request;
  // Telegram 回调只带短序号。显示项和完整应答必须沿同一稳定顺序生成。
  for (const { option, kind } of ordered) {
    const { command } = permissionKinds[kind];
    const label = kind === "custom" ? option.name : msg(locale, permissionKinds[kind].label);
    const description =
      kind === "custom"
        ? option.kind
        : kind === "allowOnce" || kind === "rejectOnce"
          ? msg(locale, `${permissionKinds[kind].label}Description`)
          : msg(locale, `${permissionKinds[kind].label}.${preview.scope}`);
    options.push({
      id: command === "deny" ? `/deny ${requestId}` : `/approve ${requestId} ${option.optionId}`,
      label,
      description,
    });
    pendingPermissionOptions.push({
      requestId,
      optionId: option.optionId,
      command,
      label,
      response: option.response,
    });
  }
  return {
    selection: {
      id: `permission-${requestId}`,
      title: formatBotPermissionRequestSummary(request, { locale, workspacePath }, preview),
      action: "permission.respond",
      showCancel: false,
      options,
    },
    pendingPermissionOptions,
  };
}
