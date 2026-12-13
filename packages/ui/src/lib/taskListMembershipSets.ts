import type { IZCodeTaskService } from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";

type TaskListService = Pick<IZCodeTaskService, "listTasks">;
type WorkspaceScope = Parameters<TaskListService["listTasks"]>[0];

export interface TaskListMembershipRefreshHoldState {
  armed: boolean;
  enteredCallCount: number;
  released: boolean;
}

interface ActiveTaskListMembershipRefreshHold {
  released: Promise<void>;
  release: () => void;
}

let activeTaskListMembershipRefreshHold: ActiveTaskListMembershipRefreshHold | null = null;
let taskListMembershipRefreshHoldState: TaskListMembershipRefreshHoldState = {
  armed: false,
  enteredCallCount: 0,
  released: true,
};

/**
 * E2E-only：暂停已经读取完成、但尚未返回给 renderer join 的 membership 快照。
 * TSL18 必须确定性制造“旧 running 快照在 Stop 终态之后返回”的窗口；
 * 真实 SQLite 太快，不能用 sleep 碰运气。入口只由受保护的 window.__testActions 暴露。
 */
export function armTaskListMembershipRefreshHoldForE2E(): void {
  if (activeTaskListMembershipRefreshHold) {
    throw new Error("task list membership refresh hold 已经启动");
  }
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  activeTaskListMembershipRefreshHold = { released, release };
  taskListMembershipRefreshHoldState = {
    armed: true,
    enteredCallCount: 0,
    released: false,
  };
  rowsByService = new WeakMap();
}

export function releaseTaskListMembershipRefreshHoldForE2E(): void {
  const hold = activeTaskListMembershipRefreshHold;
  if (!hold) {
    return;
  }
  activeTaskListMembershipRefreshHold = null;
  taskListMembershipRefreshHoldState = {
    ...taskListMembershipRefreshHoldState,
    armed: false,
    released: true,
  };
  hold.release();
}

export function getTaskListMembershipRefreshHoldStateForE2E(): TaskListMembershipRefreshHoldState {
  return { ...taskListMembershipRefreshHoldState };
}

async function holdTaskListMembershipRefreshResultForE2E(): Promise<void> {
  const hold = activeTaskListMembershipRefreshHold;
  if (!hold) {
    return;
  }
  taskListMembershipRefreshHoldState = {
    ...taskListMembershipRefreshHoldState,
    enteredCallCount: taskListMembershipRefreshHoldState.enteredCallCount + 1,
  };
  await hold.released;
}

// 重连换代理即换缓存。分组视图自带结构与行的联合缓存，不再单独缓存行。
let rowsByService = new WeakMap<TaskListService, Map<string, Promise<ZCodeTaskMeta[]>>>();
const MAX_CACHE_KEYS = 8;

async function readRows(service: TaskListService, scopes: WorkspaceScope[]) {
  // listTasks 已按工作区排除置顶、归档和删除。跨工作区再按裸 taskId 排除会误删同名行。
  const lists = await Promise.all(scopes.map((scope) => service.listTasks(scope)));
  if (activeTaskListMembershipRefreshHold) await holdTaskListMembershipRefreshResultForE2E();
  return lists.length === 1 ? lists[0]! : lists.flat();
}

export function fetchWorkspaceTaskRows({
  service,
  scopes,
  cacheKey,
}: {
  service: TaskListService;
  scopes: WorkspaceScope[];
  cacheKey?: string;
}): Promise<ZCodeTaskMeta[]> {
  if (cacheKey === undefined) return readRows(service, scopes);
  let cache = rowsByService.get(service);
  if (!cache) {
    cache = new Map();
    rowsByService.set(service, cache);
  }
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const rows = readRows(service, scopes);
  cache.set(cacheKey, rows);
  rows.catch(() => {
    // 淘汰后同一版本可重新请求，迟到的失败不能移除新请求。
    if (cache.get(cacheKey) === rows) cache.delete(cacheKey);
  });
  if (cache.size > MAX_CACHE_KEYS) cache.delete(cache.keys().next().value!);
  return rows;
}
