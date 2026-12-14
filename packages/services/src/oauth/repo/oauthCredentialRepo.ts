import { zaiUserProfile } from "../oauthProfileSchema.js";
import type {
  OAuthLoginAttribution,
  OAuthProviderId,
  OAuthTokenSet,
  OAuthUserProfile,
} from "@zcode/shared";
import { BIGMODEL_PROVIDER_ID, isCredentialDecryptError, ZAI_PROVIDER_ID } from "@zcode/shared";
import type { UnreadableCredential } from "@zcode/shared/credential-security";
import {
  OAUTH_SESSION_REVISION_KEY,
  type OAuthSessionCredentialService,
} from "../../credential/credential.js";
import { commitCredentialSessionChange } from "../../credential/credentialSessionRevision.js";
import { createServiceLogger } from "../../logger/serviceLogger.js";

const ACTIVE_PROVIDER_KEY = "oauth:active_provider";
const LOGIN_ATTRIBUTION_KEY = "oauth:login_attribution";
const ZCODE_JWT_TOKEN_KEY = "zcodejwttoken";
const KNOWN_OAUTH_PROVIDER_IDS = [BIGMODEL_PROVIDER_ID, ZAI_PROVIDER_ID] as const;
const log = createServiceLogger("oauthCredentialRepo");

interface OAuthCredentialRepoOptions {
  providerIds?: readonly OAuthProviderId[];
}

/** 不可读键只参与锁内比较，不能与「不存在」混用。 */
export interface OAuthCredentialSnapshot {
  readonly values: Readonly<Record<string, string | null>>;
  readonly unreadable: ReadonlyMap<string, UnreadableCredential>;
}

function unreadableSessionError(failure: UnreadableCredential): Error {
  const error = failure.toError();
  error.message +=
    "。请重新登录；如需退出全部账号，可在使用同一数据目录的 CLI 中执行 zcode logout。";
  return error;
}

function assertReadable(snapshot: OAuthCredentialSnapshot, key: string): void {
  const failure = snapshot.unreadable.get(key);
  if (failure) throw unreadableSessionError(failure);
}

/**
 * 单个 provider 的字段级变更：`undefined` = 本次不动该字段，`null` = 清除。
 * tokenSet 覆盖 access/refresh 与共享的 zcode JWT，profile 覆盖 user_info。
 */
export interface OAuthProviderSessionChange {
  readonly provider: OAuthProviderId;
  readonly tokenSet?: OAuthTokenSet | null;
  readonly profile?: OAuthUserProfile | null;
}

/**
 * 一次会话提交的字段级增量（登录、刷新、切号、登出、恢复都走它）。
 *
 * providers 按数组顺序应用：登录先清旧 provider 再写新 token，共享的 zcodejwttoken
 * 才不会在切换过程中被自己的清理删掉。
 */
export interface OAuthSessionChange {
  readonly activeProvider?: OAuthProviderId | null;
  readonly providers?: readonly OAuthProviderSessionChange[];
}

function accessTokenKey(provider: OAuthProviderId): string {
  return `oauth:${provider}:access_token`;
}

function businessAccessKeys(provider: OAuthProviderId): string[] {
  const key = accessTokenKey(provider);
  return provider === BIGMODEL_PROVIDER_ID ? [key, ZCODE_JWT_TOKEN_KEY] : [key];
}

function businessAccessToken(
  values: Readonly<Record<string, string | null>>,
  provider: OAuthProviderId,
): string | null {
  const access = values[accessTokenKey(provider)]?.trim().replace(/^Bearer\s+/i, "");
  if (!access) return null;
  if (provider !== BIGMODEL_PROVIDER_ID) return access;
  // 旧 BigModel 登录可能把平台 JWT 当成业务凭据写入；只能用同一快照判断，不能分两次读。
  const jwt = values[ZCODE_JWT_TOKEN_KEY]?.trim().replace(/^Bearer\s+/i, "");
  return access === jwt ? null : access;
}

