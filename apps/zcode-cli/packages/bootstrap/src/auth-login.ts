// Modified by ZCode: 参考 zai-org/ZCode 82a618d4 (Apache-2.0) 的 Z.AI 业务凭据交换，CE 登录和来源一次提交。
import {
  exchangeZaiBusinessToken,
  createSharedZCodeCredentialStore,
  createCliOAuthClient,
  createCliOAuthPollToken,
  openUrlInBrowser,
  type BrowserOpenResult,
  type SharedZCodeCredentialStore,
  type CliOAuthInitData,
  type CliOAuthPollData,
  type CliOAuthUser,
} from "@zcode/adapters";
import { createCliAuthHttpClient } from "./auth-http.js";
import type { EnvRecord } from "@zcode/adapters/model";
import { buildZCodeEndpointUrls, resolveRuntimeZCodeEndpointOrigin } from "@zcode/shared";
import { isCredentialStorageUnavailableError } from "@zcode/shared/credential-security";
import {
  NodeModelSelectionConfigRepository,
  NodePersonalProviderConfigRepository,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
  ZCODE_PERSONAL_PROVIDER_CONFIG_FILE_ENV,
} from "@zcode/provider-node";
import { readLegacyCliPersonalProviderConfig } from "./app/legacy-cli-personal-provider-config-importer.js";
import { dirname, join } from "node:path";
import {
  createStandaloneAccountIdentityFromSecret,
  hasStandaloneCodingPlanAccess,
  resolveStandaloneCodingPlanProvider,
  standaloneAccountAuthSourceCredentialKey,
  standaloneAccountIdentityCredentialKey,
  standaloneAccountProviderCredentialKey,
} from "./app/standalone-account-provider-runtime.js";
import {
  captureLoginSessionSnapshot,
  captureStandaloneAccountSnapshot,
  commitLoginSessionChange,
  commitStandaloneAccountCredentials,
  serializeLoginUserInfo,
  supersededLoginError,
  type LoginProviderId,
} from "./auth-login-credentials.js";
import { throwIfAborted, waitWithAbort } from "./auth-login-abort.js";
import { ZCodeCliLoginError } from "./auth-login-error.js";
import { setTimeout as delay } from "node:timers/promises";
import { pollUntilReady } from "./auth-login-polling.js";

// 登录与账号组快照共用错误契约，对外仍从本入口导出。
export { ZCodeCliLoginError };

// 登出与登录共用键表和整组 CAS，调用方（CLI / TUI）仍从本入口导入。
export { logoutZCodeCli } from "./auth-logout.js";
export type { LogoutZCodeCliOptions, LogoutZCodeCliResult } from "./auth-logout.js";

const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000;

export type CodingPlanProviderId = LoginProviderId;

export interface LoginZCodeCliOptions {
  providerId?: CodingPlanProviderId;
  abortSignal?: AbortSignal;
  baseUrl?: string;
  credentialStore?: SharedZCodeCredentialStore;
  env?: EnvRecord;
  httpClient?: Parameters<typeof createCliOAuthClient>[0]["httpClient"];
  noBrowser?: boolean;
  now?: () => number;
  onAuthorizeUrl?: (data: CliOAuthInitData) => void | Promise<void>;
  onBrowserOpen?: (result: BrowserOpenResult) => void | Promise<void>;
  onPollStatus?: (data: CliOAuthPollData) => void | Promise<void>;
  openBrowser?: (url: string) => Promise<BrowserOpenResult>;
  pollToken?: string;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  personalProviderConfigPath?: string;
}

export interface LoginZCodeCliResult {
  browser?: BrowserOpenResult;
  configPath: string;
  credentialsPath: string;
  model: string;
  providerId: CodingPlanProviderId;
  user: CliOAuthUser;
}

export type LoginBigmodelCodingPlanOptions = Omit<LoginZCodeCliOptions, "providerId">;
export type LoginBigmodelCodingPlanResult = LoginZCodeCliResult & { providerId: "bigmodel" };

export interface ConfigureCodingPlanApiKeyOptions {
  apiKey: string;
  credentialStore?: SharedZCodeCredentialStore;
  env?: EnvRecord;
  personalProviderConfigPath?: string;
  providerId: CodingPlanProviderId;
}

export interface ConfigureCodingPlanApiKeyResult {
  configPath: string;
  model: string;
  providerId: CodingPlanProviderId;
}

