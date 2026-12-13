import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import type { Page } from "playwright-core";
import { createWebFixture, openWorkspace, waitFor } from "./webWorkspaceFixture.js";

const ROW_SELECTOR = '[data-testid^="workspace-item-"]';

interface WorkspaceRowSnapshot {
  /** 行 `data-testid` 去掉前缀后的 workspace 路径（= 用户实际看到的行）。 */
  path: string;
  /**
   * 该行列出的会话条数（`task-item-*`）。这是判据 4「各 workspace 的会话数一致」的
   * 主证据：runtime 未启动时这些行来自服务端持久层（tasks-index），与 runtime 无关。
   */
  taskItemCount: number;
  /** 未启动态文案里解析出的持久层会话数（「已有 N 个会话」）；无该文案时为 null。 */
  sessionCount: number | null;
}

interface SidebarSnapshot {
  rows: WorkspaceRowSnapshot[];
  /** 全侧栏列出的会话总数（用来证明「会话数比较」不是空断言）。 */
  totalTaskItems: number;
  /** 未启动态出现次数（有行没有会话可列时会显示它）。 */
  notStartedNoticeCount: number;
  hasConnectionOverlay: boolean;
}

async function openMobileSidebar(page: Page, count: number) {
  await page
    .locator(ROW_SELECTOR)
    .nth(count - 1)
    .waitFor({ state: "attached", timeout: 60_000 });
  // 手机首屏的侧栏已挂在 DOM 中但未打开，且只有当前项目展开。只数已挂载节点会漏掉其余项目。
  await page.getByRole("button", { name: "切换侧边栏", exact: true }).click();
  const sidebar = page.getByTestId("sidebar");
  await sidebar
    .locator(ROW_SELECTOR)
    .nth(count - 1)
    .waitFor({ state: "visible" });
  if (await sidebar.locator(`${ROW_SELECTOR}[aria-expanded="false"]`).count()) {
    await sidebar.getByRole("button", { name: "展开全部", exact: true }).click();
  }
  await waitFor(
    "所有工作区都列出持久层会话",
    async () => {
      const { rows } = await readSidebarSnapshot(page);
      return rows.length === count && rows.every((row) => row.taskItemCount > 0);
    },
    60_000,
  );
}

async function readSidebarSnapshot(page: Page): Promise<SidebarSnapshot> {
  return await page.evaluate((selector) => {
    const rows = [...document.querySelectorAll(selector)].map((trigger) => {
      // 触发器和内容是兄弟节点，查会话时须回到外层 <li>。
      const row = trigger.closest("li") ?? trigger;
      const notice = row.querySelector('[data-testid="workspace-runtime-not-started"]');
      const text = notice?.textContent?.replace(/\s+/g, " ").trim() ?? null;
      const matched = text ? /已有 (\d+) 个会话/.exec(text) : null;
      return {
        path: (trigger.getAttribute("data-testid") ?? "").replace(/^workspace-item-/, ""),
        taskItemCount: row.querySelectorAll('[data-testid^="task-item-"]').length,
        sessionCount: matched ? Number(matched[1]) : null,
      };
    });
    return {
      rows,
      totalTaskItems: rows.reduce((sum, row) => sum + row.taskItemCount, 0),
      notStartedNoticeCount: document.querySelectorAll(
        '[data-testid="workspace-runtime-not-started"]',
      ).length,
      hasConnectionOverlay: Boolean(
        document.querySelector('[data-testid="web-connection-overlay"]'),
      ),
    };
  }, ROW_SELECTOR);
}

/**
 * 比较「集合与事实」，不比较显示顺序（顺序由客户端显示偏好决定，不属于判据 4 的集合口径）。
 *
 * 严格比较，没有「过渡态豁免」（task-38 修根因）：旧版对 `starting` 做了一次性豁免，于是
 * 「重连瞬间的快照」可能以豁免口径判为一致、却以严格口径判为不一致 —— 这既是假红的来源，
 * 也让断言看起来比实际强。现在的做法是：先把状态等到静止（见 waitForSettledSnapshot），
 * 再对静止后的快照做严格比较；过渡态由「等待」处理，不由「放宽断言」处理。
 */
