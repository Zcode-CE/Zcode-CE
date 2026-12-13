// Modified by ZCode: 合并 botsService.ts 的模型身份、菜单与配置选项投影（zai-org/ZCode aac47556，Apache-2.0）。
import { completeNewModelSelection, type ModelSelectionView } from "@zcode/provider";
import {
  decodeCustomModelValue,
  encodeCustomModelValue,
  ZCODE_AGENT_PROVIDER,
  type BotDraftOptions,
  type Locale,
  type ModelSelection,
  type SelectionPrompt,
  type ZCodeConfigOption,
  type ZCodeProvider,
} from "@zcode/shared";
import { resolveOptionByValue } from "./commandParser.js";
import { formatBotMessage as msg } from "./messages.js";

type ModelProvider = ModelSelectionView["providers"][number];
type ConfigCommand = "mode" | "thoughtLevel";
export type ConfigChoices = Pick<SelectionPrompt, "id" | "currentId" | "options">;

interface ModelLabelParts {
  providerId: string;
  modelId?: string;
  custom: boolean;
}

export function getNativeModelProviderId(zcodeProvider: ZCodeProvider): string {
  return `native:${zcodeProvider}`;
}

export function resolveDraftModelSelection(
  draft: BotDraftOptions,
  view: ModelSelectionView | null,
): ModelSelection | undefined {
  // 旧选择失效时不能回退至首选；查看菜单也不把首选写回草稿。
  return (draft.modelSelection ? view?.effectiveSelection : view?.preferredSelection) ?? undefined;
}

export function formatBotModelSelectionValue(
  selection: ModelSelection | undefined,
): string | undefined {
  if (!selection) return undefined;
  return selection.providerId === ZCODE_AGENT_PROVIDER
    ? selection.modelId
    : encodeCustomModelValue(selection.providerId, selection.modelId);
}

function parseLegacyModel(value: string): ModelSelection | undefined {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { providerId: value.slice(0, separator), modelId: value.slice(separator + 1) };
}

export function readModelLabelParts(value: string): ModelLabelParts | undefined {
  const decoded = decodeCustomModelValue(value);
  if (decoded?.providerId) {
    return { providerId: decoded.providerId, modelId: decoded.modelName, custom: true };
  }
  const legacy = parseLegacyModel(value);
  return legacy && { ...legacy, custom: false };
}

function providerLabel(provider: ModelProvider): string {
  return provider.providerName?.trim() || provider.providerId;
}

export function formatStatusModelLabel(
  value: string,
  parts: ModelLabelParts,
  view: ModelSelectionView | null,
): string {
  const provider = view?.providers.find(
    (item) => item.providerId === parts.providerId && item.models.length > 0,
  );
  if (!provider) return value;
  const label = providerLabel(provider);
  return parts.modelId ? `${label}/${parts.modelId}` : label;
}

function modelOptions(provider: ModelProvider): SelectionPrompt["options"] {
  return provider.models.map((model) => ({
    id: encodeCustomModelValue(provider.providerId, model.modelId),
    label: model.modelId,
  }));
}

function listModelProviderOptions(view: ModelSelectionView | null) {
  if (!view) return [];
  return view.providers
    .filter((provider) => provider.models.length > 0)
    .map((provider) => ({
      id: provider.providerId,
      label: providerLabel(provider),
      models: modelOptions(provider),
    }));
}

export function createModelProviderSelection(
  view: ModelSelectionView | null,
  currentValue: string | undefined,
  provider: ZCodeProvider,
  locale?: Locale,
): SelectionPrompt | undefined {
  const options = listModelProviderOptions(view);
  if (!options.length) return undefined;
  const parts = currentValue ? readModelLabelParts(currentValue) : undefined;
  const model =
    currentValue && parts ? formatStatusModelLabel(currentValue, parts, view) : currentValue || "-";
  // 旧的 provider/model 仅用于标题，不能据此把原生模型标成自定义供应商。
  const currentId = currentValue
    ? parts?.custom
      ? parts.providerId
      : getNativeModelProviderId(provider)
    : undefined;
  return {
    id: `model-${Date.now()}`,
    title: msg(locale, "modelProviderSelectTitle", { model }),
    currentId,
    action: "model.provider.set",
    options,
  };
}

export function resolveModelProviderChoice(
  view: ModelSelectionView | null,
  pending: (SelectionPrompt["options"][number] & { models?: SelectionPrompt["options"] }) | null,
  value: string,
): SelectionPrompt["options"] | undefined {
  // 结构化回调优先沿用菜单中的模型顺序；微信回复转换为供应商 ID 后再查当前候选。
  if (pending?.id && pending.models?.length) return pending.models;
  const providers = listModelProviderOptions(view);
  if (!pending) return resolveOptionByValue(providers, value)?.models;
  if (!pending.id) return undefined;
  return providers.find((provider) => provider.id === pending.id)?.models ?? [];
}

