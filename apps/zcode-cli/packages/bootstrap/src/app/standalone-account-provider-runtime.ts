// Modified by ZCode: 适配 zai-org/ZCode 82a618d4 (Apache-2.0) 的手工/OAuth 来源选择，保留 CE 坏键隔离。
import { createHash } from "node:crypto";
import {
  SHARED_ZCODE_CREDENTIAL_KEYS as keys,
  type SharedZCodeCredentialStore,
} from "@zcode/adapters/auth";
import type { HttpClientPort } from "@zcode/contracts";
import type { ProviderRuntimeHeadersPort } from "@zcode/core";
import {
  createAccountProviderConfigSnapshot,
  ProviderConfig,
  ProviderConfigMap,
  ZhipuAccountAccessConfig,
  type AccountProviderConfigSnapshot,
  type ProviderConfigLayerSnapshot,
} from "@zcode/provider";
import {
  NodeZCodeBuiltinProviderConfigSource,
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
} from "@zcode/provider-node";
import { ProjectAccessTokenError, type ProviderFamilyDomain } from "@zcode/shared";
import type { UnreadableCredential } from "@zcode/shared/credential-security";
import {
  createStandaloneProjectTokenOwner,
  type StandaloneOAuthConnection,
  type StandaloneTokenStore,
} from "./standalone-project-token.js";

interface StandaloneCodingPlanProvider {
  readonly family: ProviderFamilyDomain;
  readonly modelId: string;
  readonly providerId: string;
}

