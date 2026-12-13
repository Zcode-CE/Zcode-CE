import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  IWindowControllerService,
  IZCodeTaskService,
  WindowHostControllerTaskListItem,
  ZCodeTaskListItem,
  ZCodeTaskListKind,
  ZCodeTaskListQuery,
  ZCodeTaskListResult,
  ZCodeTaskListWorkspaceScope,
} from "@zcode/services";
import { logger } from "@/logger.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { compareZCodeTaskListItems } from "@/lib/taskListOrdering.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { buildUnreadTaskQuery, unreadTaskKey } from "@/lib/unreadTaskCount.js";
import { attachTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import { stabilizeTaskListItems } from "@/v4/taskListItemStabilization.js";
import { getWindowControllerTaskListRegistry } from "@/v4/windowControllerTaskListRegistry.js";

export type GlobalTaskListItem = ZCodeTaskListItem & Partial<WindowHostControllerTaskListItem>;
type GlobalListTab = Pick<
  WorkspaceTabState,
  "workspacePath" | "workspaceIdentity" | "remoteSessionId" | "remoteTarget"
>;
type TaskEndpoint = Pick<IZCodeTaskService, "listTaskList" | "onDynamicWorkspaceEvent">;
type RemoteSessions = Record<string, { services: { zcodeTaskService: TaskEndpoint } }>;

export function isGlobalTaskOffline(item: GlobalTaskListItem, remoteSessionId?: string): boolean {
  return (
    item.sourceAvailability === "offline" ||
    Boolean(item.remoteSessionId && item.remoteSessionId !== remoteSessionId)
  );
}

interface GlobalTaskListSource {
  scopes: ZCodeTaskListWorkspaceScope[];
  sessions: Map<string, string>;
  generation: string;
}

interface GlobalTaskListObserver {
  refresh(): Promise<void>;
  dispose(): void;
}

export function buildGlobalTaskListSource(
  tabs: readonly GlobalListTab[],
  sessionByIdentity?: Record<string, string>,
): GlobalTaskListSource {
  const unique = new Map<string, GlobalListTab>();
  for (const tab of tabs) {
    // 未完成身份绑定的远端历史不能落进同路径的本机查询。
    if ((tab.remoteTarget || tab.remoteSessionId) && !tab.workspaceIdentity?.trim()) continue;
    const key = buildTaskWorkspaceKey(tab.workspacePath, tab.workspaceIdentity);
    if (!unique.has(key) || tab.remoteSessionId) unique.set(key, tab);
  }
  const scopes: ZCodeTaskListWorkspaceScope[] = [];
  const sessions = new Map<string, string>();
  // 标签顺序不影响查询；session 换代必须丢弃旧快照，但不能改变工作区或角标的身份。
  for (const key of [...unique.keys()].sort()) {
    const tab = unique.get(key)!;
    const workspaceIdentity = tab.workspaceIdentity?.trim();
    scopes.push({
      workspacePath: tab.workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
    const sessionId =
      tab.remoteSessionId ?? (workspaceIdentity && sessionByIdentity?.[workspaceIdentity]);
    if (sessionId) sessions.set(key, sessionId);
  }
  return { scopes, sessions, generation: JSON.stringify([scopes, [...sessions]]) };
}

interface WebQueryShard {
  service: TaskEndpoint;
  query: ZCodeTaskListQuery;
  remoteSessionId?: string;
  snapshot?: ZCodeTaskListResult;
}

function buildWebShards(
  source: GlobalTaskListSource,
  query: ZCodeTaskListQuery,
  base: TaskEndpoint,
  remoteSessions?: RemoteSessions,
): WebQueryShard[] {
  const shards = new Map<string | undefined, WebQueryShard>();
  for (const scope of query.workspaceScopes) {
    const remoteSessionId = scope.workspaceIdentity
      ? source.sessions.get(scope.workspaceIdentity)
      : undefined;
    const service = scope.workspaceIdentity
      ? remoteSessionId && remoteSessions?.[remoteSessionId]?.services.zcodeTaskService
      : base;
    if (!service) continue;
    let shard = shards.get(remoteSessionId);
    if (!shard) {
      shard = { service, query: { ...query, workspaceScopes: [] }, remoteSessionId };
      shards.set(remoteSessionId, shard);
    }
    shard.query.workspaceScopes.push(scope);
  }
  return [...shards.values()];
}

function mergeWebResults(
  shards: WebQueryShard[],
  results: PromiseSettledResult<ZCodeTaskListResult>[],
  query: ZCodeTaskListQuery,
): ZCodeTaskListResult {
  const items: GlobalTaskListItem[] = [];
  let total = 0;
  let hasMore = false;
  for (const [index, result] of results.entries()) {
    const shard = shards[index]!;
    if (result.status === "fulfilled") shard.snapshot = result.value;
    if (!shard.snapshot) continue;
    total += shard.snapshot.total;
    hasMore ||= shard.snapshot.hasMore;
    for (const item of shard.snapshot.items) {
      items.push({
        ...item,
        remoteSessionId: shard.remoteSessionId,
        sourceAvailability: result.status === "rejected" ? "offline" : "online",
      });
    }
  }
  // 先合并各 endpoint 的前 N 条，再在同一排序下取窗口前 N 条。
  if (shards.length > 1) items.sort((a, b) => compareZCodeTaskListItems(a, b, query.sortBy));
  if (query.limit != null && items.length > query.limit) {
    items.length = query.limit;
    hasMore = true;
  }
  return { items, total, hasMore };
}

let manualRefreshSerial = 0;

/** 桌面复用 Controller 订阅与查询；Web 没有窗口控制器，从当前连接读任务索引。 */
export function observeGlobalTaskList(params: {
  source: GlobalTaskListSource;
  query: ZCodeTaskListQuery;
  taskListVersionSignature: string;
  service: TaskEndpoint;
  remoteSessions?: RemoteSessions;
  controller?: IWindowControllerService;
  onResult: (result: ZCodeTaskListResult) => void;
  onError: (error: unknown) => void;
}): GlobalTaskListObserver {
  const { query, source, service } = params;
  const registry = params.controller
    ? getWindowControllerTaskListRegistry(params.controller)
    : null;
  const queryKey = JSON.stringify(query);
  const shards = registry ? [] : buildWebShards(source, query, service, params.remoteSessions);
  let disposed = false;
  let serial = 0;
  let lastRequest: Promise<ZCodeTaskListResult> | undefined;
  async function load(manual = false) {
    if (disposed) return;
    if (query.workspaceScopes.length === 0) {
      params.onResult({ items: [], total: 0, hasMore: false });
      return;
    }
    let requestId = serial;
    try {
      let result: ZCodeTaskListResult;
      let failed: PromiseRejectedResult | undefined;
      if (registry) {
        const request = registry.list(
          queryKey,
          {
            controllerRevision: registry.getRevision(),
            taskListVersionSignature: params.taskListVersionSignature,
            workspaceSourceGenerationSignature: source.generation,
            ...(manual ? { manualRefreshSerial: ++manualRefreshSerial } : {}),
          },
          query,
        );
        // 无关帧命中同一 Promise 时，连结果合并和状态更新都不重做。
        if (request === lastRequest) return;
        lastRequest = request;
        requestId = ++serial;
        result = await request;
      } else {
        requestId = ++serial;
        if (shards.length === 1 && !shards[0]!.remoteSessionId) {
          result = await service.listTaskList(shards[0]!.query);
        } else {
          const responses = await Promise.allSettled(
            shards.map((shard) => shard.service.listTaskList(shard.query)),
          );
          if (disposed || requestId !== serial) return;
          failed = responses.find((row) => row.status === "rejected");
          result = mergeWebResults(shards, responses, query);
        }
      }
      if (disposed || requestId !== serial) return;
      if (!query.onlyUnread && source.sessions.size === 0) {
        params.onResult(result);
        return;
      }
      const seen = query.onlyUnread ? new Set<string>() : null;
      const items = (result.items as GlobalTaskListItem[]).filter((item) => {
        if (item.remoteSessionId && item.sourceAvailability !== "offline") {
          const current = source.sessions.get(
            buildTaskWorkspaceKey(item.workspacePath, item.workspaceIdentity),
          );
          if (current && item.remoteSessionId !== current) return false;
        }
        if (!seen) return true;
        const key = unreadTaskKey(item);
        if (typeof item.unreadAt !== "number" || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      params.onResult({
        items,
        total: result.total - (result.items.length - items.length),
        hasMore: result.hasMore,
      });
      if (failed) params.onError(failed.reason);
    } catch (error) {
      if (!disposed && requestId === serial) params.onError(error);
    }
  }
  const unsubscribe = source.scopes.length ? registry?.subscribe(() => void load()) : undefined;
  const subscriptions = shards.flatMap((shard) =>
    shard.query.workspaceScopes.map((scope) =>
      shard.service.onDynamicWorkspaceEvent(scope)((event) => {
        if (
          event.type === "workspace_task_list_changed" &&
          buildTaskWorkspaceKey(event.workspacePath, event.workspaceIdentity) ===
            buildTaskWorkspaceKey(scope.workspacePath, scope.workspaceIdentity)
        ) {
          void load();
        }
      }),
    ),
  );
  void load();
  return {
    refresh: () => load(true),
    dispose() {
      disposed = true;
      unsubscribe?.();
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
}

const EMPTY_ITEMS: GlobalTaskListItem[] = [];

export function useGlobalTaskList(params: {
  kind: ZCodeTaskListKind;
  workspaceTabs: WorkspaceTabState[];
  sortBy: "created" | "updated";
  searchQuery: string;
  expanded: boolean;
  collapsedLimit: number;
  onlyUnread?: boolean;
}) {
  const { windowControllerService: controller, zcodeTaskService: service } =
    useBaseWorkspaceServices();
  const remoteSessions = useRemoteWorkspaceSessionStore((state) =>
    controller ? undefined : state.sessionsById,
  );
  const remoteBindings = useRemoteWorkspaceSessionStore((state) =>
    controller ? undefined : state.sessionIdByWorkspaceIdentity,
  );
  const currentSource = useMemo(
    () => buildGlobalTaskListSource(params.workspaceTabs, remoteBindings),
    [params.workspaceTabs, remoteBindings],
  );
  // 值签名等价时复用查询，避免父级重建同值标签触发刷新循环。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const source = useMemo(() => currentSource, [currentSource.generation, remoteSessions]);
  const taskListVersionSignature = useZCodeSessionStore((state) =>
    params.onlyUnread
      ? ""
      : JSON.stringify(
          source.scopes.map(
            (scope) =>
              state.workspaces[buildTaskWorkspaceKey(scope.workspacePath, scope.workspaceIdentity)]
                ?.taskListVersion ?? 0,
          ),
        ),
  );
  const search = params.searchQuery.trim() || undefined;
  const limit = params.expanded ? undefined : params.collapsedLimit;
  const query = useMemo<ZCodeTaskListQuery>(
    () =>
      params.onlyUnread
        ? buildUnreadTaskQuery(source.scopes)
        : {
            kind: params.kind,
            workspaceScopes: source.scopes,
            sortBy: params.sortBy,
            search,
            limit,
          },
    [limit, params.kind, params.onlyUnread, params.sortBy, search, source],
  );
  const owner = controller ?? service;
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner;
    source: typeof source;
    query: ZCodeTaskListQuery;
    items: GlobalTaskListItem[];
    total: number;
    hasMore: boolean;
    failed: boolean;
  }>();
  const matchesView = useCallback(
    (previous: typeof snapshot) =>
      previous?.source === source &&
      previous.owner === owner &&
      previous.query.kind === query.kind &&
      previous.query.onlyUnread === query.onlyUnread &&
      previous.query.search === query.search,
    [owner, query, source],
  );
  const observer = useRef<GlobalTaskListObserver | null>(null);
  useEffect(() => {
    const current = observeGlobalTaskList({
      source,
      query,
      service,
      controller,
      taskListVersionSignature,
      remoteSessions,
      onResult(result) {
        const incoming = (result.items as GlobalTaskListItem[]).map((item) =>
          item.activity ? attachTaskListRowActivity(item, item.activity) : item,
        );
        setSnapshot((previous) => {
          const items = stabilizeTaskListItems(
            previous?.owner === owner && previous.source === source ? previous.items : EMPTY_ITEMS,
            incoming,
          );
          if (
            previous?.query === query &&
            previous.owner === owner &&
            previous.items === items &&
            previous.total === result.total &&
            previous.hasMore === result.hasMore &&
            !previous.failed
          )
            return previous;
          return {
            source,
            owner,
            query,
            items,
            total: result.total,
            hasMore: result.hasMore,
            failed: false,
          };
        });
      },
      onError(error) {
        logger.error(`[useGlobalTaskList] 加载 ${query.kind} 列表失败`, error);
        setSnapshot((previous) =>
          previous && matchesView(previous)
            ? { ...previous, query, failed: true }
            : { source, owner, query, items: EMPTY_ITEMS, total: 0, hasMore: false, failed: true },
        );
      },
    });
    observer.current = current;
    return () => {
      current.dispose();
      observer.current = null;
    };
  }, [
    controller,
    matchesView,
    owner,
    query,
    service,
    source,
    taskListVersionSignature,
    remoteSessions,
  ]);
  const refresh = useCallback(async () => {
    await observer.current?.refresh();
  }, []);
  // 旧连接、旧视图或旧搜索词的结果不能在下一轮查询期间继续承担点击与删除操作。
  const visible = matchesView(snapshot) ? snapshot : null;
  const loading = source.scopes.length > 0 && visible?.query !== query;
  return {
    items: visible?.items ?? EMPTY_ITEMS,
    total: visible?.total ?? 0,
    hasMore: visible?.hasMore ?? false,
    loading,
    failed: visible?.failed ?? false,
    syncingRemoteWorkspaces: loading && source.sessions.size > 0,
    refresh,
  };
}
