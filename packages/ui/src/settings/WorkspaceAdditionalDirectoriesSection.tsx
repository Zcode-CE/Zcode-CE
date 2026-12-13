import { FolderPlus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_WORKSPACE_ADDITIONAL_DIRECTORIES,
  WORKSPACE_DISPLAY_NAME_MAX_LENGTH,
  resolveWorkspaceProjectView,
  resolveWorkspaceRegistryKey,
  buildWorkspaceAdditionalDirectoriesPatch,
  buildWorkspaceDisplayNamePatch,
  normalizeWorkspaceDisplayName,
  type WorkspaceRegistryEntry,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useWorkspaceRegistry } from "@/hooks/useWorkspaceRegistry.js";
import { useServices } from "@/hooks/useServices.js";
import { formatRemoteWorkspaceTargetSubtitle } from "@/lib/remoteWorkspaceHistory.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceReadOnly } from "@/store/tabStore.js";
import { resolveLocalWorkspaceAvailability } from "@/root/openWorkspaceFolderEntry.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

interface WorkspaceOption {
  key: string;
  label: string;
  remote: boolean;
}

export function buildWorkspaceOptions(params: {
  entries: readonly WorkspaceRegistryEntry[];
  hiddenKeys: readonly string[];
  activeKey: string | null;
  activePath: string | null;
}): WorkspaceOption[] {
  const options: WorkspaceOption[] = [];
  const seen = new Set<string>();
  for (const entry of params.entries) {
    if (seen.has(entry.workspaceKey)) continue;
    seen.add(entry.workspaceKey);
    options.push({
      key: entry.workspaceKey,
      label: entry.workspacePath,
      remote:
        Boolean(entry.workspaceIdentity?.trim()) || entry.workspaceKey !== entry.workspacePath,
    });
  }
  // 注册表拉不到（旧 Host / 测试 double）时至少让当前工作区可配置：那是用户此刻正在看的项目。
  if (
    params.activeKey &&
    params.activePath &&
    !seen.has(params.activeKey) &&
    !params.hiddenKeys.includes(params.activeKey)
  ) {
    options.unshift({
      key: params.activeKey,
      label: params.activePath,
      remote: params.activeKey !== params.activePath,
    });
  }
  return options;
}

export function resolveDirectoryTarget(
  options: readonly WorkspaceOption[],
  explicitKey: string | null,
  activeKey: string | null,
) {
  // 枚举刷新可能移除选中的工作区，不能把旧表单指向列表第一项或将 identity 当作主根。
  return options.find((option) => option.key === (explicitKey ?? activeKey)) ?? null;
}

interface DirectorySectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
}

