import {
  createSharedZCodeCredentialStore,
  SHARED_ZCODE_CREDENTIAL_KEYS,
  type SharedZCodeCredentialStore,
} from "@zcode/adapters";
import type { EnvRecord } from "@zcode/adapters/model";
import type { UnreadableCredential } from "@zcode/shared/credential-security";
import { ZCodeCliLoginError } from "./auth-login-error.js";
import {
  readStandaloneCodingPlanProviders,
  standaloneAccountAuthSourceCredentialKey,
  standaloneAccountIdentityCredentialKey,
} from "./app/standalone-account-provider-runtime.js";

/**
 * CLI 登出：按会话键表 + 账号连接键清理共享凭据。
 *
 * 登出和登录使用同一张会话键表。即使是用户主动退出也要整组复核，逐键删相等值会拆散
 * 并发登录刚写入的另一份会话（例如 active provider 没变而 token 已换）。
 *
 * OAuth 退出不拥有手工来源或无来源的历史动态 Key，不能批量解密或删除这些凭据。
 */

export interface LogoutZCodeCliOptions {
  credentialStore?: SharedZCodeCredentialStore;
  env?: EnvRecord;
}

export interface LogoutZCodeCliResult {
  credentialsPath: string;
}

export async function logoutZCodeCli(
  options: LogoutZCodeCliOptions = {},
): Promise<LogoutZCodeCliResult> {
  const credentialStore =
    options.credentialStore ?? createSharedZCodeCredentialStore({ env: options.env });
  const providerIds = (await readStandaloneCodingPlanProviders(options.env ?? process.env)).map(
    ({ providerId }) => providerId,
  );
  const sessionKeys = Object.values(SHARED_ZCODE_CREDENTIAL_KEYS);
  const connectionKeys = providerIds.flatMap((id) => [
    standaloneAccountIdentityCredentialKey(id),
    standaloneAccountAuthSourceCredentialKey(id),
  ]);
  const expectedUnreadable = new Map<string, UnreadableCredential>();
  const expected = await credentialStore.loadMany(
    [...sessionKeys, ...connectionKeys],
    expectedUnreadable,
  );
  const changes: Record<string, null> = {};
  for (const key of sessionKeys) {
    if (expected[key] !== null) changes[key] = null;
  }
  for (const providerId of providerIds) {
    const source = standaloneAccountAuthSourceCredentialKey(providerId);
    if (expected[source] !== "oauth") continue;
    changes[source] = null;
    changes[standaloneAccountIdentityCredentialKey(providerId)] = null;
  }
  if (!(await credentialStore.updateMany(changes, { expected, expectedUnreadable }))) {
    throw new ZCodeCliLoginError(
      "credential_conflict",
      "Sign-in changed during logout. Check the current account and retry logout.",
    );
  }
  return {
    credentialsPath: credentialStore.filePath,
  };
}
