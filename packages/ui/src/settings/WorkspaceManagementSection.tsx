/* eslint-disable max-lines -- 列表 / 排序 / 展示名 / 移除与清理确认集中在同一分区：拆开会让
   "这次删什么、删了会怎样" 的判定散到多个文件，而这正是本页最不能含糊的部分。 */
import { useCallback, useMemo, useRef, useState } from "react";
import { Clock, EyeOff, Folder, Loader2, Pencil, Trash2 } from "lucide-react";
import {
  testId,
  buildWorkspaceDisplayNamePatch,
  normalizeWorkspaceDisplayName,
  resolveWorkspaceProjectView,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useWorkspaceRegistry } from "@/hooks/useWorkspaceRegistry.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  persistWorkspaceManagementSortBy,
  readWorkspaceManagementSortBy,
  sortWorkspaceRegistryEntries,
  type WorkspaceManagementSortBy,
} from "@/lib/workspaceManagementPreferences.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function WorkspaceManagementSection() {
  const { intl, locale } = useZCodeIntl();
  const registry = useWorkspaceRegistry();
  const { settings, update } = useSettings();
  const [sortBy, setSortBy] = useState<WorkspaceManagementSortBy>(() =>
    readWorkspaceManagementSortBy(),
  );
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const { workspaceMaintenanceService } = useBaseWorkspaceServices();
  type Target = { workspacePath: string; workspaceIdentity?: string };
  type PendingAction = {
    kind: "remove" | "purge";
    target: Target;
    workspaceKey: string;
    displayName: string;
    measure:
      | Awaited<ReturnType<NonNullable<typeof workspaceMaintenanceService>["measureWorkspace"]>>
      | "failed"
      | null;
  };
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [confirmName, setConfirmName] = useState("");
  const [busy, setBusy] = useState(false);
  const sortTrigger = useRef<HTMLButtonElement>(null);
  const actionTrigger = useRef<HTMLButtonElement | null>(null);
  // Radix 在退场动画结束前保留内容，不能把刚取消的清理画成空名称的“移除”。
  const lastAction = useRef<PendingAction | null>(null);
  if (pending) lastAction.current = pending;
  const displayed = pending ?? lastAction.current;
  const measure = displayed?.measure;
  const keptItems = useMemo(() => {
    if (!measure || measure === "failed" || !measure.skipped.length) return "";
    const names = measure.skipped.map(({ id }) =>
      intl.formatMessage({ id: `settings.workspaceManagement.skipped.${id}` }),
    );
    return locale === "zh-CN" ? names.join("、") : new Intl.ListFormat(locale).format(names);
  }, [intl, locale, measure]);

  const displayNames = settings?.workspaceDisplayNames;
  const rows = useMemo(() => {
    const projected = registry.entries.map((entry) => {
      const view = resolveWorkspaceProjectView({
        workspaceKey: entry.workspaceKey,
        workspacePath: entry.workspacePath,
        additionalRoots: [],
        displayNames,
      });
      return { entry, displayName: view.displayName };
    });
    return sortWorkspaceRegistryEntries(projected, sortBy, (row) => ({
      key: row.entry.workspaceKey,
      label: row.displayName,
      lastActivityAt: row.entry.lastActivityAt,
      sessionCount: row.entry.activeSessionCount ?? row.entry.sessionCount,
    }));
  }, [displayNames, registry.entries, sortBy]);

  const handleSortChange = useCallback((value: string) => {
    if (value !== "lastActivity" && value !== "name" && value !== "sessions") return;
    setSortBy(value);
    persistWorkspaceManagementSortBy(value);
  }, []);

  const startEdit = useCallback((workspaceKey: string, current: string) => {
    setEditingKey(workspaceKey);
    setDraftName(current);
  }, []);

  const commitEdit = useCallback(async () => {
    if (!editingKey) return;
    const workspaceKey = editingKey;
    const nextName = normalizeWorkspaceDisplayName(draftName) ?? "";
    setSavingKey(workspaceKey);
    try {
      // 只提交被改的键：服务端按键合并，两个客户端同时改不同工作区不会互相覆盖。
      await update({
        workspaceDisplayNames: buildWorkspaceDisplayNamePatch(workspaceKey, nextName),
      });
      setEditingKey(null);
      toast(intl.formatMessage({ id: "settings.workspaceManagement.nameSaved" }));
    } catch (error) {
      logger.warn("[WorkspaceManagementSection] 保存展示名失败", {
        workspaceKey,
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "settings.workspaceManagement.nameSaveFailed" }));
    } finally {
      setSavingKey(null);
    }
  }, [draftName, editingKey, intl, update]);

  function startAction(
    kind: PendingAction["kind"],
    entry: Target & { workspaceKey: string },
    displayName: string,
    trigger?: HTMLButtonElement,
  ) {
    if (!workspaceMaintenanceService) return;
    if (trigger) actionTrigger.current = trigger;
    const { workspaceKey, workspacePath, workspaceIdentity } = entry;
    const target = { workspacePath, workspaceIdentity };
    const action: PendingAction = { kind, target, workspaceKey, displayName, measure: null };
    setConfirmName("");
    setPending(action);
    if (kind === "remove") return;

    // 取消后可能重开同一目录。按本次确认对象而非路径接收统计，旧结果不能解锁新确认。
    const settle = (measure: PendingAction["measure"]) =>
      setPending((current) => (current === action ? { ...action, measure } : current));
    void workspaceMaintenanceService.measureWorkspace(target).then(
      (measure) => settle(measure.workspaceKey === workspaceKey ? measure : "failed"),
      (error: unknown) => {
        logger.warn("[WorkspaceManagementSection] 统计工作区数据失败", { workspaceKey, error });
        settle("failed");
      },
    );
  }

  const submitDisabled =
    !pending ||
    !workspaceMaintenanceService ||
    busy ||
    (pending.kind === "purge" &&
      (!pending.measure ||
        pending.measure === "failed" ||
        pending.measure.running ||
        confirmName.trim() !== pending.displayName));

  async function submitPending() {
    if (submitDisabled) return;
    const { target } = pending;
    setBusy(true);
    try {
      if (pending.kind === "remove") {
        await workspaceMaintenanceService.removeWorkspaceFromList(target);
        toast(intl.formatMessage({ id: "settings.workspaceManagement.removed" }));
      } else {
        const result = await workspaceMaintenanceService.purgeWorkspace(target);
        toast(
          intl.formatMessage({
            id: result.completed
              ? "settings.workspaceManagement.purged"
              : "settings.workspaceManagement.purgeIncomplete",
          }),
        );
        if (!result.completed) {
          registry.reload();
          startAction(
            "purge",
            { ...target, workspaceKey: pending.workspaceKey },
            pending.displayName,
          );
          return;
        }
      }
      actionTrigger.current = null;
      registry.reload();
      setPending(null);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (pending.kind === "purge") {
        startAction(
          "purge",
          { ...target, workspaceKey: pending.workspaceKey },
          pending.displayName,
        );
      }
      logger.warn("[WorkspaceManagementSection] 工作区清理失败", {
        workspaceKey: pending.workspaceKey,
        kind: pending.kind,
        reason,
      });
      toast(
        intl.formatMessage({
          id:
            reason === "workspace_running"
              ? "settings.workspaceManagement.blockedRunning"
              : reason === "workspace_purge_in_progress"
                ? "settings.workspaceManagement.blockedConcurrent"
                : "settings.workspaceManagement.actionFailed",
        }),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsGroupCard>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <p className="min-w-0 flex-[1_1_15rem] text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "settings.workspaceManagement.description" })}
        </p>
        <Select value={sortBy} onValueChange={handleSortChange}>
          <SelectTrigger
            ref={sortTrigger}
            aria-label={intl.formatMessage({ id: "workspaceSidebar.sortBy" })}
            className="h-8 w-36 shrink-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="lastActivity">
              {intl.formatMessage({ id: "settings.workspaceManagement.sort.lastActivity" })}
            </SelectItem>
            <SelectItem value="name">
              {intl.formatMessage({ id: "settings.workspaceManagement.sort.name" })}
            </SelectItem>
            <SelectItem value="sessions">
              {intl.formatMessage({ id: "settings.workspaceManagement.sort.sessions" })}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      {registry.status === "loading" ? (
        <div className="flex items-center gap-2 px-4 py-6 text-ui-base text-foreground-subtle">
          <Loader2 className="size-4 animate-spin" />
          {intl.formatMessage({ id: "settings.workspaceManagement.loading" })}
        </div>
      ) : registry.status === "unavailable" ? (
        <div className="px-4 py-6 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.workspaceManagement.loadFailed" })}
          <Button variant="ghost" onClick={registry.reload}>
            {intl.formatMessage({ id: "common.retry" })}
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className="px-4 py-6 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "settings.workspaceManagement.empty" })}
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {rows.map(({ entry, displayName }) => {
            const editing = editingKey === entry.workspaceKey;
            const saving = savingKey === entry.workspaceKey;
            return (
              <li
                key={entry.workspaceKey}
                className="flex items-center gap-3 px-4 py-3"
                data-workspace-key={entry.workspaceKey}
              >
                <Folder className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  {editing ? (
                    <Input
                      autoFocus
                      value={draftName}
                      disabled={saving}
                      aria-label={intl.formatMessage({
                        id: "settings.workspaceManagement.nameLabel",
                      })}
                      className="h-8 w-full max-w-64"
                      onChange={(event) => setDraftName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          void commitEdit();
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setEditingKey(null);
                        }
                      }}
                    />
                  ) : (
                    <div className="truncate text-ui-base font-medium text-foreground">
                      {displayName}
                    </div>
                  )}
                  <div
                    className="truncate text-ui-sm text-foreground-subtle"
                    title={entry.workspaceKey}
                  >
                    {entry.workspaceKey}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 text-ui-sm text-foreground-subtle">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3.5" aria-hidden="true" />
                      {new Date(entry.lastActivityAt).toLocaleDateString(locale)}
                    </span>
                    <span>
                      {intl.formatMessage(
                        { id: "settings.workspaceManagement.sessionCount" },
                        { count: String(entry.activeSessionCount ?? entry.sessionCount) },
                      )}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1 text-foreground-subtle">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={intl.formatMessage({
                      id: "settings.workspaceManagement.editName",
                    })}
                    title={intl.formatMessage({ id: "settings.workspaceManagement.editName" })}
                    disabled={editing || saving || settings === null}
                    onClick={() => startEdit(entry.workspaceKey, displayName)}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={intl.formatMessage({
                      id: "settings.workspaceManagement.removeFromList",
                    })}
                    data-testid={testId("workspace-management-remove", entry.workspaceKey)}
                    title={intl.formatMessage({
                      id: "settings.workspaceManagement.removeFromList",
                    })}
                    disabled={busy || !workspaceMaintenanceService}
                    onClick={(event) =>
                      startAction("remove", entry, displayName, event.currentTarget)
                    }
                  >
                    <EyeOff className="size-3.5" />
                  </Button>
                  {/* 带 identity 的是远端工作区：本机不删它的数据（远端 Host 自己负责）。 */}
                  {workspaceMaintenanceService && !entry.workspaceIdentity ? (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-destructive hover:text-destructive"
                      aria-label={intl.formatMessage({
                        id: "settings.workspaceManagement.deleteWithData",
                      })}
                      data-testid={testId("workspace-management-delete", entry.workspaceKey)}
                      disabled={busy}
                      title={intl.formatMessage({
                        id: "settings.workspaceManagement.deleteWithData",
                      })}
                      onClick={(event) =>
                        startAction("purge", entry, displayName, event.currentTarget)
                      }
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
      >
        {displayed && (
          <DialogContent
            className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-lg"
            showCloseButton={false}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const button = actionTrigger.current;
              (button?.isConnected ? button : sortTrigger.current)?.focus();
              actionTrigger.current = null;
              lastAction.current = null;
            }}
          >
            <div className="min-h-0 space-y-3 overflow-y-auto p-1 [overflow-wrap:anywhere]">
              <DialogHeader>
                <DialogTitle>
                  {intl.formatMessage({
                    id:
                      displayed.kind === "purge"
                        ? "settings.workspaceManagement.purgeTitle"
                        : "settings.workspaceManagement.removeTitle",
                  })}
                </DialogTitle>
                <DialogDescription>
                  {intl.formatMessage(
                    {
                      id:
                        displayed.kind === "purge"
                          ? "settings.workspaceManagement.purgeDescription"
                          : "settings.workspaceManagement.removeDescription",
                    },
                    { name: displayed.displayName },
                  )}
                </DialogDescription>
                <p className="text-ui-sm text-foreground-subtle">{displayed.workspaceKey}</p>
              </DialogHeader>
              {displayed.kind === "purge" ? (
                <div className="space-y-3 text-ui-sm">
                  {measure == null ? (
                    <p role="status" className="flex items-center gap-2 text-foreground-subtle">
                      <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                      {intl.formatMessage({ id: "settings.workspaceManagement.measuring" })}
                    </p>
                  ) : measure === "failed" ? (
                    <div role="alert" className="flex items-center justify-between gap-2">
                      {intl.formatMessage({ id: "settings.workspaceManagement.measureFailed" })}
                      <Button
                        variant="secondary"
                        onClick={() =>
                          startAction(
                            "purge",
                            { ...displayed.target, workspaceKey: displayed.workspaceKey },
                            displayed.displayName,
                          )
                        }
                      >
                        {intl.formatMessage({ id: "common.retry" })}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <ul className="space-y-1" data-testid="workspace-management-purge-counts">
                        {measure.categories.map((category) => (
                          <li key={category.id} className="flex items-center justify-between gap-3">
                            <span className="text-foreground-subtle">
                              {intl.formatMessage({
                                id: `settings.workspaceManagement.category.${category.id}`,
                              })}
                            </span>
                            <span className="tabular-nums">{category.count}</span>
                          </li>
                        ))}
                      </ul>
                      {keptItems ? (
                        <div
                          className="rounded-lg bg-surface p-2 text-foreground-subtle"
                          data-testid="workspace-management-purge-skipped"
                        >
                          {intl.formatMessage(
                            { id: "settings.workspaceManagement.kept" },
                            { items: keptItems },
                          )}
                        </div>
                      ) : null}
                      {measure.running ? (
                        <p className="text-warning">
                          {intl.formatMessage({
                            id: "settings.workspaceManagement.blockedRunning",
                          })}
                        </p>
                      ) : null}
                    </>
                  )}
                  <label className="flex flex-col gap-1 text-foreground-subtle">
                    {intl.formatMessage(
                      { id: "settings.workspaceManagement.confirmNameLabel" },
                      { name: displayed.displayName },
                    )}
                    <Input
                      value={confirmName}
                      disabled={busy || !measure || measure === "failed" || measure.running}
                      onChange={(event) => setConfirmName(event.target.value)}
                      data-testid="workspace-management-confirm-name"
                    />
                  </label>
                </div>
              ) : null}
            </div>
            <DialogFooter className="shrink-0 gap-2 sm:justify-end">
              <Button
                disabled={busy}
                variant="secondary"
                size="lg"
                onClick={() => setPending(null)}
              >
                {intl.formatMessage({ id: "common.cancel" })}
              </Button>
              <Button
                variant={displayed.kind === "purge" ? "destructive" : "default"}
                size="lg"
                data-testid="workspace-management-confirm"
                disabled={submitDisabled}
                onClick={() => void submitPending()}
              >
                {busy && <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />}
                {intl.formatMessage({
                  id:
                    displayed.kind === "purge"
                      ? "settings.workspaceManagement.purgeConfirm"
                      : "settings.workspaceManagement.removeConfirm",
                })}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </SettingsGroupCard>
  );
}
