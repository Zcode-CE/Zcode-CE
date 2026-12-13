import { createConfig } from "@zcode/adapters/config";
import { openStartupSqliteSessionStore } from "@zcode/adapters/storage";
import type { SessionInfo } from "@zcode/contracts";
import type { ListZCodeSessionsOptions, ResolveLatestSessionOptions } from "./app/types.js";
import { getSessionDbPath, isClosableSessionStore } from "./app/session-store.js";
import {
  listProjectSessions,
  processSessionWorkspace,
  resolveSessionProject,
} from "./app/session-ownership.js";

export async function resolveLatestSession(
  options: ResolveLatestSessionOptions,
): Promise<SessionInfo | null> {
  const sessions = await listZCodeSessions({ ...options, limit: 1 });
  return sessions[0] ?? null;
}

export async function listZCodeSessions(
  options: ListZCodeSessionsOptions = {},
): Promise<SessionInfo[]> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = openStartupSqliteSessionStore({ dbPath: getSessionDbPath(configResult) });
  }

  try {
    const project = await resolveSessionProject(
      processSessionWorkspace(options.directory, options.env),
      options.env,
    );
    return await listProjectSessions(sessionStore, project, options.env, {
      limit: options.limit ?? 50,
      roots: true,
    });
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) {
      sessionStore.close();
    }
  }
}
