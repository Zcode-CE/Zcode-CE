import type { AppSettings } from "@zcode/shared";
import {
  buildWorkspaceAdditionalDirectoriesPatch,
  buildWorkspaceDisplayNamePatch,
} from "@zcode/shared";
import type { WorkspaceMaintenanceSettingsPort } from "./ports.js";

/** AppSettings 里以 workspaceKey 为键的字段（枚举自 shared/protocol.ts，新增字段需在此登记）。 */
const WORKSPACE_KEYED_SETTINGS = [
  "workspaceDisplayNames",
  "workspaceAdditionalDirectories",
  "lastActiveTaskByWorkspace",
  "hiddenWorkspaceKeys",
] as const;

function countWorkspaceEntries(settings: AppSettings, workspaceKey: string): number {
  let total = 0;
  for (const field of WORKSPACE_KEYED_SETTINGS) {
    const value = settings[field];
    if (value && typeof value === "object" && Object.hasOwn(value, workspaceKey)) total += 1;
  }
  return total;
}

/**
 * AppSettings 的工作区显示偏好与配置清理。
 *
 * 走设置服务的既有 update 通道（服务端按键合并），不直接写 setting.json：并发写入与
 * 原子替换由服务层负责，这里只提交「删这个键」的补丁（空串 / 空列表语义）。
 */
export function createSettingsMaintenancePort(params: {
  read: () => Promise<AppSettings>;
  update: (patch: Partial<AppSettings>) => Promise<void>;
}): WorkspaceMaintenanceSettingsPort {
  // 同一宿主连续收到「移除→打开」时，不能让第二次检查越过第一次尚未入队的写入。
  // 跨宿主按键合并和原子提交仍由设置服务负责。
  let visibilityTail: Promise<unknown> = Promise.resolve();
  return {
    setHidden(workspaceKey, hidden) {
      const apply = async () => {
        const current = (await params.read()).hiddenWorkspaceKeys?.[workspaceKey] === true;
        if (current === hidden) return false;
        await params.update({ hiddenWorkspaceKeys: { [workspaceKey]: hidden } });
        return true;
      };
      const pending = visibilityTail.then(apply, apply);
      visibilityTail = pending;
      return pending;
    },
    async measure(workspaceKey) {
      return countWorkspaceEntries(await params.read(), workspaceKey);
    },
    async purge(workspaceKey) {
      const settings = await params.read();
      const before = countWorkspaceEntries(settings, workspaceKey);
      if (before === 0) return 0;
      await params.update({
        workspaceDisplayNames: buildWorkspaceDisplayNamePatch(workspaceKey, ""),
        workspaceAdditionalDirectories: buildWorkspaceAdditionalDirectoriesPatch(workspaceKey, []),
        lastActiveTaskByWorkspace: { [workspaceKey]: "" },
        hiddenWorkspaceKeys: { [workspaceKey]: false },
      });
      return before;
    },
  };
}