function collectVisibleSetMismatches(left: SidebarSnapshot, right: SidebarSnapshot): string[] {
  const mismatches: string[] = [];
  const leftPaths = left.rows.map((row) => row.path).sort();
  const rightPaths = right.rows.map((row) => row.path).sort();
  if (leftPaths.join(String.fromCharCode(10)) !== rightPaths.join(String.fromCharCode(10))) {
    mismatches.push(
      "可见集合不一致：仅左侧 " +
        JSON.stringify(leftPaths.filter((path) => !rightPaths.includes(path))) +
        " / 仅右侧 " +
        JSON.stringify(rightPaths.filter((path) => !leftPaths.includes(path))),
    );
  }
  const leftByPath = new Map(left.rows.map((row) => [row.path, row]));
  for (const row of right.rows) {
    const previous = leftByPath.get(row.path);
    if (!previous) continue;
    if (row.taskItemCount !== previous.taskItemCount) {
      mismatches.push(
        `会话条数不一致 ${row.path}：${previous.taskItemCount} → ${row.taskItemCount}`,
      );
    }
    if (row.sessionCount !== previous.sessionCount) {
      mismatches.push(
        `未启动态会话数不一致 ${row.path}：${previous.sessionCount} → ${row.sessionCount}`,
      );
    }
  }
  if (right.notStartedNoticeCount !== left.notStartedNoticeCount) {
    mismatches.push(
      `未启动态出现次数不一致：${left.notStartedNoticeCount} → ${right.notStartedNoticeCount}`,
    );
  }
  return mismatches;
}

/** 两份快照是否「逐条相同」（用于判定状态是否静止）。 */
function snapshotsAreIdentical(left: SidebarSnapshot, right: SidebarSnapshot): boolean {
  return collectVisibleSetMismatches(left, right).length === 0;
}

/** 快照是否「有内容」：没有任何行 / 没有任何会话时不算已就绪，不能当成静止终态。 */
function snapshotIsNonTrivial(snapshot: SidebarSnapshot): boolean {
  return snapshot.rows.length > 0 && snapshot.totalTaskItems > 0;
}

/**
 * 等到侧栏状态静止再取终态（task-38 的根因修复）。
 *
 * 判据：连续 `SAMPLES` 次采样（间隔 `INTERVAL_MS`）逐条完全相同，且（若给了 target）与目标
 * 严格一致。阈值依据：
 * - `INTERVAL_MS = 400`：大于 `useTabPersistence` 的 300ms 持久化 debounce（展开/偏好写入会落在
 *   采样间隔内落地），也远大于一次本地 RPC 往返（毫秒级）；
 * - `SAMPLES = 3`：连续 3 次相同 ⇒ 至少 800ms 无任何变化，覆盖「重连后重新订阅 + 列表重查」
 *   这类有界抖动；只取 1-2 次会把「两次采样恰好落在同一过渡态」误判成终态（这正是旧版偶发红的形态）；
 * - 不做任何固定 `setTimeout` 硬等、不做 retry 到通过：等待的判据就是「状态不再变化」本身。
 */
const SETTLE_INTERVAL_MS = 400;
const SETTLE_SAMPLES = 3;
/** 等待静止的总预算：正常 2-5 秒就能静止，给到 120s 是为了共享机器高负载时不误判。 */
const SETTLE_BUDGET_MS = 120_000;

interface SettledSnapshot {
  snapshot: SidebarSnapshot;
  /** 是否真的等到了静止（false = 超时，调用方随后用严格断言给出精确差异）。 */
  settled: boolean;
  samples: number;
}

async function waitForSettledSnapshot(
  page: Page,
  params: { label: string; target?: SidebarSnapshot; timeoutMs: number },
): Promise<SettledSnapshot> {
  const deadline = Date.now() + params.timeoutMs;
  let previous: SidebarSnapshot | null = null;
  let identicalStreak = 0;
  let samples = 0;
  let latest: SidebarSnapshot | null = null;
  while (Date.now() < deadline) {
    const current = await readSidebarSnapshot(page);
    samples += 1;
    latest = current;
    const matchesTarget = !params.target || snapshotsAreIdentical(params.target, current);
    if (
      snapshotIsNonTrivial(current) &&
      matchesTarget &&
      previous &&
      snapshotsAreIdentical(previous, current)
    ) {
      identicalStreak += 1;
    } else {
      identicalStreak = 0;
    }
    previous = current;
    if (identicalStreak >= SETTLE_SAMPLES - 1) {
      return { snapshot: current, settled: true, samples };
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS));
  }
  if (!latest) {
    throw new Error(params.label + "：等待静止时一次快照都没取到");
  }
  return { snapshot: latest, settled: false, samples };
}

