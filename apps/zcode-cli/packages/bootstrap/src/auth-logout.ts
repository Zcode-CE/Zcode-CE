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
  standaloneAccountIdentityCredentialKey,
  standaloneAccountProviderCredentialKey,
} from "./app/standalone-account-provider-runtime.js";

/**
 * CLI 登出：按会话键表 + 账号连接键清理共享凭据。
 *
 * 登出和登录使用同一张会话键表。即使是用户主动退出也要整组复核，逐键删相等值会拆散
 * 并发登录刚写入的另一份会话（例如 active provider 没变而 token 已换）。
 *
 * 动态 api-key 键必须先按 identity 解析：`account-provider:coding-plan:<provider>:account:<identity>:api-key`
 * 里的 identity 是运行时值，不读出来就无法枚举需要清理的键。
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
  const identityKeys = providerIds.map(standaloneAccountIdentityCredentialKey);
  const expectedUnreadable = new Map<string, UnreadableCredential>();
  const expected = await credentialStore.loadMany(
    [...Object.values(SHARED_ZCODE_CREDENTIAL_KEYS), ...identityKeys],
    expectedUnreadable,
  );
  const dynamicApiKeyKeys = providerIds.flatMap((providerId) => {
    const identity = expected[standaloneAccountIdentityCredentialKey(providerId)]?.trim();
    return identity
      ? [
          standaloneAccountProviderCredentialKey({
            providerId,
            accountIdentity: identity,
          }),
        ]
      : [];
  });
  if (dynamicApiKeyKeys.length) {
    Object.assign(expected, await credentialStore.loadMany(dynamicApiKeyKeys, expectedUnreadable));
  }
  const changes: Record<string, null> = {};
  for (const [key, value] of Object.entries(expected)) {
    if (value !== null) changes[key] = null;
  }
  for (const key of expectedUnreadable.keys()) changes[key] = null;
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