export async function readStandaloneCodingPlanProviders(
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly StandaloneCodingPlanProvider[]> {
  return (await readStandaloneCodingPlanCatalog(env)).providers;
}

async function readStandaloneCodingPlanCatalog(
  env: Readonly<Record<string, string | undefined>>,
  config?: Pick<ProviderConfigLayerSnapshot, "revision" | "providers">,
): Promise<{
  readonly zcodeBuiltinRevision: string;
  readonly providers: readonly StandaloneCodingPlanProvider[];
}> {
  if (config)
    return {
      zcodeBuiltinRevision: config.revision,
      providers: config.providers.entries().flatMap(([providerId, provider]) => {
        const access = provider.access;
        const modelId = provider.builtinModelIds?.find((candidate) => candidate.trim())?.trim();
        return access?.type === "zhipu-account" &&
          access.mode === "individual-coding-plan" &&
          access.accountType &&
          modelId
          ? [{ family: access.accountType, modelId, providerId }]
          : [];
      }),
    };
  const filePath = env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  if (!filePath) {
    throw new Error(`${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV} is required for login`);
  }
  const source = new NodeZCodeBuiltinProviderConfigSource({
    bundledFilePath: filePath,
    watch: false,
  });
  try {
    const snapshot = await source.read();
    return readStandaloneCodingPlanCatalog(env, snapshot);
  } finally {
    source.dispose();
  }
}

export async function resolveStandaloneCodingPlanProvider(
  family: ProviderFamilyDomain,
  env: Readonly<Record<string, string | undefined>>,
): Promise<StandaloneCodingPlanProvider> {
  const matches = (await readStandaloneCodingPlanProviders(env)).filter(
    (provider) => provider.family === family,
  );
  if (matches.length !== 1) {
    throw new Error(
      `ZCode Built-in Config 必须为 ${family} 声明唯一 Individual Coding Plan Provider`,
    );
  }
  return matches[0]!;
}

export function standaloneAccountIdentityCredentialKey(providerId: string): string {
  const normalized = providerId.trim();
  if (!normalized) throw new Error("Standalone Account Provider ID 不能为空");
  return `account-provider:${normalized}:identity`;
}

export function standaloneAccountAuthSourceCredentialKey(providerId: string): string {
  return `account-provider:${providerId.trim()}:auth-source`;
}

/** Standalone Credential Store 私有键；不得进入 Provider Config、Model 或 Protocol。 */
export function standaloneAccountProviderCredentialKey(input: {
  readonly providerId: string;
  readonly accountIdentity: string;
}): string {
  const providerId = input.providerId.trim();
  const accountIdentity = input.accountIdentity.trim();
  if (!providerId) throw new Error("Standalone Account Provider ID 不能为空");
  if (!accountIdentity) throw new Error("Standalone Account Identity 不能为空");
  return `account-provider:coding-plan:${providerId}:account:${encodeURIComponent(accountIdentity)}:api-key`;
}

/** 没有账号 Profile 的手工 Key 登录使用稳定、不可逆的连接身份。 */
export function createStandaloneAccountIdentityFromSecret(secret: string): string {
  const normalized = secret.trim();
  if (!normalized) throw new Error("Standalone Account Secret 不能为空");
  return `key-${createHash("sha256").update(normalized).digest("hex").slice(0, 24)}`;
}

type Connection =
  | StandaloneOAuthConnection
  | { readonly source: "manual"; readonly apiKey: string };

/** Host 换号会更新共享 profile 而不改 CLI identity；不能拿账号 B 的 access 复用 A 的项目位置。 */
function profileIdentity(family: ProviderFamilyDomain, raw: string): string | undefined {
  let profile: unknown;
  try {
    profile = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!profile || typeof profile !== "object") return undefined;
  const id =
    family === "zai" && "user_id" in profile
      ? profile.user_id
      : "id" in profile &&
          "username" in profile &&
          typeof profile.username === "string" &&
          "displayName" in profile &&
          typeof profile.displayName === "string"
        ? profile.id
        : undefined;
  if (typeof id !== "string" || !id.trim() || id.trim() === "unknown") return undefined;
  return id.trim();
}

/**
 * 先按来源选择，再在同一份记录中复核来源、身份和实际凭据。不能先解密所有 Key 再分支：
 * 旧派生 Key 损坏会阻断 OAuth；反过来坏 OAuth 也不能阻断明确选择的手工 Key。
 */
async function readConnections(
  store: Pick<SharedZCodeCredentialStore, "loadMany">,
  providers: readonly Pick<StandaloneCodingPlanProvider, "family" | "providerId">[],
  unreadable?: Map<string, UnreadableCredential>,
): Promise<Map<string, Connection>> {
  const selectors = providers.map(({ providerId, family }) => ({
    providerId,
    family,
    identityKey: standaloneAccountIdentityCredentialKey(providerId),
    sourceKey: standaloneAccountAuthSourceCredentialKey(providerId),
  }));
  const selection = await store.loadMany(
    selectors.flatMap(({ identityKey, sourceKey }) => [identityKey, sourceKey]),
    unreadable,
  );
  const requested = new Set<string>();
  const candidates = selectors.flatMap(({ providerId, family, identityKey, sourceKey }) => {
    const accountIdentity = selection[identityKey]?.trim();
    const source = selection[sourceKey];
    // 未标记的旧记录只能使用同平台的登录态，绝不把来源未知的 Secret 当作手工 Key。
    if (!accountIdentity || (source !== null && source !== "manual" && source !== "oauth"))
      return [];
    const credentialKey =
      source === "manual"
        ? standaloneAccountProviderCredentialKey({ providerId, accountIdentity })
        : family === "zai"
          ? keys.zaiAccessToken
          : keys.bigmodelAccessToken;
    const profileKey = family === "zai" ? keys.zaiUserInfo : keys.bigmodelUserInfo;
    const group = [identityKey, sourceKey, credentialKey];
    if (source !== "manual") {
      group.push(profileKey, keys.sessionRevision);
      if (family === "bigmodel") group.push(keys.zcodeJwtToken);
    }
    for (const key of group) requested.add(key);
    return [
      {
        providerId,
        family,
        identityKey,
        sourceKey,
        accountIdentity,
        source,
        credentialKey,
        profileKey,
        group,
      },
    ];
  });
  const result = new Map<string, Connection>();
  if (!requested.size) return result;
  const values = await store.loadMany([...requested], unreadable);
  for (const {
    providerId,
    family,
    identityKey,
    sourceKey,
    accountIdentity,
    source,
    credentialKey,
    profileKey,
    group,
  } of candidates) {
    if (values[identityKey] !== selection[identityKey] || values[sourceKey] !== source) continue;
    const credential = values[credentialKey]?.trim();
    if (!credential || group.some((key) => unreadable?.has(key))) continue;
    if (source === "manual") {
      result.set(providerId, { source, apiKey: credential });
      continue;
    }
    const accessToken = credential.replace(/^Bearer\s+/i, "");
    // 旧 BigModel 可能把共享 ZCode JWT 复制进 access。它只供 Start 等通道使用，不能发给业务端。
    if (
      family === "bigmodel" &&
      accessToken === values[keys.zcodeJwtToken]?.trim().replace(/^Bearer\s+/i, "")
    )
      continue;
    const profile = values[profileKey];
    // 仅 profile 确实缺失的旧登录可以继续；没有可信主体就不能跨代次读写定位缓存。
    const id = profile === null ? accountIdentity : profileIdentity(family, profile);
    if (!id) continue;
    result.set(providerId, {
      source: "oauth",
      providerId,
      family,
      accountIdentity: id,
      accessToken: credential,
      persistLocation: profile !== null,
      expected: Object.fromEntries(group.map((key) => [key, values[key]])),
    });
  }
  return result;
}

export async function readStandaloneAccountProviderConfigSnapshot(
  credentialStore: Pick<SharedZCodeCredentialStore, "loadMany">,
  env: Readonly<Record<string, string | undefined>>,
  config?: Pick<ProviderConfigLayerSnapshot, "revision" | "providers">,
): Promise<AccountProviderConfigSnapshot> {
  const catalog = await readStandaloneCodingPlanCatalog(env, config);
  const configuredProviders = catalog.providers;
  const unreadable = new Map<string, UnreadableCredential>();
  const connections = await readConnections(credentialStore, configuredProviders, unreadable);
  const providers = new ProviderConfigMap(
    configuredProviders.map(({ providerId }) => {
      if (!connections.has(providerId)) {
        // 账号 Overlay 缺少成员表示“不覆盖”，不能表达账号已断开；必须显式
        // entitled=false，才能让 Built-in 账号 Provider 在凭据删除后从 Registry 退出。
        return [
          providerId,
          new ProviderConfig({
            access: new ZhipuAccountAccessConfig({ entitled: false }),
          }),
        ] as const;
      }
      return [
        providerId,
        new ProviderConfig({
          access: new ZhipuAccountAccessConfig({ entitled: true }),
        }),
      ] as const;
    }),
  );
  if (!connections.size) {
    const failure = unreadable.values().next().value;
    if (failure) throw failure.toError();
  }
  return createAccountProviderConfigSnapshot(catalog.zcodeBuiltinRevision, providers);
}

export async function hasStandaloneCodingPlanAccess(
  credentialStore: Pick<SharedZCodeCredentialStore, "loadMany">,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return (await readStandaloneAccountProviderConfigSnapshot(credentialStore, env)).providers
    .entries()
    .some(([, provider]) =>
      provider.access?.type === "zhipu-account" ? provider.access.entitled === true : false,
    );
}

export function createStandaloneProviderRuntimeHeadersPort(
  credentialStore: StandaloneTokenStore,
  env: Readonly<Record<string, string | undefined>>,
  httpClient?: HttpClientPort,
): ProviderRuntimeHeadersPort & {
  clearProjectTokens(): void;
  invalidateChangedCredentials(): Promise<void>;
} {
  const tokens = createStandaloneProjectTokenOwner(credentialStore, env, httpClient);
  let generation = 0;
  return {
    clearProjectTokens() {
      // 清理也可能发生在读取凭据、尚未建立签发 client 时。
      generation++;
      tokens.clearProjectTokens();
    },
    invalidateChangedCredentials: tokens.invalidateChangedCredentials,
    shouldRefreshBeforeModelRequest() {
      return true;
    },
    async refreshBeforeModelRequest(input) {
      input.abortSignal?.throwIfAborted();
      const providerId = input.providerId.trim();
      const access = input.accountAccess;
      if (!access || access.mode !== "individual-coding-plan") {
        throw new Error(`Standalone Account Provider 请求身份无效: ${providerId}`);
      }
      const family = access.accountType;
      const started = generation;
      const connections = await readConnections(credentialStore, [{ providerId, family }]);
      input.abortSignal?.throwIfAborted();
      if (started !== generation)
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      const connection = connections.get(providerId);
      if (connection?.source !== "oauth") tokens.disconnect(providerId);
      if (!connection) {
        throw new Error(
          `Coding Plan credentials unavailable. Run zcode login ${family} or configure a manual API key with /login.`,
        );
      }
      const apiKey =
        connection.source === "manual"
          ? connection.apiKey
          : await tokens.resolve(connection, input.traceContext, input.abortSignal);
      input.abortSignal?.throwIfAborted();
      return { headersApplied: true, requestAuth: { apiKey } };
    },
  };
}