function assertSameVisibleSet(left: SidebarSnapshot, right: SidebarSnapshot, label: string): void {
  const mismatches = collectVisibleSetMismatches(left, right);
  assert.deepEqual(mismatches, [], label + "：可见集合/会话数必须逐条一致");
  const leftPaths = left.rows.map((row) => row.path).sort();
  const rightPaths = right.rows.map((row) => row.path).sort();
  assert.deepEqual(rightPaths, leftPaths, label + "：可见集合必须逐条一致");
}

test("断线重连、同宿主双客户端和清空最近项目后，工作区与会话数一致", async (t) => {
  const fixture = await createWebFixture(t);
  if (!fixture) return;
  const { browser, workspaces } = fixture;
  const server = await fixture.startServer(workspaces, {
    restoreRecent: true,
    localProvider: true,
  });
  const serverInfo = (await (await fetch(server.infoUrl)).json()) as {
    workspaceSource: string;
    workspaces: Array<{ path: string }>;
  };
  assert.equal(serverInfo.workspaceSource, "registry");
  assert.deepEqual(
    serverInfo.workspaces.map((workspace) => workspace.path).sort(),
    [...workspaces].sort(),
  );

  const contextA = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageA = await contextA.newPage();
  const wsOpenedA: number[] = [];
  pageA.on("websocket", () => wsOpenedA.push(Date.now()));
  const consoleErrorsA: string[] = [];
  pageA.on("console", (message) => {
    if (message.type() === "error") consoleErrorsA.push(message.text());
  });
  await pageA.goto(server.url, { waitUntil: "domcontentloaded" });
  await openMobileSidebar(pageA, workspaces.length);
  // 首屏补齐期间列表会变化，静止后再作为重连基准。
  const settledBefore = await waitForSettledSnapshot(pageA, {
    label: "判据 3 断线前",
    timeoutMs: SETTLE_BUDGET_MS,
  });
  const before = settledBefore.snapshot;
  assert.ok(settledBefore.settled, "断线前必须先静止（连续采样完全一致）再做比较基准");
  assert.deepEqual(before.rows.map((row) => row.path).sort(), [...workspaces].sort());
  for (const [index, path] of workspaces.entries()) {
    const row = before.rows.find((entry) => entry.path === path);
    assert.equal(row?.taskItemCount, index + 1, `工作区 ${path} 应列出持久层会话`);
  }
  t.diagnostic(
    `断线前：${before.rows.length} 行 / 列出会话 ${before.totalTaskItems} 条 / 未启动态 ${before.notStartedNoticeCount} 次 / 覆盖层 ${before.hasConnectionOverlay}`,
  );

  // ── 判据 3：杀掉服务端（同端口、同令牌、同数据目录再起） ──
  const wsCountBeforeKill = wsOpenedA.length;
  await server.stop();
  await pageA.getByTestId("web-connection-overlay").waitFor({ state: "visible" });
  await server.start();
  await waitFor("客户端 A 重新建立 WebSocket", () => wsOpenedA.length > wsCountBeforeKill, 90_000);
  await waitFor(
    "客户端 A 恢复后覆盖层消失",
    async () => !(await readSidebarSnapshot(pageA)).hasConnectionOverlay,
    60_000,
  );
  // 新连接会重新挂载工作台；不刷新页面、不重新登录，工作区行须自行恢复。
  await openMobileSidebar(pageA, workspaces.length);
  // WebSocket 恢复不代表会话订阅已经重建，须等到逐行一致。
  const settledAfter = await waitForSettledSnapshot(pageA, {
    label: "判据 3 恢复后",
    target: before,
    timeoutMs: SETTLE_BUDGET_MS,
  });
  const after = settledAfter.snapshot;
  if (!settledAfter.settled) {
    t.diagnostic(
      "恢复后未在预算内静止（已连续采样 " +
        settledAfter.samples +
        " 次）—— 下面是严格口径的精确差异",
    );
  }
  assertSameVisibleSet(before, after, "判据 3（断线重连前后）");
  assert.ok(settledAfter.settled, "重连后侧栏必须稳定");
  t.diagnostic(
    "恢复后已静止：" + settledAfter.settled + "（采样 " + settledAfter.samples + " 次）",
  );
  assert.equal(after.hasConnectionOverlay, false, "恢复后覆盖层必须消失");
  t.diagnostic(
    `恢复后：${after.rows.length} 行 / 列出会话 ${after.totalTaskItems} 条 / 未启动态 ${after.notStartedNoticeCount} 次 / 覆盖层 ${after.hasConnectionOverlay}`,
  );
  t.diagnostic(
    "客户端 A console error 数：" +
      consoleErrorsA.length +
      " 首行样例：" +
      JSON.stringify(
        [...new Set(consoleErrorsA.map((text) => text.split("\n")[0]?.slice(0, 120)))].slice(0, 4),
      ),
  );

  // ── 判据 4a：两个独立上下文（各自 cookie/storage） ──
  const contextB = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageB = await contextB.newPage();
  await pageB.goto(server.url, { waitUntil: "domcontentloaded" });
  await openMobileSidebar(pageB, workspaces.length);
  const settledB = await waitForSettledSnapshot(pageB, {
    label: "判据 4 客户端 B",
    target: after,
    timeoutMs: SETTLE_BUDGET_MS,
  });
  const snapshotB = settledB.snapshot;
  assert.ok(settledB.settled, "客户端 B 必须先静止再与 A 比较");
  assertSameVisibleSet(after, snapshotB, "判据 4（两个独立客户端）");
  t.diagnostic(
    `两个独立上下文可见集合与会话数逐条一致：${snapshotB.rows.length} 行 / ${snapshotB.totalTaskItems} 条会话`,
  );

  // ── 判据 4b：客户端设置不参与枚举（清空 lastWorkspaceSession 后集合不变） ──
  await contextA.close();
  await contextB.close();
  await server.stop();
  const settings = JSON.parse(await readFile(server.settingPath, "utf8"));
  settings.lastWorkspaceSession = [];
  settings.recentProjects = [];
  await writeFile(server.settingPath, JSON.stringify(settings));
  await server.start();
  const contextC = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageC = await contextC.newPage();
  await pageC.goto(server.url, { waitUntil: "domcontentloaded" });
  await openMobileSidebar(pageC, workspaces.length);
  const settledC = await waitForSettledSnapshot(pageC, {
    label: "判据 4 客户端 C",
    target: after,
    timeoutMs: SETTLE_BUDGET_MS,
  });
  const snapshotC = settledC.snapshot;
  assert.ok(settledC.settled, "客户端 C 必须先静止再与 A 比较");
  assertSameVisibleSet(after, snapshotC, "判据 4（设置清空后的新客户端）");
  t.diagnostic(
    "清空 lastWorkspaceSession + recentProjects 后，新客户端仍看到 " +
      snapshotC.rows.length +
      " 行，且与客户端 A/B 逐条一致（可见集合没有因为设置清空而缩小或丢失）",
  );
  await contextC.close();
});

