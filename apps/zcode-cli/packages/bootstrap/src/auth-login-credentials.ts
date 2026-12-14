import { randomUUID } from "node:crypto";
import type { UnreadableCredential } from "@zcode/shared/credential-security";
import {
  SHARED_ZCODE_CREDENTIAL_KEYS,
  type CliOAuthUser,
  type SharedZCodeCredentialStore,
} from "@zcode/adapters";
import { throwIfAborted } from "./auth-login-abort.js";
import { ZCodeCliLoginError } from "./auth-login-error.js";

/**
 * CLI 登录的凭据整组提交（SPEC §7.3 的 CLI 侧落地）。
 *
 * 为什么必须整组 CAS：CLI 与 Desktop Host 共用同一份 credentials.json，登录要写
 * active provider、token、user_info 与共享 zcode JWT 多组键。逐键覆盖写会让两个进程的登录
 * 交错落盘，拼出「A 的 token + B 的 profile」；只比较「我要写的键」也挡不住反向覆盖 ——
 * 别的进程刚写完新登录，本进程按旧响应的字段集合覆盖回去。所以比较集合必须是整组会话键：
 * 任一键被并发改过就整组丢弃。
 */

export type LoginProviderId = "bigmodel" | "zai";

/** 直接交给 updateMany 的整组期望；坏值不进入明文集合，不能与不存在的键混用。 */
export interface CredentialSnapshot {
  readonly expected: Readonly<Record<string, string | null>>;
  readonly expectedUnreadable: ReadonlyMap<string, UnreadableCredential>;
  readonly assertCurrent?: () => void;
}

