// Modified by ZCode: 参考 zai-org/ZCode 82a618d4 (Apache-2.0) 的 standalone-account-provider-runtime.ts，
// 使用 CE 整组凭据快照与写锁内代次守卫，不向 Host 协议增加字段。
import {
  createCodingPlanApiKeyResolver,
  type CodingPlanApiKeyResolver,
  type SharedZCodeCredentialStore,
} from "@zcode/adapters/auth";
import type { EnvRecord } from "@zcode/adapters/model";
import type { HttpClientPort, TraceContext } from "@zcode/contracts";
import { ProjectAccessTokenError, type ProviderFamilyDomain } from "@zcode/shared";
import { createCliAuthHttpClient } from "../auth-http.js";

export type StandaloneTokenStore = Pick<
  SharedZCodeCredentialStore,
  "load" | "loadMany" | "updateMany" | "recoverUnreadable"
>;

export interface StandaloneOAuthConnection {
  readonly source: "oauth";
  readonly providerId: string;
  readonly family: ProviderFamilyDomain;
  readonly accountIdentity: string;
  readonly accessToken: string;
  readonly persistLocation: boolean;
  readonly expected: Readonly<Record<string, string | null>>;
}

function matches(
  expected: StandaloneOAuthConnection["expected"],
  values: StandaloneOAuthConnection["expected"],
) {
  return Object.keys(expected).every((key) => expected[key] === values[key]);
}

/** 登录状态由共享凭据库拥有；仅在这里保留当前签发的比较依据，令牌缓存只在共享 client 内。 */
export function createStandaloneProjectTokenOwner(
  store: StandaloneTokenStore,
  env: EnvRecord,
  httpClient?: HttpClientPort,
) {
  const active = new Map<
    string,
    {
      providerId: string;
      expected: StandaloneOAuthConnection["expected"];
      resolver: CodingPlanApiKeyResolver;
    }
  >();
  function disconnect(providerId: string) {
    active.get(providerId)?.resolver.clear();
    active.delete(providerId);
  }
  function clearProjectTokens() {
    for (const providerId of active.keys()) disconnect(providerId);
  }
  function bind(connection: StandaloneOAuthConnection) {
    const { providerId, expected } = connection;
    const previous = active.get(providerId);
    if (previous && matches(previous.expected, expected)) return previous;
    disconnect(providerId);
    httpClient ??= createCliAuthHttpClient(env);
    const write = async (key: string, value: string | null, assertCurrent?: () => void) => {
      // 跨进程换号没有本地变更通知。用同一凭据锁核对登录快照，防止迟到的定位覆盖新登录。
      if (!(await store.updateMany({ [key]: value }, { expected, assertCurrent }))) {
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      }
    };
    const resolver = createCodingPlanApiKeyResolver({
      env,
      httpClient,
      locationStore: connection.persistLocation
        ? {
            load: (key) => store.load(key),
            recoverUnreadable: (key, assertCurrent) => store.recoverUnreadable(key, assertCurrent),
            save: write,
            delete: (key, assertCurrent) => write(key, null, assertCurrent),
          }
        : undefined,
    });
    const current = { providerId, expected, resolver };
    active.set(providerId, current);
    return current;
  }
  async function invalidateChangedCredentials() {
    if (!active.size) return;
    // 写入项目定位也会触发通知，不能据此把正在签发的同一登录清掉。
    const snapshots = [...active.values()];
    const values = await store.loadMany(
      snapshots.flatMap(({ expected }) => Object.keys(expected)),
      new Map(),
    );
    for (const snapshot of snapshots) {
      if (active.get(snapshot.providerId) === snapshot && !matches(snapshot.expected, values)) {
        disconnect(snapshot.providerId);
      }
    }
  }
  return {
    clearProjectTokens,
    disconnect,
    invalidateChangedCredentials,
    async resolve(
      connection: StandaloneOAuthConnection,
      trace: TraceContext,
      signal?: AbortSignal,
    ) {
      const { providerId, family, accountIdentity, accessToken } = connection;
      const current = bind(connection);
      const result = await current.resolver
        .resolve({ family, accessToken, accountIdentity, trace }, { signal })
        .catch((error: unknown) => ({ error }));
      signal?.throwIfAborted();
      if (active.get(providerId) !== current)
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      // 其他进程写盘没有进程内通知。交付前再读一次同组键，不能把迟到结果交给新登录，
      // 也不能让旧请求清除已经替换的缓存。
      const values = await store.loadMany(Object.keys(current.expected));
      if (active.get(providerId) !== current)
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      if (!matches(current.expected, values)) {
        disconnect(providerId);
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      }
      signal?.throwIfAborted();
      if (typeof result === "string") return result;
      // 旧 Z.AI CLI 落盘的是原始 OAuth 而非业务 token；仅当前登录明确 401 才引导重登，不清库。
      const { error } = result;
      if (
        family === "zai" &&
        error instanceof Error &&
        "code" in error &&
        error.code === "project_token_http_401"
      )
        throw new Error(
          "Z.AI rejected the login credential. Run zcode login zai to sign in again.",
        );
      throw error;
    },
  };
}