test("两个注册表只差三个工作区，侧栏比较须准确检出这些路径", async (t) => {
  const fixture = await createWebFixture(t);
  if (!fixture) return;
  const load = async (paths: string[]): Promise<SidebarSnapshot> => {
    const server = await fixture.startServer(paths);
    const context = await fixture.browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await openWorkspace(page, server.url);
    await openMobileSidebar(page, paths.length);
    // 两个副本各等一次静止：反向验证要报的是注册表差异，不能混进加载过渡态。
    const settled = await waitForSettledSnapshot(page, {
      label: "反向验证快照",
      timeoutMs: SETTLE_BUDGET_MS,
    });
    assert.ok(settled.settled, "反向验证的快照也必须先静止");
    await context.close();
    return settled.snapshot;
  };
  const full = await load(fixture.workspaces);
  const trimmed = await load(fixture.workspaces.slice(0, -3));
  const missing = full.rows.filter(
    (left) => !trimmed.rows.some((right) => right.path === left.path),
  );
  assert.deepEqual(missing.map((row) => row.path).sort(), fixture.workspaces.slice(-3).sort());
  const mismatches = collectVisibleSetMismatches(full, trimmed);
  assert.ok(
    mismatches.some((entry) => entry.includes("可见集合不一致")),
    JSON.stringify(mismatches),
  );
  t.diagnostic(
    `完整库 ${full.rows.length} 行 / 剪裁库 ${trimmed.rows.length} 行，检出三个缺失工作区`,
  );
});