export async function loadOAuthBusinessAccessToken(
  credentials: Pick<OAuthSessionCredentialService, "loadMany">,
  provider: OAuthProviderId,
): Promise<string | null> {
  return businessAccessToken(await credentials.loadMany(businessAccessKeys(provider)), provider);
}

/** PAT 签发后的远端查询也可能横跨命令行或另一 Host 的重新登录。 */
export async function withOAuthSessionRevision<T>(
  store: Pick<OAuthSessionCredentialService, "load">,
  read: (revision: string | null, assertCurrent: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const revision = await store.load(OAUTH_SESSION_REVISION_KEY);
  const assertCurrent = async () => {
    if (revision !== (await store.load(OAUTH_SESSION_REVISION_KEY))) {
      throw new Error("project_token_scope_invalidated");
    }
  };
  const result = await read(revision, assertCurrent);
  await assertCurrent();
  return result;
}

function refreshTokenKey(provider: OAuthProviderId): string {
  return `oauth:${provider}:refresh_token`;
}

function userInfoKey(provider: OAuthProviderId): string {
  return `oauth:${provider}:user_info`;
}

function usesZcodeJwt(provider: OAuthProviderId): boolean {
  return provider === ZAI_PROVIDER_ID || provider === BIGMODEL_PROVIDER_ID;
}

function collectKnownOAuthProviderIds(
  providerIds: readonly OAuthProviderId[] = [],
): OAuthProviderId[] {
  const uniqueProviderIds = new Set<OAuthProviderId>(KNOWN_OAUTH_PROVIDER_IDS);
  for (const providerId of providerIds) {
    uniqueProviderIds.add(providerId);
  }
  return [...uniqueProviderIds];
}

function asOAuthProviderId(value: string | null | undefined): OAuthProviderId | null {
  const trimmed = value?.trim();
  return trimmed ? (trimmed as OAuthProviderId) : null;
}

function tokenKeys(provider: OAuthProviderId): string[] {
  const keys = [accessTokenKey(provider), refreshTokenKey(provider)];
  if (usesZcodeJwt(provider)) {
    keys.push(ZCODE_JWT_TOKEN_KEY);
  }
  return keys;
}

/** access token 是否存在决定「是否登录」，其余字段只是它的补充。 */
function tokenSetFromValues(
  values: Readonly<Record<string, string | null | undefined>>,
  provider: OAuthProviderId,
): OAuthTokenSet | null {
  const accessToken = values[accessTokenKey(provider)] ?? null;
  if (!accessToken) {
    return null;
  }
  const refreshToken = values[refreshTokenKey(provider)] ?? null;
  const zcodeJwtToken = usesZcodeJwt(provider) ? (values[ZCODE_JWT_TOKEN_KEY] ?? null) : null;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(zcodeJwtToken ? { zcodeJwtToken } : {}),
  };
}

/** ZAI 后端 data.user 是账号态排查与恢复的源数据；只存归一化展示字段会丢 email/name/avatar 原结构。 */
function persistableProfile(provider: OAuthProviderId, profile: OAuthUserProfile): unknown {
  return provider === ZAI_PROVIDER_ID && profile.rawProfile ? profile.rawProfile : profile;
}

/**
 * 把字段级变更展开成键值变更：`null` 表示删除该键。
 * 同一键被多次写入时由调用方按数组顺序合并（后写覆盖先写）。
 */
function providerChanges(change: OAuthProviderSessionChange): Record<string, string | null> {
  const changes: Record<string, string | null> = {};
  if (change.tokenSet !== undefined) {
    changes[accessTokenKey(change.provider)] = change.tokenSet ? change.tokenSet.accessToken : null;
    changes[refreshTokenKey(change.provider)] = change.tokenSet?.refreshToken ?? null;
    if (usesZcodeJwt(change.provider)) {
      changes[ZCODE_JWT_TOKEN_KEY] = change.tokenSet?.zcodeJwtToken ?? null;
    }
  }
  if (change.profile !== undefined) {
    changes[userInfoKey(change.provider)] =
      change.profile === null
        ? null
        : JSON.stringify(persistableProfile(change.provider, change.profile));
  }
  return changes;
}