export function createModelSelection(
  options: SelectionPrompt["options"],
  currentValue: string | undefined,
  locale?: Locale,
): SelectionPrompt {
  return {
    id: `model-${Date.now()}`,
    title: msg(locale, "modelModelSelectTitle", { model: currentValue ?? "-" }),
    currentId: options.some((option) => option.id === currentValue) ? currentValue : undefined,
    action: "model.set",
    options,
  };
}

export function resolveModelChoice(
  view: ModelSelectionView | null,
  pendingId: string | undefined,
  value: string,
  activeProvider: ZCodeProvider | undefined,
): ModelSelection | undefined {
  if (!view) return undefined;
  const id = pendingId ?? resolveOptionByValue(view.providers.flatMap(modelOptions), value)?.id;
  if (!id) return undefined;
  const decoded = decodeCustomModelValue(id);
  let identity: ModelSelection;
  if (decoded?.modelName && (decoded.providerId || activeProvider)) {
    identity = { providerId: decoded.providerId, modelId: decoded.modelName };
  } else if (activeProvider) {
    if (decoded) return undefined;
    identity = { providerId: activeProvider, modelId: id };
  } else {
    if (!id.trim()) return undefined;
    identity = parseLegacyModel(id) ?? { providerId: ZCODE_AGENT_PROVIDER, modelId: id.trim() };
  }
  // 主动选模须在目标 Host 当前候选里重新验证，并取新模型的最高档，不继承旧 options。
  return completeNewModelSelection(view, identity);
}

function findSelectConfigOption(
  options: readonly ZCodeConfigOption[],
  configId: "model" | ConfigCommand,
): ZCodeConfigOption | undefined {
  const category = configId === "thoughtLevel" ? "thought_level" : configId;
  return options.find(
    (item) => item.type === "select" && (item.category === category || item.id === category),
  );
}

export function readConfigSelectCurrentValue(
  options: readonly ZCodeConfigOption[],
  configId: "model" | ConfigCommand,
): string | undefined {
  const current = findSelectConfigOption(options, configId)?.currentValue;
  return typeof current === "string" ? current : undefined;
}

export function draftReasoningChoices(
  selection: ModelSelection | undefined,
  view: ModelSelectionView | null,
): ConfigChoices | undefined {
  if (!selection) return undefined;
  const model = view?.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  const spec = model?.config.optionSpecs.reasoningLevel;
  if (!spec) return undefined;
  return {
    id: "thought_level",
    currentId: selection.options?.reasoningLevel ?? "",
    options: spec.values.map((value) => ({ id: value, label: value, description: undefined })),
  };
}

function modeLabel(value: string, name: string, locale?: Locale): string {
  switch (value) {
    case "default":
      return locale === "en-US" ? "Default" : "默认";
    case "yolo":
      return "Yolo";
    case "plan":
      return locale === "en-US" ? "Plan" : "计划";
    default:
      return name;
  }
}

export function taskConfigChoices(
  command: ConfigCommand,
  source: readonly ZCodeConfigOption[],
  currentId: string | undefined,
  provider: ZCodeProvider | undefined,
  locale?: Locale,
): ConfigChoices | undefined {
  const option = findSelectConfigOption(source, command);
  if (!option) return undefined;
  const localize = command === "mode" && provider === ZCODE_AGENT_PROVIDER;
  return {
    id: option.id,
    currentId,
    options: (option.options ?? []).map(({ value, name, description }) => ({
      id: value,
      label: localize ? modeLabel(value, name, locale) : name,
      description,
    })),
  };
}

export function resolveConfigChoice(
  choices: ConfigChoices | undefined,
  pending: SelectionPrompt["options"][number] | null,
  value: string,
  draft: boolean,
): string | undefined {
  if (!choices?.id) return undefined;
  if (!pending) return resolveOptionByValue(choices.options, value)?.id;
  // 草稿只接受当前模型仍支持的档位；已绑定任务由任务服务校验对应的配置项。
  if (draft && !choices.options.some((option) => option.id === pending.id)) return undefined;
  return pending.id;
}

export function createConfigSelection(
  command: ConfigCommand,
  choices: ConfigChoices,
  locale?: Locale,
): SelectionPrompt {
  const { currentId, options } = choices;
  const current = currentId
    ? (options.find((item) => item.id === currentId)?.label ?? currentId)
    : "-";
  return {
    id: `${choices.id}-${Date.now()}`,
    title:
      command === "mode"
        ? msg(locale, "modeSelectTitle", { mode: current })
        : msg(locale, "thoughtLevelSelectTitle", { level: current }),
    currentId,
    action: `${command}.set`,
    options,
  };
}
