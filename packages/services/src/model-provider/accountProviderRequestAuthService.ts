import {
  type OAuthProviderId,
  ProjectAccessTokenError,
  type ZCodeAccountAccess,
  type ZCodeProviderAccountAccess,
  type ZCodeProviderRuntimeHeadersRequestReason,
} from "@zcode/shared";

export interface AccountRequestAuthMaterial {
  /** 私有请求兼容字段：OAuth 编程套餐传完整项目令牌，Start 保持原 JWT。 */
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface AccountRequestAuthInput {
  providerId: string;
  modelId?: string;
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
  // 请求原因与协议侧保持单一事实源：协议新增 reason（如 captcha-retry）时这里自动跟随，
  // 不再各自维护一份字面量联合（否则协议放宽会在 typecheck 处暴露漏改）。
  reason: ZCodeProviderRuntimeHeadersRequestReason | "off-peak" | "usage";
}

export interface AccountAccessIdentityInput {
  providerId: string;
  accountAccess: ZCodeProviderAccountAccess | ZCodeAccountAccess;
}

export class AccountRequestCredentialUnavailableError extends Error {
  constructor(readonly providerId: string) {
    super(`Account request credential is unavailable: ${providerId}`);
    this.name = "AccountRequestCredentialUnavailableError";
  }
}

export interface AccountRequestAuthResolver {
  resolveAccessCurrent(access: ZCodeProviderAccountAccess): Promise<ZCodeAccountAccess | null>;
  resolveCurrent(input: AccountRequestAuthInput): Promise<AccountRequestAuthMaterial>;
  assertCurrent(input: AccountAccessIdentityInput): Promise<void>;
}

interface AccountProviderRequestAuthServiceOptions {
  resolveCurrentAccountAccess(
    access: ZCodeProviderAccountAccess,
  ): Promise<ZCodeAccountAccess | null>;
  loadOAuthTokenSet(providerId: OAuthProviderId): Promise<{
    accessToken?: string | null;
    zcodeJwtToken?: string | null;
  } | null>;
  resolveProjectToken(
    access: Exclude<ZCodeAccountAccess, { planKind: "start-plan" }>,
  ): Promise<string | null>;
}

class AccountProviderRequestAuthService implements AccountRequestAuthResolver {
  readonly #options: AccountProviderRequestAuthServiceOptions;

  constructor(options: AccountProviderRequestAuthServiceOptions) {
    this.#options = options;
  }

  resolveAccessCurrent(access: ZCodeProviderAccountAccess): Promise<ZCodeAccountAccess | null> {
    return this.#options.resolveCurrentAccountAccess(access);
  }

  async resolveCurrent(input: AccountRequestAuthInput): Promise<AccountRequestAuthMaterial> {
    const providerId = input.providerId.trim();
    const access = await this.#resolveAccess(input.accountAccess);
    if (!access) throw new AccountRequestCredentialUnavailableError(providerId);

    if (access.planKind === "start-plan") {
      const tokenSet = await this.#options.loadOAuthTokenSet(access.family);
      return { apiKey: requireApiKey(tokenSet?.zcodeJwtToken, providerId) };
    }

    const apiKey = await this.#options.resolveProjectToken(access);
    if ("mode" in input.accountAccess) {
      // 请求发起时是静态连接；签发可能横跨用户切换套餐或团队项目，不能交付过期选择。
      const current = await this.#resolveAccess(input.accountAccess);
      if (
        current?.planKind !== access.planKind ||
        current.family !== access.family ||
        (access.planKind === "team-coding-plan" &&
          (current.planKind !== "team-coding-plan" ||
            current.organizationId !== access.organizationId ||
            current.projectId !== access.projectId ||
            current.productId !== access.productId))
      ) {
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      }
    }
    return { apiKey: requireApiKey(apiKey, providerId) };
  }

  async assertCurrent(input: AccountAccessIdentityInput): Promise<void> {
    if (!(await this.#resolveAccess(input.accountAccess))) {
      throw new AccountRequestCredentialUnavailableError(input.providerId);
    }
  }

  #resolveAccess(
    access: ZCodeProviderAccountAccess | ZCodeAccountAccess,
  ): Promise<ZCodeAccountAccess | null> {
    return "mode" in access
      ? this.#options.resolveCurrentAccountAccess(access)
      : Promise.resolve(access);
  }
}

function requireApiKey(value: string | null | undefined, providerId: string): string {
  const normalized = value?.trim() ?? "";
  if (!normalized) {
    throw new AccountRequestCredentialUnavailableError(providerId);
  }
  return normalized;
}

export function createAccountProviderRequestAuthService(
  options: AccountProviderRequestAuthServiceOptions,
): AccountProviderRequestAuthService {
  return new AccountProviderRequestAuthService(options);
}