/** 解析已落盘的 user_info 明文；解析失败按「没有可信 profile」处理，不抛错。 */
function parseStoredUserProfile(
  raw: string | null | undefined,
  provider: OAuthProviderId,
): OAuthUserProfile | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<OAuthUserProfile>;
    if (
      typeof parsed.id === "string" &&
      typeof parsed.username === "string" &&
      typeof parsed.displayName === "string"
    ) {
      const avatarUrl = typeof parsed.avatarUrl === "string" ? parsed.avatarUrl : undefined;
      const rawProfile =
        typeof parsed.rawProfile === "object" && parsed.rawProfile !== null
          ? parsed.rawProfile
          : undefined;
      return {
        id: parsed.id,
        username: parsed.username,
        displayName: parsed.displayName,
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(rawProfile ? { rawProfile } : {}),
      };
    }

    if (provider === ZAI_PROVIDER_ID && typeof parsed === "object" && parsed !== null) {
      // 持久化的后端原始资料至少要能识别账号或显示名称，仅有头像不能用来恢复身份。
      const user = parsed as Record<string, unknown>;
      if (
        !(typeof user.user_id === "string" && user.user_id !== "unknown") &&
        !(typeof user.name === "string" && user.name.trim()) &&
        !(typeof user.email === "string" && user.email)
      )
        return null;
      return zaiUserProfile(user);
    }
  } catch {
    // ignore parse error and fallback to null
  }

  return null;
}

/** 登录、刷新和退出按同一快照做整组 CAS，避免不同会话的 token 和身份交叉写入。 */
export class OAuthCredentialRepo {
  private readonly knownProviderIds: OAuthProviderId[];

  constructor(
    private credentialService: OAuthSessionCredentialService,
    options: OAuthCredentialRepoOptions = {},
  ) {
    this.knownProviderIds = collectKnownOAuthProviderIds(options.providerIds);
  }

  async getActiveProvider(): Promise<OAuthProviderId | null> {
    return await this.loadActiveProvider();
  }

  async loadActiveProvider(): Promise<OAuthProviderId | null> {
    const values = await this.credentialService.loadMany([ACTIVE_PROVIDER_KEY]);
    return asOAuthProviderId(values[ACTIVE_PROVIDER_KEY]);
  }

  async loadActiveUserProfile(): Promise<OAuthUserProfile | null> {
    const snapshot = await this.captureSessionSnapshot();
    const provider = this.readActiveProvider(snapshot);
    return provider ? this.readUserProfile(snapshot, provider) : null;
  }

  loadAccessToken(provider: OAuthProviderId): Promise<string | null> {
    return loadOAuthBusinessAccessToken(this.credentialService, provider);
  }

  /** 账号、业务凭据和版本必须来自一次读取；不能用新登录的身份为上一账号签发项目令牌。 */
  async loadProjectSession(provider: OAuthProviderId): Promise<{
    accountId: string;
    loginToken: string;
    revision: string | null;
  } | null> {
    const values = await this.credentialService.loadMany([
      ACTIVE_PROVIDER_KEY,
      OAUTH_SESSION_REVISION_KEY,
      userInfoKey(provider),
      ...businessAccessKeys(provider),
    ]);
    if (values[ACTIVE_PROVIDER_KEY] !== provider) return null;
    const accountId = parseStoredUserProfile(values[userInfoKey(provider)], provider)?.id.trim();
    const loginToken = businessAccessToken(values, provider);
    if (!accountId || accountId === "unknown" || !loginToken) return null;
    return { accountId, loginToken, revision: values[OAUTH_SESSION_REVISION_KEY] ?? null };
  }

  async loadTokenSet(provider: OAuthProviderId): Promise<OAuthTokenSet | null> {
    return this.readTokenSet(await this.loadSnapshot(tokenKeys(provider)), provider);
  }

