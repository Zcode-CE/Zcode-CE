// Modified by ZCode: 适配 zai-org/ZCode 82a618d4 (Apache-2.0) 的项目令牌 HTTP 与取消边界，沿用 CE 端点配置。
import { AsyncLocalStorage } from "node:async_hooks";
import {
  isHttpClientPortError,
  type HttpClientPort,
  type HttpClientRunOptions,
  type TraceContext,
} from "@zcode/contracts";
import {
  ProjectAccessTokenClient,
  ProjectAccessTokenError,
  ProjectAccessTokenHttpStatusError,
  ProjectAccessTokenTransientError,
  projectAccessTokenRetryAfterMs,
  resolveBigModelApiOrigin,
  resolveZaiBusinessBaseUrl,
  type ProviderFamilyDomain,
  type RuntimeProductEndpointEnv,
} from "@zcode/shared";

const PROJECT_TOKEN_REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface CodingPlanApiKeyResolverOptions {
  httpClient: HttpClientPort;
  env?: RuntimeProductEndpointEnv;
  locationStore?: ConstructorParameters<typeof ProjectAccessTokenClient>[0]["locationStore"];
}

export interface ResolveCodingPlanApiKeyInput {
  accessToken: string;
  family: ProviderFamilyDomain;
  accountIdentity: string;
  trace?: TraceContext;
}

/** apiKey 为模型请求协议字段名；此处绝不返回长期 Key 或 Key ID。 */
export interface CodingPlanApiKeyResolver {
  resolve(input: ResolveCodingPlanApiKeyInput, options?: HttpClientRunOptions): Promise<string>;
  clear(): void;
}

async function requestTokenJson(
  httpClient: HttpClientPort,
  url: string,
  init: RequestInit,
  runOptions?: HttpClientRunOptions,
  trace?: TraceContext,
): Promise<unknown> {
  const response = await httpClient
    .request(
      {
        url,
        method: init.method === "POST" ? "POST" : "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        ...(typeof init.body === "string" ? { body: encoder.encode(init.body) } : {}),
        maxResponseBytes: MAX_RESPONSE_BYTES,
        timeoutMs: PROJECT_TOKEN_REQUEST_TIMEOUT_MS,
        trace,
      },
      runOptions,
    )
    .catch((error: unknown) => {
      if (isHttpClientPortError(error) && error.code === "network_error")
        throw new ProjectAccessTokenTransientError({ kind: "network" });
      if (isHttpClientPortError(error) && error.code === "timeout")
        throw new ProjectAccessTokenTransientError({ kind: "timeout" });
      throw error;
    });
  // 仅 404 表示定位已失效；其他 HTTP 错误不能触发重新创建或回退旧 Key。
  if (response.status === 404) return { code: 404 };
  if (response.status === 429 || (response.status >= 500 && response.status < 600))
    throw new ProjectAccessTokenTransientError({
      kind: "http",
      status: response.status,
      ...(response.status === 429
        ? {
            retryAfterMs: projectAccessTokenRetryAfterMs(
              new Headers(response.headers).get("retry-after"),
            ),
          }
        : {}),
    });
  if (response.status < 200 || response.status >= 300)
    throw new ProjectAccessTokenHttpStatusError(response.status);
  try {
    // 正文可能包含凭据；只把完整 envelope 交给共享校验，不拼接到异常。
    return JSON.parse(decoder.decode(response.body)) as unknown;
  } catch {
    throw new ProjectAccessTokenError("project_token_invalid_response");
  }
}

/** 仅主动登录交换一次；重启时使用与 Host 共用的 Z.AI 业务 access。 */
export async function exchangeZaiBusinessToken(
  httpClient: HttpClientPort,
  oauthToken: string,
  signal?: AbortSignal,
  env?: RuntimeProductEndpointEnv,
): Promise<string> {
  try {
    signal?.throwIfAborted();
    const response = (await requestTokenJson(
      httpClient,
      `${resolveZaiBusinessBaseUrl(env)}/api/auth/z/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: oauthToken }),
      },
      { signal },
    )) as {
      code?: unknown;
      success?: boolean;
      data?: { access_token?: unknown; accessToken?: unknown };
    } | null;
    signal?.throwIfAborted();
    const data = response?.data;
    const token = [data?.access_token, data?.accessToken]
      .find((value): value is string => typeof value === "string" && Boolean(value.trim()))
      ?.trim();
    if (
      response?.success !== false &&
      (response?.code == null ||
        ([0, 200, "0", "200"] as readonly unknown[]).includes(response.code)) &&
      token
    )
      return token;
  } catch {
    signal?.throwIfAborted();
  }
  throw new Error("project_token_login_failed");
}

export function createCodingPlanApiKeyResolver(
  options: CodingPlanApiKeyResolverOptions,
): CodingPlanApiKeyResolver {
  const execution = new AsyncLocalStorage<{
    context?: HttpClientRunOptions["context"];
    trace?: TraceContext;
  }>();
  const client = new ProjectAccessTokenClient({
    request(url, init) {
      const current = execution.getStore();
      return requestTokenJson(
        options.httpClient,
        url,
        init,
        { context: current?.context },
        current?.trace,
      );
    },
    locationStore: options.locationStore,
  });
  return {
    async resolve(input, runOptions) {
      const { context, signal = context?.abortSignal } = runOptions ?? {};
      signal?.throwIfAborted();
      // 共享 HTTP 不能继承某个会话的取消信号，否则取消 A 会一并中断 B 的签发。
      const pending = execution.run(
        {
          context: context ? { trace: context.trace, logger: context.logger } : undefined,
          trace: input.trace ?? context?.trace,
        },
        () =>
          client.resolve({
            origin:
              input.family === "zai"
                ? resolveZaiBusinessBaseUrl(options.env)
                : resolveBigModelApiOrigin(options.env),
            family: input.family,
            loginToken: input.accessToken,
            accountId: input.accountIdentity,
            personalProjectSelection: "default",
          }),
      );
      if (!signal) return (await pending).token;
      const cancelled = Promise.withResolvers<never>();
      const onAbort = () => cancelled.reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      try {
        const material = await Promise.race([pending, cancelled.promise]);
        signal.throwIfAborted();
        return material.token;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    clear() {
      client.clear();
      execution.disable();
    },
  };
}