export async function hasConfiguredStandaloneCodingPlan(
  options: {
    credentialStore?: SharedZCodeCredentialStore;
    env?: EnvRecord;
  } = {},
): Promise<boolean> {
  const credentialStore =
    options.credentialStore ?? createSharedZCodeCredentialStore({ env: options.env });
  return hasStandaloneCodingPlanAccess(credentialStore, options.env ?? process.env);
}

export async function loginZCodeCli(
  options: LoginZCodeCliOptions = {},
): Promise<LoginZCodeCliResult> {
  const env = options.env ?? process.env;
  const providerId = options.providerId ?? "zai";
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const deadlineMs = now() + timeoutMs;
  const timeoutController = new AbortController();
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutController.signal])
    : timeoutController.signal;
  const timeoutError = () =>
    new ZCodeCliLoginError("auth_timeout", "Authorization timed out. Please retry login.");
  let timer = setTimeout(() => timeoutController.abort(timeoutError()), timeoutMs);
  try {
    throwIfAborted(signal);
    const pollToken = options.pollToken ?? createCliOAuthPollToken();
    const credentialStore = options.credentialStore ?? createSharedZCodeCredentialStore({ env });
    // 快照必须在发起登录时读：待授权期间另一进程可能已经完成登录，只有这份快照能让提交
    // 识别出「本轮结果已陈旧」并整组丢弃，而不是用旧响应覆盖新会话。
    const configured = await resolveStandaloneCodingPlanProvider(providerId, env);
    const connection = {
      identityCredentialKey: standaloneAccountIdentityCredentialKey(configured.providerId),
      sourceCredentialKey: standaloneAccountAuthSourceCredentialKey(configured.providerId),
    };
    const loginSnapshot = await captureLoginSessionSnapshot(credentialStore, signal, connection);
    throwIfAborted(signal);
    const httpClient = options.httpClient ?? createCliAuthHttpClient(env);
    const oauthClient = createCliOAuthClient({
      baseUrl:
        options.baseUrl ??
        buildZCodeEndpointUrls(resolveRuntimeZCodeEndpointOrigin(env)).apiBaseUrl,
      providerId,
      httpClient,
    });
    const initData = await waitWithAbort(oauthClient.init({ pollToken }, { signal }), signal);
    const remainingMs = Math.min(deadlineMs, initData.expires_at * 1_000) - now();
    if (remainingMs <= 0) throw timeoutError();
    clearTimeout(timer);
    timer = setTimeout(() => timeoutController.abort(timeoutError()), remainingMs);
    await options.onAuthorizeUrl?.(initData);
    throwIfAborted(signal);
    const browser = options.noBrowser
      ? undefined
      : await waitWithAbort(
          (options.openBrowser ?? openUrlInBrowser)(initData.authorize_url),
          signal,
        );
    if (browser) await options.onBrowserOpen?.(browser);
    const readyData = await pollUntilReady({
      abortSignal: signal,
      initData,
      now,
      oauthClient,
      onPollStatus: options.onPollStatus,
      pollToken,
      sleep: options.sleep ?? ((ms) => delay(ms, undefined, { signal })),
      timeoutMs: Math.max(0, deadlineMs - now()),
      createError: (code) =>
        code === "auth_timeout"
          ? timeoutError()
          : new ZCodeCliLoginError(code, "Authorization failed. Please retry login."),
    });
    // 旧版把原始 Z.AI OAuth 写进业务 access，重启后已无法使用。登录只保存长期登录态，
    // 不再复制 Secret；短期项目令牌到真正请求时才由独立运行时换取。
    const accessToken =
      providerId === "zai"
        ? await waitWithAbort(
            exchangeZaiBusinessToken(httpClient, readyData.accessToken, signal, env),
            signal,
          )
        : readyData.accessToken;
    throwIfAborted(signal);
    try {
      const committed = await commitLoginSessionChange(credentialStore, loginSnapshot, {
        providerId,
        accessToken,
        connection: { ...connection, accountIdentity: readyData.user.user_id },
        zcodeJwtToken: readyData.token,
        userInfoRaw: serializeLoginUserInfo(providerId, readyData.user),
        // zai 的授权响应不带 refresh token（Host 也只取 bigmodel 下发的那一枚），
        // 因此 zai 登录不写这个键：落盘字段集合与 Host 侧保持一致。
        ...(providerId === "bigmodel" && readyData.refreshToken
          ? { refreshToken: readyData.refreshToken }
          : {}),
      });
      if (!committed) throw supersededLoginError();
    } catch (error) {
      // CAS 失败不是写盘故障，已带「重新登录」的可操作提示，不能被包装成 credential_write_failed。
      if (
        error === signal.reason ||
        error instanceof ZCodeCliLoginError ||
        isCredentialStorageUnavailableError(error)
      )
        throw error;
      throw new ZCodeCliLoginError(
        "credential_write_failed",
        "Login succeeded but writing credentials failed.",
        { cause: error },
      );
    }
    throwIfAborted(signal);
    let configPatch: StandaloneCodingPlanPersistenceResult;
    try {
      configPatch = await persistStandaloneModelSelection({
        ...configured,
        credentialStore,
        env,
        personalProviderConfigPath: options.personalProviderConfigPath,
      });
    } catch (error) {
      if (
        error === signal.reason ||
        error instanceof ZCodeCliLoginError ||
        isCredentialStorageUnavailableError(error)
      )
        throw error;
      throw new ZCodeCliLoginError(
        "config_update_failed",
        "Login succeeded but updating ZCode config failed.",
        { cause: error },
      );
    }
    return {
      ...(browser ? { browser } : {}),
      configPath: configPatch.path,
      credentialsPath: credentialStore.filePath,
      model: configPatch.mainModel,
      providerId,
      user: readyData.user,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function loginBigmodelCodingPlan(
  options: LoginBigmodelCodingPlanOptions = {},
): Promise<LoginBigmodelCodingPlanResult> {
  return {
    ...(await loginZCodeCli({ ...options, providerId: "bigmodel" })),
    providerId: "bigmodel",
  };
}

export async function configureCodingPlanApiKey(
  options: ConfigureCodingPlanApiKeyOptions,
): Promise<ConfigureCodingPlanApiKeyResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new ZCodeCliLoginError("config_update_failed", "API key must not be empty.");
  }
  const credentialStore =
    options.credentialStore ?? createSharedZCodeCredentialStore({ env: options.env });
  const env = options.env ?? process.env;
  const configured = await resolveStandaloneCodingPlanProvider(options.providerId, env);
  const { providerId } = configured;
  const accountIdentity = createStandaloneAccountIdentityFromSecret(apiKey);
  const credentialKeys = {
    identityCredentialKey: standaloneAccountIdentityCredentialKey(providerId),
    sourceCredentialKey: standaloneAccountAuthSourceCredentialKey(providerId),
    apiKeyCredentialKey: standaloneAccountProviderCredentialKey({ providerId, accountIdentity }),
  };
  const snapshot = await captureStandaloneAccountSnapshot(credentialStore, credentialKeys);
  const committed = await commitStandaloneAccountCredentials(credentialStore, snapshot, {
    ...credentialKeys,
    accountIdentity,
    apiKey,
  });
  if (!committed) throw supersededLoginError();
  const configPatch = await persistStandaloneModelSelection({
    ...configured,
    credentialStore,
    env,
    personalProviderConfigPath: options.personalProviderConfigPath,
  });
  return {
    configPath: configPatch.path,
    model: configPatch.mainModel,
    providerId: options.providerId,
  };
}