  async loadUserProfile(provider: OAuthProviderId): Promise<OAuthUserProfile | null> {
    const values = await this.credentialService.loadMany([userInfoKey(provider)]);
    return parseStoredUserProfile(values[userInfoKey(provider)], provider);
  }

  async loadLoginAttribution(): Promise<OAuthLoginAttribution | null> {
    let raw: string | null;
    try {
      raw = await this.credentialService.load(LOGIN_ATTRIBUTION_KEY);
    } catch (error) {
      // 归因是旁路事实：它解不开不等于登录失效，不能因为一条归因密文损坏就把用户强制登出。
      if (!isCredentialDecryptError(error)) {
        throw error;
      }
      return null;
    }

    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      // 兼容本分支早期保存过的 { params, expiresAt } 结构；取消 TTL 后只读取 params。
      const storedParams =
        parsed.params && typeof parsed.params === "object"
          ? (parsed.params as Record<string, unknown>)
          : parsed;

      const params = Object.fromEntries(
        Object.entries(storedParams).flatMap(([key, value]) =>
          (key === "channel_id" || key === "utm_source" || key === "utm_campaign") &&
          typeof value === "string" &&
          value.trim()
            ? [[key, value.trim()]]
            : [],
        ),
      ) as OAuthLoginAttribution;
      if (Object.keys(params).length === 0) {
        await this.credentialService.updateMany({ [LOGIN_ATTRIBUTION_KEY]: null });
        return null;
      }
      return params;
    } catch {
      await this.credentialService.updateMany({ [LOGIN_ATTRIBUTION_KEY]: null });
      return null;
    }
  }

  async saveLoginAttribution(attribution: OAuthLoginAttribution): Promise<void> {
    const persistAttribution = Object.fromEntries(
      Object.entries(attribution).flatMap(([key, value]) => {
        const trimmed = typeof value === "string" ? value.trim() : "";
        return trimmed ? [[key, trimmed]] : [];
      }),
    );

    if (Object.keys(persistAttribution).length === 0) {
      return;
    }

    // 归因是旁路事实：它既不在会话快照里，也不轮换版本键 —— 归因回调常先于授权码到达，
    // 若它轮换版本，同一 flow 的登录提交会以必然过期的快照失败，用户永远登不进去。
    await this.credentialService.updateMany({
      [LOGIN_ATTRIBUTION_KEY]: JSON.stringify(persistAttribution),
    });
  }

  /**
   * 读取当前会话快照（登录/刷新开始时调用）。
   * 额外的 providers 用于 active provider 来自旧版本、不在已知列表里的情况：
   * 快照必须包含本次事务要比较的全部键，否则那条 provider 的写入等于没有 CAS。
   */
  async captureSessionSnapshot(
    providers: readonly OAuthProviderId[] = [],
  ): Promise<OAuthCredentialSnapshot> {
    return this.loadSnapshot(this.sessionKeys(providers));
  }

  private async loadSnapshot(keys: readonly string[]): Promise<OAuthCredentialSnapshot> {
    // 整组解密失败不能触发强制登出：坏值可能只属于非当前账号，或在读取后刚被另一进程修好。
    const unreadable = new Map<string, UnreadableCredential>();
    const values = await this.credentialService.loadMany(keys, unreadable);
    return { values, unreadable };
  }

  readActiveProvider(snapshot: OAuthCredentialSnapshot): OAuthProviderId | null {
    assertReadable(snapshot, ACTIVE_PROVIDER_KEY);
    return asOAuthProviderId(snapshot.values[ACTIVE_PROVIDER_KEY]);
  }

  readTokenSet(
    snapshot: OAuthCredentialSnapshot,
    provider: OAuthProviderId,
    forRefresh = false,
  ): OAuthTokenSet | null {
    assertReadable(snapshot, accessTokenKey(provider));
    if (usesZcodeJwt(provider)) assertReadable(snapshot, ZCODE_JWT_TOKEN_KEY);
    // 请求鉴权不需要 refresh；真正发起刷新时仍须区分损坏与未下发。
    if (forRefresh) assertReadable(snapshot, refreshTokenKey(provider));
    return tokenSetFromValues(snapshot.values, provider);
  }

  readUserProfile(
    snapshot: OAuthCredentialSnapshot,
    provider: OAuthProviderId,
  ): OAuthUserProfile | null {
    assertReadable(snapshot, userInfoKey(provider));
    return parseStoredUserProfile(snapshot.values[userInfoKey(provider)], provider);
  }

  readZcodeJwtToken(snapshot: OAuthCredentialSnapshot): string | null {
    assertReadable(snapshot, ZCODE_JWT_TOKEN_KEY);
    return snapshot.values[ZCODE_JWT_TOKEN_KEY] ?? null;
  }

  /**
   * 整组提交一次会话变更（SPEC §7.3）：字段级合并 + 整组 CAS + 版本轮换。
   *
   * 返回 false = 快照已被别的会话改写，本次一个键都没写（不是故障，调用方按当前存储重读）；
   * 只有授权完成或用户主动退出才能覆盖快照里已确认的坏键，后台刷新和自动失效没有该权限。
   */
  async commitSessionChange(
    snapshot: OAuthCredentialSnapshot,
    change: OAuthSessionChange,
    options: { assertCurrent?: () => void; replaceUnreadable?: boolean } = {},
  ): Promise<boolean> {
    const changes: Record<string, string | null> = {};
    if (change.activeProvider !== undefined) {
      changes[ACTIVE_PROVIDER_KEY] = change.activeProvider;
    }
    for (const providerChange of change.providers ?? []) {
      Object.assign(changes, providerChanges(providerChange));
    }
    if (Object.keys(changes).length === 0) {
      // 没有字段变化就不写盘：空提交若也轮换版本，会让所有在途事务无谓失效。
      return true;
    }

    if (!options.replaceUnreadable) {
      for (const [key, failure] of snapshot.unreadable) {
        if (key === OAUTH_SESSION_REVISION_KEY || Object.hasOwn(changes, key))
          throw unreadableSessionError(failure);
      }
    }
    const committed = await commitCredentialSessionChange(
      this.credentialService,
      snapshot.values,
      changes,
      { assertCurrent: options.assertCurrent, expectedUnreadable: snapshot.unreadable },
    );
    if (!committed) {
      log.info(undefined, "OAuth session commit discarded: stored snapshot changed");
    }
    return committed;
  }

  /** 即使主动退出也只能清理开始时确认的那份会话，不能清掉期间完成的新登录。 */
  async clearActiveSession(
    snapshot: OAuthCredentialSnapshot,
    userInitiated = false,
  ): Promise<boolean> {
    const activeProvider = this.readActiveProvider(snapshot);
    return this.commitSessionChange(
      snapshot,
      {
        activeProvider: null,
        providers: activeProvider
          ? [{ provider: activeProvider, tokenSet: null, profile: null }]
          : [],
      },
      { replaceUnreadable: userInitiated },
    );
  }

  async clearAll(
    snapshot: OAuthCredentialSnapshot,
    providers: readonly OAuthProviderId[],
  ): Promise<boolean> {
    return this.commitSessionChange(
      snapshot,
      {
        activeProvider: null,
        providers: providers.map((provider) => ({ provider, tokenSet: null, profile: null })),
      },
      { replaceUnreadable: true },
    );
  }

  /** 会话键：批量提交的比较集合。归因键不在这里（旁路事实，见 saveLoginAttribution）。 */
  private sessionKeys(extraProviders: readonly OAuthProviderId[]): string[] {
    const providers = new Set<OAuthProviderId>([...this.knownProviderIds, ...extraProviders]);
    return [
      ACTIVE_PROVIDER_KEY,
      OAUTH_SESSION_REVISION_KEY,
      ZCODE_JWT_TOKEN_KEY,
      ...[...providers].flatMap((provider) => [
        accessTokenKey(provider),
        refreshTokenKey(provider),
        userInfoKey(provider),
      ]),
    ];
  }
}