export function WorkspaceAdditionalDirectoriesSection({
  workspacePath,
  workspaceIdentity,
}: DirectorySectionProps) {
  const { intl } = useZCodeIntl();
  const platform = usePlatform();
  const { settings, update } = useSettings();
  const registry = useWorkspaceRegistry();
  const [explicitKey, setExplicitKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingName, setSavingName] = useState(false);

  const activeKey = workspacePath
    ? resolveWorkspaceRegistryKey({ workspacePath, workspaceIdentity })
    : null;
  const options = useMemo(
    () =>
      buildWorkspaceOptions({
        entries: registry.entries,
        hiddenKeys: registry.hiddenKeys,
        activeKey,
        activePath: workspacePath ?? null,
      }),
    [activeKey, registry.entries, registry.hiddenKeys, workspacePath],
  );
  const targetOption = resolveDirectoryTarget(options, explicitKey, activeKey);
  const targetKey = targetOption?.key;
  const targetPath = targetOption?.label;
  const remote = targetOption?.remote;
  const { fileService } = useServices();
  const remoteHistory = useTabStore((state) => state.remoteWorkspaceSessions);
  const readOnly = useTabStore((state) =>
    Boolean(targetPath && isWorkspaceReadOnly(state, targetPath, targetKey)),
  );
  const [unavailablePath, setUnavailablePath] = useState<string>();
  const pickerTarget = useRef<string | null>(null);
  useEffect(() => {
    pickerTarget.current = targetKey ?? null;
    return () => {
      pickerTarget.current = null;
    };
  }, [targetKey]);
  useEffect(() => {
    if (!targetPath || remote || readOnly) return;
    let cancelled = false;
    void resolveLocalWorkspaceAvailability(fileService.stat, targetPath).then((status) => {
      if (!cancelled) setUnavailablePath(status === "available" ? undefined : targetPath);
    });
    return () => {
      cancelled = true;
    };
  }, [fileService, readOnly, remote, targetPath]);

  const projectView = targetOption
    ? resolveWorkspaceProjectView({
        workspaceKey: targetOption.key,
        workspacePath: targetOption.label,
        additionalRoots: settings?.workspaceAdditionalDirectories?.[targetOption.key],
        displayNames: settings?.workspaceDisplayNames,
      })
    : null;
  const directories = projectView?.additionalRoots ?? [];
  const settingsReady = settings !== null;
  const atLimit = directories.length >= MAX_WORKSPACE_ADDITIONAL_DIRECTORIES;
  const canEdit = settingsReady && !saving && Boolean(targetOption);
  const canAdd = canEdit && !remote && !atLimit;
  const displayName = targetKey ? (settings?.workspaceDisplayNames?.[targetKey] ?? "") : "";

  const handleSaveDisplayName = useCallback(
    async (rawName: string) => {
      if (!targetKey) return;
      const normalized = normalizeWorkspaceDisplayName(rawName) ?? "";
      if (normalized === displayName) return;
      setSavingName(true);
      try {
        await update({
          workspaceDisplayNames: buildWorkspaceDisplayNamePatch(targetKey, normalized),
        });
      } catch (error) {
        logger.warn("[WorkspaceAdditionalDirectoriesSection] 保存展示名失败", {
          workspaceKey: targetKey,
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.saveFailed" }));
      } finally {
        setSavingName(false);
      }
    },
    [displayName, intl, targetKey, update],
  );

  const save = useCallback(
    async (nextDirectories: readonly string[]) => {
      if (!targetKey) return;
      setSaving(true);
      try {
        // 只提交被改的键：服务端按键合并，两个客户端同时编辑不同工作区不会互相覆盖。
        await update({
          workspaceAdditionalDirectories: buildWorkspaceAdditionalDirectoriesPatch(
            targetKey,
            nextDirectories,
          ),
        });
        toast(intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.saved" }));
      } catch (error) {
        logger.warn("[WorkspaceAdditionalDirectoriesSection] 保存附加目录失败", {
          workspaceKey: targetKey,
          error: error instanceof Error ? error.message : String(error),
        });
        toast(intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.saveFailed" }));
      } finally {
        setSaving(false);
      }
    },
    [intl, targetKey, update],
  );

  const handleAdd = useCallback(async () => {
    if (!canAdd || !targetOption) return;
    setSaving(true);
    try {
      const picked = platform.selectDirectories
        ? await platform.selectDirectories()
        : [await platform.selectDirectory()];
      if (pickerTarget.current !== targetOption.key) return;
      const next = new Set(directories);
      for (const candidate of picked) {
        const path = candidate?.trim();
        if (path && path !== targetOption.label) next.add(path);
      }
      if (next.size === directories.length) return;
      if (next.size > MAX_WORKSPACE_ADDITIONAL_DIRECTORIES) {
        toast(
          intl.formatMessage(
            { id: "settings.workspaceAdditionalDirectories.limitReached" },
            { count: MAX_WORKSPACE_ADDITIONAL_DIRECTORIES },
          ),
        );
        return;
      }
      await save([...next]);
    } catch (error) {
      logger.warn("[WorkspaceAdditionalDirectoriesSection] 选择附加目录失败", { error });
      toast(intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.saveFailed" }));
    } finally {
      setSaving(false);
    }
  }, [canAdd, directories, intl, platform, save, targetOption]);

  const handleRemove = (directory: string) =>
    save(directories.filter((candidate) => candidate !== directory));

  if (options.length === 0) {
    return (
      <p className="text-ui-base leading-6 text-foreground-subtle">
        {intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.noWorkspace" })}
      </p>
    );
  }

  const workspaceLabel = intl.formatMessage({
    id: "settings.workspaceAdditionalDirectories.workspaceLabel",
  });
  const selector = (
    <SettingsGroupCard>
      <SettingsRow
        controlLayout="stacked"
        label={workspaceLabel}
        description={intl.formatMessage({
          id: "settings.workspaceAdditionalDirectories.effectHint",
        })}
        control={
          <Select
            value={targetKey ?? ""}
            onValueChange={setExplicitKey}
            disabled={saving || savingName}
          >
            <SelectTrigger
              size="lg"
              className="w-full min-w-0 justify-between"
              aria-label={workspaceLabel}
            >
              <SelectValue placeholder={workspaceLabel} />
            </SelectTrigger>
            <SelectContent>
              {options.map((option) => {
                const target = option.remote
                  ? remoteHistory.find((entry) => entry.workspaceIdentity === option.key)?.target
                  : undefined;
                return (
                  <SelectItem key={option.key} value={option.key}>
                    {target
                      ? `${option.label} · ${formatRemoteWorkspaceTargetSubtitle(target)}`
                      : option.remote
                        ? intl.formatMessage(
                            { id: "settings.workspaceAdditionalDirectories.remoteOption" },
                            { path: option.label },
                          )
                        : option.label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        }
      />
    </SettingsGroupCard>
  );
  if (!targetOption || !projectView) return selector;

  return (
    <div className="space-y-3">
      <div className="text-ui-base font-medium text-foreground-subtle">
        {intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.description" })}
      </div>
      {selector}
      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({
            id: "settings.workspaceAdditionalDirectories.primaryRootLabel",
          })}
          description={intl.formatMessage({
            id: "settings.workspaceAdditionalDirectories.primaryRootDescription",
          })}
          control={
            <div className="min-w-0">
              <span className="break-all font-mono text-ui-sm text-foreground-subtle">
                {projectView.primaryRoot}
              </span>
              {!remote && (readOnly || unavailablePath === targetPath) ? (
                <p role="status" className="text-ui-sm text-warning">
                  {intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" })}
                </p>
              ) : null}
            </div>
          }
        />
      </SettingsGroupCard>

      <SettingsGroupCard>
        <SettingsRow
          label={intl.formatMessage({
            id: "settings.workspaceAdditionalDirectories.displayNameLabel",
          })}
          description={intl.formatMessage({
            id: "settings.workspaceAdditionalDirectories.displayNameDescription",
          })}
          control={
            <Input
              key={`${targetKey}:${displayName}`}
              defaultValue={displayName}
              placeholder={projectView.displayName}
              disabled={!settingsReady || savingName}
              maxLength={WORKSPACE_DISPLAY_NAME_MAX_LENGTH}
              onBlur={(event) => void handleSaveDisplayName(event.currentTarget.value)}
              aria-label={intl.formatMessage({
                id: "settings.workspaceAdditionalDirectories.displayNameLabel",
              })}
            />
          }
        />
      </SettingsGroupCard>

      <SettingsGroupCard>
        <SettingsRow
          controlLayout="stacked"
          label={intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.title" })}
          control={
            <div className="flex w-full flex-col gap-3">
              {directories.length === 0 ? (
                <p className="text-ui-base leading-6 text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.empty" })}
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {directories.map((directory) => (
                    <li
                      key={directory}
                      className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
                    >
                      <span className="min-w-0 truncate font-mono text-ui-base text-foreground">
                        {directory}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!canEdit}
                        aria-label={intl.formatMessage(
                          { id: "settings.workspaceAdditionalDirectories.removeLabel" },
                          { path: directory },
                        )}
                        onClick={() => void handleRemove(directory)}
                      >
                        <Trash2 className="size-4" />
                        {intl.formatMessage({
                          id: "settings.workspaceAdditionalDirectories.remove",
                        })}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" disabled={!canAdd} onClick={() => void handleAdd()}>
                  <FolderPlus className="size-4" />
                  {intl.formatMessage({ id: "settings.workspaceAdditionalDirectories.add" })}
                </Button>
                {targetOption?.remote ? (
                  <span className="text-ui-base text-foreground-subtle">
                    {intl.formatMessage({
                      id: "settings.workspaceAdditionalDirectories.remoteUnsupported",
                    })}
                  </span>
                ) : atLimit ? (
                  <span className="text-ui-base text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "settings.workspaceAdditionalDirectories.limitReached" },
                      { count: MAX_WORKSPACE_ADDITIONAL_DIRECTORIES },
                    )}
                  </span>
                ) : null}
              </div>
            </div>
          }
        />
      </SettingsGroupCard>
    </div>
  );
}