async function captureSnapshot(
  credentialStore: Pick<SharedZCodeCredentialStore, "loadMany">,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<CredentialSnapshot> {
  const expectedUnreadable = new Map<string, UnreadableCredential>();
  const expected = await credentialStore.loadMany(keys, expectedUnreadable);
  // 取消可发生在授权完成后等文件锁时；必须由 updateMany 在真正写入前复核。
  return {
    expected,
    expectedUnreadable,
    assertCurrent: signal ? () => throwIfAborted(signal) : undefined,
  };
}

/**
 * 会话组键：登录提交的比较集合。
 *
 * 直接用共享键表，是因为登出（`Object.values(SHARED_ZCODE_CREDENTIAL_KEYS)`）与登录必须
 * 面对同一组键：新增 provider 键时若只更新一处，登出会漏删、登录会漏比较 —— 后者表现为
 * 「另一进程刚登录的 provider 被旧进程覆盖」，只能靠测试发现。归因类旁路键不在这张表里，
 * 因此天然不参与 CAS（归因回调常先于授权码到达，它若影响会话代次会让登录永远失败）。
 */
const LOGIN_SESSION_KEYS: readonly string[] = Object.values(SHARED_ZCODE_CREDENTIAL_KEYS);

interface StandaloneConnectionKeys {
  readonly identityCredentialKey: string;
  readonly sourceCredentialKey: string;
}

/** 授权尚未成功时没有删除旧登录的权限；坏键随可读值一起交给提交时的锁内复核。 */
export async function captureLoginSessionSnapshot(
  credentialStore: Pick<SharedZCodeCredentialStore, "loadMany">,
  signal?: AbortSignal,
  connection?: StandaloneConnectionKeys,
): Promise<CredentialSnapshot> {
  // 用户等浏览器授权时可能改用手工 Key；只比较 OAuth 会话会把刚选的来源切回去。
  return captureSnapshot(
    credentialStore,
    connection
      ? [...LOGIN_SESSION_KEYS, connection.identityCredentialKey, connection.sourceCredentialKey]
      : LOGIN_SESSION_KEYS,
    signal,
  );
}

/** Host 读 zai 时按后端 data.user 原样解析，读 bigmodel 时要求归一化的 id/username/displayName。 */
export function serializeLoginUserInfo(providerId: LoginProviderId, user: CliOAuthUser): string {
  if (providerId === "zai") {
    return JSON.stringify(user);
  }
  const username = user.name || user.email || user.user_id;
  return JSON.stringify({
    id: user.user_id,
    username,
    displayName: username,
    rawProfile: user,
  });
}

/** 过期会话和账号组都不能覆盖其他进程刚提交的凭据。 */
export function supersededLoginError(): ZCodeCliLoginError {
  return new ZCodeCliLoginError(
    "credential_conflict",
    "Another sign-in updated the stored credentials during this login, so this result was discarded. " +
      "Please retry login.",
  );
}

/** 一次登录要落的字段。缺失的 refresh token 不写键，保持既有值的字段级合并语义。 */
export interface LoginSessionChange {
  readonly accessToken: string;
  readonly providerId: LoginProviderId;
  readonly refreshToken?: string;
  readonly userInfoRaw: string;
  readonly zcodeJwtToken: string;
  readonly connection?: StandaloneConnectionKeys & { readonly accountIdentity: string };
}

/**
 * 一次登录 = 一次整组提交 + 版本轮换。
 *
 * 返回 false 表示快照已被别的会话改写（正常竞态，不抛错）：本次一个键都没写，调用方必须
 * 丢弃结果并提示重新登录。成功提交必然轮换版本键，使其他进程手里的旧快照下次提交必失败。
 */
export async function commitLoginSessionChange(
  credentialStore: Pick<SharedZCodeCredentialStore, "updateMany">,
  snapshot: CredentialSnapshot,
  change: LoginSessionChange,
): Promise<boolean> {
  const providerKeys = loginProviderKeys(change.providerId);
  const changes: Record<string, string | null> = {
    [SHARED_ZCODE_CREDENTIAL_KEYS.activeProvider]: change.providerId,
    [SHARED_ZCODE_CREDENTIAL_KEYS.zcodeJwtToken]: change.zcodeJwtToken,
    [providerKeys.accessToken]: change.accessToken,
    [providerKeys.userInfo]: change.userInfoRaw,
    [SHARED_ZCODE_CREDENTIAL_KEYS.sessionRevision]: randomUUID(),
  };
  if (change.connection) {
    // 整组发布，避免先写登录、后写身份的窗口中将新业务凭据与旧账号的项目定位拼接。
    changes[change.connection.identityCredentialKey] = change.connection.accountIdentity;
    changes[change.connection.sourceCredentialKey] = "oauth";
  }
  if (change.refreshToken) changes[providerKeys.refreshToken] = change.refreshToken;
  return await credentialStore.updateMany(changes, snapshot);
}

/** 手工连接独立提交，OAuth 登录不读取或覆盖该动态密钥。 */
export interface StandaloneAccountCredentialKeys extends StandaloneConnectionKeys {
  readonly apiKeyCredentialKey: string;
}

export interface StandaloneAccountCredentials extends StandaloneAccountCredentialKeys {
  readonly accountIdentity: string;
  readonly apiKey: string;
}

/**
 * 账号连接凭据组的快照。
 *
 * 除身份、来源和手工 Key 外，还要比较会话版本键：`account-provider:<provider>:identity` 决定运行时用
 * 哪个账号的 API Key，而 Host 的 OAuth 登录会整体换掉当前账号（且不写这个键）。若不看版本
 * 键，CLI 的旧响应会把 identity 改回上一个账号 —— 这正是「CLI 覆盖 Host 新登录」的另一条路径。
 *
 * 连接密钥和身份只有在本次配置成功提交时才替换，不能预先删除。账号组不拥有 OAuth 版本，
 * 该键损坏时必须明确报错，不能当成缺失跳过比较或顺手删掉它。
 */
export async function captureStandaloneAccountSnapshot(
  credentialStore: Pick<SharedZCodeCredentialStore, "loadMany">,
  keys: StandaloneAccountCredentialKeys,
  signal?: AbortSignal,
): Promise<CredentialSnapshot> {
  const snapshot = await captureSnapshot(
    credentialStore,
    [
      keys.identityCredentialKey,
      keys.sourceCredentialKey,
      keys.apiKeyCredentialKey,
      SHARED_ZCODE_CREDENTIAL_KEYS.sessionRevision,
    ],
    signal,
  );
  const revisionFailure = snapshot.expectedUnreadable.get(
    SHARED_ZCODE_CREDENTIAL_KEYS.sessionRevision,
  );
  if (revisionFailure) {
    throw new ZCodeCliLoginError(
      "credential_unreadable",
      "The stored sign-in version cannot be decrypted. Sign in again before configuring the account.",
      { cause: revisionFailure.toError() },
    );
  }
  return snapshot;
}

/**
 * 账号连接凭据组的整组提交。
 *
 * 不轮换会话版本：本组不是 OAuth 会话本体，轮换会让 Host 的刷新事务无谓失败；但版本键在
 * 期望集合里，因此期间发生的登录仍会让本次提交整体作废。
 */
export async function commitStandaloneAccountCredentials(
  credentialStore: Pick<SharedZCodeCredentialStore, "updateMany">,
  snapshot: CredentialSnapshot,
  credentials: StandaloneAccountCredentials,
): Promise<boolean> {
  return await credentialStore.updateMany(
    {
      [credentials.identityCredentialKey]: credentials.accountIdentity,
      [credentials.sourceCredentialKey]: "manual",
      [credentials.apiKeyCredentialKey]: credentials.apiKey,
    },
    snapshot,
  );
}

function loginProviderKeys(providerId: LoginProviderId): {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly userInfo: string;
} {
  return providerId === "zai"
    ? {
        accessToken: SHARED_ZCODE_CREDENTIAL_KEYS.zaiAccessToken,
        refreshToken: SHARED_ZCODE_CREDENTIAL_KEYS.zaiRefreshToken,
        userInfo: SHARED_ZCODE_CREDENTIAL_KEYS.zaiUserInfo,
      }
    : {
        accessToken: SHARED_ZCODE_CREDENTIAL_KEYS.bigmodelAccessToken,
        refreshToken: SHARED_ZCODE_CREDENTIAL_KEYS.bigmodelRefreshToken,
        userInfo: SHARED_ZCODE_CREDENTIAL_KEYS.bigmodelUserInfo,
      };
}
