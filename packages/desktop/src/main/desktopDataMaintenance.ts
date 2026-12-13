import type { MessageBoxOptions } from "electron";
import type { DataDirectoryAction } from "@zcode/services/node";
import { isDataBaseDirForbiddenWindowsInstallDirError, type Locale } from "@zcode/shared";

interface DataMaintenancePorts {
  locale(): Locale;
  isBusy(): Promise<boolean>;
  prepare(
    action: DataDirectoryAction,
  ): Promise<{ source: string; target?: string; execute(): Promise<void> }>;
  show(box: MessageBoxOptions): Promise<number>;
  stopWriters(): Promise<void>;
  clearSessions(): Promise<void>;
  relaunch(): void;
}

/** 清除和复制共用一个准入点。确认前不清会话；进入停写后，无论成功失败都要重启被关闭的 Host。 */
export function createDesktopDataMaintenance(ports: DataMaintenancePorts) {
  let pending = false;
  let stopping = false;
  return {
    get pending() {
      return pending;
    },
    get stopping() {
      return stopping;
    },
    async run(action: DataDirectoryAction) {
      if (pending) return;
      pending = true;
      const zh = ports.locale() === "zh-CN";
      const clear = action.kind === "clear";
      const blocked = async () => {
        if (!(await ports.isBusy())) return false;
        await ports.show({
          type: "info",
          message: zh
            ? "请先结束运行中的任务并停止 Web 服务。"
            : "Finish active tasks and stop the web service first.",
        });
        return true;
      };
      let writing = false;
      try {
        if (await blocked()) return;
        const plan = await ports.prepare(action);
        const impact = clear
          ? zh
            ? `将永久删除此目录中的所有文件，包括凭据和任务索引，并清除应用窗口和套餐页的站点数据。\n${plan.source}`
            : `Permanently delete all files in this folder, including credentials and the task index, and clear site data for app windows and the plan page.\n${plan.source}`
          : zh
            ? `原数据会保留。\n从：${plan.source}\n到：${plan.target}`
            : `The original data will be kept.\nFrom: ${plan.source}\nTo: ${plan.target}`;
        const response = await ports.show({
          type: "warning",
          cancelId: 0,
          defaultId: 0,
          message: clear
            ? zh
              ? "清除当前应用数据并重启？"
              : "Clear current app data and restart?"
            : zh
              ? "复制数据并重启？"
              : "Copy data and restart?",
          buttons: [
            zh ? "取消" : "Cancel",
            clear
              ? zh
                ? "清除并重启"
                : "Clear and restart"
              : zh
                ? "复制并重启"
                : "Copy and restart",
          ],
          detail: `${impact}\n\n${zh ? "独立 CLI 会话库和系统密钥不受影响。请先退出共用此目录的其他实例。确认后将关闭所有窗口。" : "The separate CLI session database and system keys are not affected. Quit other instances using this folder. All windows will close."}`,
        });
        if (response !== 1 || (await blocked())) return;
        stopping = true;
        await ports.stopWriters();
        writing = true;
        await plan.execute();
        if (clear) await ports.clearSessions();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        let message = zh
          ? "未更改数据目录。请检查路径、访问权限和磁盘空间。"
          : "Data folder unchanged. Check the path, permissions and free space.";
        if (stopping && !writing) {
          message = zh
            ? "无法确认所有写入进程已退出，未更改数据。"
            : "Could not verify that all writers stopped. No data was changed.";
        } else if (code === "DATA_DIRECTORY_COMMIT_UNCERTAIN") {
          message = zh
            ? "启动设置已替换，但无法确认已写入磁盘。请保留新旧两份数据，重启后核对当前数据目录。"
            : "Startup settings were replaced but may not be saved to disk. Keep both copies and check the active data folder after restart.";
        } else if (clear && writing) {
          message = zh
            ? "清除未完成，部分数据可能已删除。请检查目录权限和登录状态。"
            : "Cleanup incomplete. Some data may have been deleted. Check permissions and sign-in state.";
        } else if (
          code === "DATA_DIRECTORY_NOT_EMPTY" ||
          code === "ZCODE_CREDENTIAL_COPY_CONFLICT"
        ) {
          message = zh
            ? "目标已有数据或绑定了其他密钥。请选择空目录。"
            : "The destination contains data or uses another key. Choose an empty folder.";
        } else if (code === "ZCODE_CREDENTIAL_COPY_FAILED") {
          message = zh
            ? "无法验证凭据。请解锁系统凭据库并检查原凭据后重试。"
            : "Could not verify credentials. Unlock the system key store and check the original credentials.";
        } else if (isDataBaseDirForbiddenWindowsInstallDirError(error)) {
          message = zh
            ? "请选择安装目录以外的文件夹。"
            : "Choose a folder outside the app installation.";
        } else if (code === "DATA_DIRECTORY_UNSAFE") {
          message = zh
            ? "目录已变化、重叠或包含链接。请检查实际路径后重试。"
            : "Folders changed, overlap or contain links. Check the paths and retry.";
        }
        await ports.show({
          type: "error",
          message,
          detail: stopping ? (zh ? "应用将重启。" : "The app will restart.") : undefined,
        });
      } finally {
        if (stopping) ports.relaunch();
        else pending = false;
      }
    },
  };
}