interface StandaloneCodingPlanPersistenceResult {
  readonly mainModel: string;
  readonly path: string;
}

async function persistStandaloneModelSelection(input: {
  readonly modelId: string;
  readonly providerId: string;
  readonly credentialStore: SharedZCodeCredentialStore;
  readonly env: EnvRecord;
  readonly personalProviderConfigPath?: string;
}): Promise<StandaloneCodingPlanPersistenceResult> {
  const { providerId, modelId } = input;
  const path =
    input.personalProviderConfigPath ??
    input.env[ZCODE_PERSONAL_PROVIDER_CONFIG_FILE_ENV]?.trim() ??
    join(dirname(input.credentialStore.filePath), PERSONAL_PROVIDER_CONFIG_FILE_NAME);
  // 登录与运行时共享文件和事务；首次写入仍先保留旧用户 Provider，不能仅写默认值。
  const personalRepository = new NodePersonalProviderConfigRepository({
    filePath: path,
    importLegacy: () => readLegacyCliPersonalProviderConfig({}),
    pollingIntervalMs: false,
  });
  const repository = new NodeModelSelectionConfigRepository({ personalRepository });
  try {
    await repository.saveConfiguredDefault({ providerId, modelId });
  } finally {
    repository.dispose();
    personalRepository.dispose();
  }
  return {
    mainModel: `${providerId}/${modelId}`,
    path,
  };
}
