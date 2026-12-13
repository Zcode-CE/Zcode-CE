/**
 * 更新下载失败/完成后复查(X3,移植上游 v3.15.1)。
 *
 * 钉住的契约:
 * 1. update-downloaded(无强更监听)后自动复查一次(download-finished),让 feed 已推进到
 *    更高版本时能替换目标,而不是停在已下载版本;
 * 2. 有可见目标时手动检查不把菜单闪成 checking,检查失败(check failed)不清掉已展示目标;
 * 3. update-not-available 在有真实目标时保留目标；冷启动的待展示说明不能作为安装依据。
 *
 * 运行:cd packages/desktop && node --import tsx --test test/autoUpdaterDownloadRecheck.test.ts
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test, { type TestContext } from "node:test";
import { PlatformChannels, type AppSettings } from "@zcode/shared";
import type * as AutoUpdater from "../src/main/autoUpdater.js";

register(new URL("./support/stubResolver.mjs", import.meta.url));

const logDir = await mkdtemp(join(tmpdir(), "zcode-x3-"));
process.env.ZCODE_ENV = "test";
process.env.ZCODE_E2E_RUNTIME_LOG_DIR = logDir;

// 测试须先注册 ESM 解析钩子，再加载主进程与它共用的 Electron 桩。
const { stubApp, stubBrowserWindow, stubIpcMain } = await import("./support/electronStub.mjs");
const { stubAutoUpdater } = await import("./support/electronUpdaterStub.mjs");

test.after(async () => {
  await rm(logDir, { recursive: true, force: true });
});

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createFakeWindow() {
  const sent: { channel: string; payload: unknown }[] = [];
  const window = {
    isDestroyed: () => false,
    isFocused: () => true,
    webContents: {
      id: 7,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    },
  };
  return { window, sent };
}

// 每个用例对应一次新的主进程启动，不能继承上一轮的 ready、检查世代或事件监听。
async function loadUpdater(t: TestContext, platform = "linux") {
  const previous = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  stubApp.isPackaged = true;
  stubAutoUpdater.checkForUpdatesCalls = 0;
  const url = new URL("../src/main/autoUpdater.ts", import.meta.url);
  url.searchParams.set("case", t.name);
  const updater: typeof AutoUpdater = await import(url.href);
  t.after(async () => {
    await updater.initAutoUpdater({ enabled: false });
    stubAutoUpdater.removeAllListeners();
    stubIpcMain.reset();
    Object.defineProperty(process, "platform", { value: previous });
  });
  return updater;
}

test("update-downloaded 后自动复查一次(download-finished)", async (t) => {
  const { initAutoUpdater, onAutoUpdaterStateChanged } = await loadUpdater(t);
  const states: string[] = [];
  const dispose = onAutoUpdaterStateChanged((state) => states.push(state.kind));
  await initAutoUpdater({});
  await tick();
  assert.equal(stubAutoUpdater.checkForUpdatesCalls, 1, "保留启动检查");

  stubAutoUpdater.emit("checking-for-update");
  stubAutoUpdater.emit("update-available", { version: "4.0.0" });
  await tick();
  assert.deepEqual(states, ["checking", "update-available"], "状态经事件推进到 update-available");

  stubAutoUpdater.emit("update-downloaded", { version: "4.0.0" });
  await tick();
  assert.equal(
    stubAutoUpdater.checkForUpdatesCalls,
    2,
    "下载完成后必须自动复查一次(发现可能存在的更高版本)",
  );
  assert.equal(states.at(-1), "update-downloaded", "下载完成落在 update-downloaded");
  dispose();
});

test("有可见目标时手动检查不闪 checking,检查失败不清掉目标", async (t) => {
  const { initAutoUpdater, checkForUpdateMenuClick, onAutoUpdaterStateChanged } =
    await loadUpdater(t);
  const states: string[] = [];
  const dispose = onAutoUpdaterStateChanged((state) => states.push(state.kind));
  await initAutoUpdater({});
  await tick();
  stubAutoUpdater.emit("update-available", { version: "5.0.0" });
  await tick();
  states.length = 0;

  t.mock.method(stubAutoUpdater, "checkForUpdates", () => Promise.reject(new Error("boom")));
  const { window, sent } = createFakeWindow();
  t.mock.method(stubBrowserWindow, "getAllWindows", () => [window]);
  checkForUpdateMenuClick(window);
  await tick();
  assert.deepEqual(states, [], "已有可见目标时不得先把菜单置成 checking(检查结果回来再替换)");
  assert.deepEqual(
    sent.map((item) => item.payload),
    [{ kind: "error", message: "boom" }],
    "检查失败必须回传 error",
  );
  stubAutoUpdater.emit("update-not-available", { version: "5.0.0" });
  await tick();
  assert.ok(states.at(-1) !== "idle", "有可见目标时 update-not-available 不得清回 idle");
  dispose();
});

const pending = { version: "4.2.0-ce.2", title: "Release", markdown: "Notes" };

function settingsWithPending(overrides: Partial<AppSettings> = {}) {
  const settings = { pendingPostUpdateReleaseNotes: pending, ...overrides } as AppSettings;
  return {
    settings,
    get: async () => settings,
    update: async (patch: Partial<AppSettings>) => {
      Object.assign(settings, patch);
    },
  };
}

test("冷启动在途时，说明不是安装凭据；撤回只清理匹配说明", async (t) => {
  const updater = await loadUpdater(t);
  const appEvents = new EventEmitter();
  t.mock.method(stubApp, "on", appEvents.on.bind(appEvents));
  const preventDefault = t.mock.fn();
  const prepare = t.mock.fn();
  const install = t.mock.method(stubAutoUpdater, "quitAndInstall");
  const download = t.mock.method(stubAutoUpdater, "downloadUpdate");
  const startup = Promise.withResolvers<null>();
  const check = t.mock.method(stubAutoUpdater, "checkForUpdates", () => startup.promise);
  const preferences = {
    autoDownloadAndInstallUpdates: true,
    receivePreviewUpdates: true,
    skippedElectronUpdateVersions: { preview: "4.1.0" },
  };
  const settingService = settingsWithPending(preferences);
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({ settingService, onBeforeQuitAndInstall: prepare });
  await tick();

  const { window, sent } = createFakeWindow();
  updater.syncReadyUpdateToWindow(window);
  updater.syncPostUpdateReleaseNotesToWindow(window);
  assert.deepEqual(sent, []);
  appEvents.emit("before-quit", { preventDefault });
  assert.equal(preventDefault.mock.callCount(), 0);
  await assert.rejects(stubIpcMain.handlers.get(PlatformChannels.QuitAndInstallUpdate)());
  await tick();
  assert.equal(check.mock.callCount(), 1);
  assert.equal(download.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), 0);
  assert.equal(install.mock.callCount(), 0);

  stubAutoUpdater.emit("update-not-available", { version: stubApp.getVersion() });
  startup.resolve(null);
  await tick();
  assert.deepEqual(updater.getAutoUpdaterState(), { kind: "idle", enabled: true });
  assert.deepEqual(settingService.settings, {
    ...preferences,
    pendingPostUpdateReleaseNotes: undefined,
  });
  assert.equal(check.mock.callCount(), 1);
});

test("检查失败保留说明；重查确认才自动下载，真实下载后复查无更新仍可安装", async (t) => {
  const updater = await loadUpdater(t);
  const settingService = settingsWithPending({
    autoDownloadAndInstallUpdates: true,
    receivePreviewUpdates: true,
    skippedElectronUpdateVersions: { preview: pending.version },
  });
  const download = t.mock.method(stubAutoUpdater, "downloadUpdate");
  const check = t.mock.method(stubAutoUpdater, "checkForUpdates");
  check.mock.mockImplementationOnce(async () => {
    const error = new Error("offline");
    stubAutoUpdater.emit("error", error, "Cannot check for updates: offline");
    throw error;
  });
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({ settingService });
  await tick();
  assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, pending);

  await assert.rejects(stubIpcMain.handlers.get(PlatformChannels.QuitAndInstallUpdate)());
  await tick();
  assert.equal(check.mock.callCount(), 2);
  assert.equal(download.mock.callCount(), 0);
  const info = {
    version: pending.version,
    releaseName: pending.title,
    releaseNotes: pending.markdown,
  };
  stubAutoUpdater.emit("update-available", info);
  await tick();
  assert.equal(download.mock.callCount(), 1);
  assert.equal(updater.getAutoUpdaterState().kind, "update-available");
  stubAutoUpdater.emit("update-downloaded", info);
  await tick();
  stubAutoUpdater.emit("update-not-available", { version: stubApp.getVersion() });
  await tick();

  assert.deepEqual(updater.getAutoUpdaterState(), {
    kind: "update-downloaded",
    version: pending.version,
    channel: "stable",
    enabled: true,
    releaseNotes: pending,
  });
  assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, pending);
  const { window, sent } = createFakeWindow();
  updater.syncReadyUpdateToWindow(window);
  assert.deepEqual(sent, [{ channel: PlatformChannels.UpdateReady, payload: pending.version }]);
});

test("冷启动切到预览通道，旧通道撤回不清说明；关闭自动下载时等待用户确认", async (t) => {
  const updater = await loadUpdater(t);
  const settingService = settingsWithPending({
    autoDownloadAndInstallUpdates: false,
    skippedElectronUpdateVersions: { stable: pending.version },
  });
  const download = t.mock.method(stubAutoUpdater, "downloadUpdate");
  const startup = Promise.withResolvers<null>();
  const check = t.mock.method(stubAutoUpdater, "checkForUpdates");
  check.mock.mockImplementationOnce(() => startup.promise);
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({
    settingService,
    updateFeedSource: { url: "https://updates.example/feed" },
  });
  await tick();
  await settingService.update({ receivePreviewUpdates: true });
  updater.refreshAutoUpdaterReleaseChannel(true);
  stubAutoUpdater.emit("update-not-available", {
    version: stubApp.getVersion(),
    zcodeReleaseChannel: "stable",
  });
  startup.resolve(null);
  await tick();
  assert.equal(check.mock.callCount(), 2);
  assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, pending);
  stubAutoUpdater.emit("update-available", {
    version: pending.version,
    zcodeReleaseChannel: "preview",
  });
  await tick();
  assert.deepEqual(updater.getAutoUpdaterState(), {
    kind: "update-available",
    enabled: true,
    version: pending.version,
    channel: "preview",
  });
  assert.equal(download.mock.callCount(), 0);
  await stubIpcMain.handlers.get(PlatformChannels.DownloadUpdate)();
  assert.equal(download.mock.callCount(), 1);
});

test("启动检查读取下载设置时切换通道，不下载旧目标", async (t) => {
  const updater = await loadUpdater(t);
  const settingService = settingsWithPending({ autoDownloadAndInstallUpdates: true });
  const download = t.mock.method(stubAutoUpdater, "downloadUpdate");
  const startup = Promise.withResolvers<null>();
  const check = t.mock.method(stubAutoUpdater, "checkForUpdates");
  check.mock.mockImplementationOnce(() => startup.promise);
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({
    settingService,
    updateFeedSource: { url: "https://updates.example/feed" },
  });
  await tick();

  stubAutoUpdater.emit("update-available", {
    version: pending.version,
    zcodeReleaseChannel: "stable",
  });
  await settingService.update({ receivePreviewUpdates: true });
  updater.refreshAutoUpdaterReleaseChannel(true);
  startup.resolve(null);
  await tick();
  assert.equal(download.mock.callCount(), 0);
  assert.equal(check.mock.callCount(), 2);

  stubAutoUpdater.emit("update-available", { version: "4.3.0", zcodeReleaseChannel: "preview" });
  await tick();
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(updater.getAutoUpdaterState(), {
    kind: "update-available",
    enabled: true,
    version: "4.3.0",
    channel: "preview",
  });
});

test("真实下载后复查离线保留就绪，原生暂存失败仍撤销就绪", async (t) => {
  const updater = await loadUpdater(t, "darwin");
  const settingService = settingsWithPending({ autoDownloadAndInstallUpdates: true });
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({
    settingService,
    updateFeedSource: { url: "https://updates.example/feed" },
  });
  await tick();
  const info = {
    version: pending.version,
    releaseName: pending.title,
    releaseNotes: pending.markdown,
  };
  stubAutoUpdater.emit("update-available", info);
  await tick();
  t.mock.method(stubAutoUpdater, "checkForUpdates", async () => {
    const error = new Error("offline");
    stubAutoUpdater.emit("error", error, "Cannot check for updates: offline");
    throw error;
  });
  stubAutoUpdater.emit("update-downloaded", info);
  await tick();
  assert.equal(updater.getAutoUpdaterState().kind, "update-downloaded");
  assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, pending);

  stubAutoUpdater.emit("error", new Error("native staging failed"));
  await tick();
  assert.equal(updater.getAutoUpdaterState().kind, "idle");
  assert.equal(settingService.settings.pendingPostUpdateReleaseNotes, undefined);
});

test("预览通道已跳过的版本不因遗留说明重新提示或下载", async (t) => {
  const updater = await loadUpdater(t);
  const settingService = settingsWithPending({
    receivePreviewUpdates: true,
    autoDownloadAndInstallUpdates: true,
    skippedElectronUpdateVersions: { preview: pending.version },
  });
  const download = t.mock.method(stubAutoUpdater, "downloadUpdate");
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({
    settingService,
    updateFeedSource: { url: "https://updates.example/feed" },
  });
  await tick();
  stubAutoUpdater.emit("update-available", {
    version: pending.version,
    zcodeReleaseChannel: "preview",
  });
  await tick();
  const { window, sent } = createFakeWindow();
  updater.syncReadyUpdateToWindow(window);
  assert.deepEqual(sent, []);
  assert.equal(updater.getAutoUpdaterState().kind, "idle");
  assert.equal(download.mock.callCount(), 0);
  assert.deepEqual(settingService.settings.skippedElectronUpdateVersions, {
    preview: pending.version,
  });
});

test("同一基础版本的 CE 修订按完整版本比较，撤回清理不能覆盖新写入的说明", async (t) => {
  const updater = await loadUpdater(t);
  t.mock.method(stubApp, "getVersion", () => "4.2.0-ce.1");
  const settingService = settingsWithPending();
  await updater.hydratePendingPostUpdateReleaseNotes(settingService);
  await updater.initAutoUpdater({ settingService });
  await tick();
  const { window, sent } = createFakeWindow();
  updater.syncPostUpdateReleaseNotesToWindow(window);
  assert.deepEqual(sent, []);

  const newer = { ...pending, version: "4.2.0-ce.3" };
  await settingService.update({ pendingPostUpdateReleaseNotes: newer });
  stubAutoUpdater.emit("update-not-available", { version: stubApp.getVersion() });
  await tick();
  assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, newer);
});

for (const [platform, enabled] of [
  ["darwin", true],
  ["linux", false],
] as const) {
  test(`${platform} 禁用更新时，冷启动不检查也不恢复安装入口`, async (t) => {
    const updater = await loadUpdater(t, platform);
    const settingService = settingsWithPending();
    await updater.hydratePendingPostUpdateReleaseNotes(settingService);
    await updater.initAutoUpdater({ enabled, settingService });
    await tick();
    const { window, sent } = createFakeWindow();
    updater.syncReadyUpdateToWindow(window);
    assert.deepEqual(sent, []);
    assert.deepEqual(updater.getAutoUpdaterState(), { kind: "idle", enabled: true });
    assert.equal(stubAutoUpdater.checkForUpdatesCalls, 0);
    assert.deepEqual(settingService.settings.pendingPostUpdateReleaseNotes, pending);
  });
}
