// Modified by ZCode: 从 zcodeAgentService 提取运行时请求头的转发、应答和撤销生命周期。
import {
  resolveWorkspaceKey,
  zcodeProviderRuntimeHeadersCancelledSchema,
  zcodeProviderRuntimeHeadersRequestParamsSchema,
  type TraceId,
  type ZCodeProtocolRequest,
  type ZCodeProtocolRequestId,
  type ZCodeProviderRuntimeHeadersRequestParams,
} from "@zcode/shared";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  AccountRequestAuthMaterial,
  IAccountRequestAuthService,
} from "#src/model-provider/accountRequestAuthService.js";
import {
  ZCODE_PROVIDER_RUNTIME_HEADERS_CAPABILITY_MISSING_CODE,
  ZCODE_PROVIDER_RUNTIME_HEADERS_UNAVAILABLE_CODE,
  type ZCodeAgentRespondProviderRuntimeHeadersParams,
  type ZCodeAgentSessionCaptchaCapabilityParams,
  type ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import {
  SessionEmitter,
  sessionEventKey,
  sessionRequestKey,
  type ZCodeAgentSessionEvents,
} from "./zcodeAgentSessionEvents.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";

interface PendingHeaders {
  client: ZCodeProtocolClient;
  protocolRequestId: ZCodeProtocolRequestId;
  sessionKey: string;
  request: ZCodeProviderRuntimeHeadersRequestParams;
  responding: boolean;
}

const PROVIDER_RUNTIME_HEADER_ALLOWLIST = [
  "X-Aliyun-Captcha-Verify-Param",
  "X-Aliyun-Captcha-Verify-Region",
] as const;

// 渲染层只能提供验证码材料，不能覆盖 Host 持有的账号凭据。
function mergeProviderRuntimeHeaders(
  requestAuth: AccountRequestAuthMaterial,
  runtimeProviderHeaders: Record<string, string> | undefined,
): AccountRequestAuthMaterial {
  const headers: Record<string, string> = { ...requestAuth.headers };
  if (runtimeProviderHeaders) {
    for (const [rawName, rawValue] of Object.entries(runtimeProviderHeaders)) {
      const lower = rawName.trim().toLowerCase();
      const canonical = PROVIDER_RUNTIME_HEADER_ALLOWLIST.find(
        (name) => name.toLowerCase() === lower,
      );
      const value = rawValue.trim();
      if (canonical && value) headers[canonical] = value;
    }
  }
  return {
    ...(requestAuth.apiKey ? { apiKey: requestAuth.apiKey } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

export function createZCodeAgentRuntimeHeadersLifecycle(
  accountAuth: IAccountRequestAuthService | undefined,
  sessions: Pick<ZCodeAgentSessionEvents, "emit" | "hasSubscriber">,
  logger: ServiceLogger,
) {
  const requests = new Map<string, PendingHeaders>();
  const capabilities = new Map<string, SessionEmitter<never>>();

  function failUnavailable(
    key: string,
    pending: PendingHeaders,
    workspace: ZCodeAgentWorkspaceTarget,
    subscribed: boolean,
    traceId?: TraceId,
  ): void {
    const { request } = pending;
    const reasonCode = subscribed
      ? ZCODE_PROVIDER_RUNTIME_HEADERS_CAPABILITY_MISSING_CODE
      : ZCODE_PROVIDER_RUNTIME_HEADERS_UNAVAILABLE_CODE;
    // 先摘除等待项，再写原 client；迟到的界面应答不能复活它或把材料交给下一代进程。
    requests.delete(key);
    void pending.client
      .respond(pending.protocolRequestId, {
        headersApplied: false,
        errorMessage:
          `${reasonCode}: this client cannot solve the start-plan captcha challenge ` +
          (subscribed
            ? "(no subscriber declared captcha rendering capability)"
            : "(no session event subscriber available to render it)"),
      })
      .catch((error: unknown) => {
        logger.debug(traceId, "验证码不可用响应发送失败", {
          requestId: request.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    logger.warn(traceId, "start-plan 验证码头请求无法在本端完成，快速失败", {
      providerId: request.providerId,
      modelId: request.modelSelection.modelId,
      sessionId: request.sessionId,
      requestId: request.requestId,
      workspaceKey: resolveWorkspaceKey(workspace),
      reasonCode,
    });
  }

  function onDynamicSessionCaptchaCapability(params: ZCodeAgentSessionCaptchaCapabilityParams) {
    const sessionKey = sessionEventKey(params, params.sessionId);
    let emitter = capabilities.get(sessionKey);
    if (!emitter) {
      emitter = new SessionEmitter<never>(() => {
        // 最后一位验证者退订后，界面已无法应答；不能等到 CLI 的总超时。
        // 普通账号和已获界面应答的请求正在由 Host 解析，均不依赖声明者。
        for (const [key, pending] of requests) {
          if (pending.sessionKey === sessionKey && !pending.responding) {
            failUnavailable(key, pending, params, sessions.hasSubscriber(sessionKey));
          }
        }
      });
      capabilities.set(sessionKey, emitter);
    }
    return emitter.event;
  }

  function cancel(key: string, pending: PendingHeaders): void {
    requests.delete(key);
    const { requestId, sessionId, workspace } = pending.request;
    logger.info(undefined, "Provider runtime headers 请求已取消", {
      requestId,
      sessionId,
      workspaceKey: resolveWorkspaceKey(workspace),
    });
  }

  function acceptCancellation(
    client: ZCodeProtocolClient,
    workspace: ZCodeAgentWorkspaceTarget,
    params: unknown,
  ): void {
    const parsed = zcodeProviderRuntimeHeadersCancelledSchema.safeParse(params);
    if (!parsed.success) return;
    const { sessionId, requestId, workspace: source } = parsed.data;
    if (resolveWorkspaceKey(source) !== resolveWorkspaceKey(workspace)) return;
    const key = sessionRequestKey(sessionEventKey(workspace, sessionId), requestId);
    const pending = requests.get(key);
    if (pending?.client === client) cancel(key, pending);
  }

  async function resolveAccountRequestAuth(request: ZCodeProviderRuntimeHeadersRequestParams) {
    if (!request.accountAccess || !accountAuth) return undefined;
    return accountAuth.resolveCurrent({
      providerId: request.providerId,
      modelId: request.modelSelection.modelId,
      accountAccess: request.accountAccess,
      reason: request.reason,
    });
  }

  function requestInfo(request: ZCodeProviderRuntimeHeadersRequestParams) {
    return {
      modelId: request.modelSelection.modelId,
      providerId: request.providerId,
      requestId: request.requestId,
      sessionId: request.sessionId,
      workspaceKey: resolveWorkspaceKey(request.workspace),
    };
  }

  async function respondAccountRequestAuthWithoutInteraction(key: string, pending: PendingHeaders) {
    pending.responding = true;
    try {
      const requestAuth = await resolveAccountRequestAuth(pending.request);
      if (requests.get(key) !== pending) return;
      if (!requestAuth) throw new Error("Account request auth resolver returned no material");
      await pending.client.respond(pending.protocolRequestId, {
        headersApplied: true,
        requestAuth,
      });
      logger.info(undefined, "ZCode provider runtime headers 已应用", requestInfo(pending.request));
    } catch (error) {
      if (requests.get(key) !== pending) return;
      await respondAuthFailure(pending, error);
    } finally {
      if (requests.get(key) === pending) requests.delete(key);
    }
  }

  function respondAuthFailure(pending: PendingHeaders, error: unknown): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn(undefined, "ZCode provider runtime headers 应用失败", {
      ...requestInfo(pending.request),
      error: errorMessage,
    });
    return pending.client.respond(pending.protocolRequestId, {
      headersApplied: false,
      errorMessage,
    });
  }

  async function respondProviderRuntimeHeaders(
    params: ZCodeAgentRespondProviderRuntimeHeadersParams,
  ): Promise<void> {
    const sessionKey = sessionEventKey(params.workspace, params.sessionId);
    const key = sessionRequestKey(sessionKey, params.requestId);
    const pending = requests.get(key);
    if (!pending || pending.responding) {
      logger.debug(
        undefined,
        pending
          ? "ZCode provider runtime headers 应答已在处理中（幂等忽略）"
          : "ZCode provider runtime headers 应答找不到 pending 请求（幂等忽略）",
        {
          requestId: params.requestId,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params.workspace),
        },
      );
      return;
    }
    pending.responding = true;
    try {
      if (!params.response.headersApplied) {
        requests.delete(key);
        await pending.client.respond(pending.protocolRequestId, {
          headersApplied: false,
          ...(params.response.errorMessage ? { errorMessage: params.response.errorMessage } : {}),
        });
        return;
      }
      const material = await resolveAccountRequestAuth(pending.request);
      // 解析期间的 CLI 取消或进程失效优先，迟到凭据不得再发给 Agent。
      if (requests.get(key) !== pending) return;
      if (!material) throw new Error("Account request auth resolver returned no material");
      const requestAuth = mergeProviderRuntimeHeaders(
        material,
        params.response.runtimeProviderHeaders,
      );
      requests.delete(key);
      await pending.client.respond(
        pending.protocolRequestId,
        requestAuth.apiKey || requestAuth.headers
          ? { headersApplied: true, requestAuth }
          : { headersApplied: false, errorMessage: "Provider request auth is missing" },
      );
      logger.info(undefined, "ZCode provider runtime headers 已应用（渲染层应答）", {
        ...requestInfo(pending.request),
        reason: pending.request.reason,
      });
    } catch (error) {
      if (requests.get(key) !== pending) return;
      requests.delete(key);
      await respondAuthFailure(pending, error);
    }
  }

  function acceptRequest(
    client: ZCodeProtocolClient,
    workspace: ZCodeAgentWorkspaceTarget,
    request: ZCodeProtocolRequest,
  ): void {
    const parsed = zcodeProviderRuntimeHeadersRequestParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Invalid provider runtime headers request params",
        data: parsed.error.flatten(),
      });
      return;
    }
    const data = parsed.data;
    const sessionKey = sessionEventKey(workspace, data.sessionId);
    const key = sessionRequestKey(sessionKey, data.requestId);
    const pending: PendingHeaders = {
      client,
      protocolRequestId: request.id,
      sessionKey,
      request: data,
      responding: false,
    };
    requests.set(key, pending);
    logger.info(request.trace?.traceId, "收到 ZCode provider runtime headers 请求", {
      modelId: data.modelSelection.modelId,
      providerId: data.providerId,
      requestId: data.requestId,
      sessionId: data.sessionId,
      turnId: data.turnId ?? null,
      workspaceKey: resolveWorkspaceKey(workspace),
      workspacePath: workspace.workspacePath,
    });
    if (!accountAuth || !data.accountAccess) {
      requests.delete(key);
      void client.respond(request.id, {
        headersApplied: false,
        errorMessage: "Provider request auth is unavailable",
      });
      return;
    }
    if (data.accountAccess.mode !== "start-plan") {
      void respondAccountRequestAuthWithoutInteraction(key, pending);
      return;
    }
    // Bot 有会话订阅但没有验证能力；两道判据不能合并。
    const subscribed = sessions.hasSubscriber(sessionKey);
    if (!subscribed || !capabilities.get(sessionKey)?.hasListeners) {
      failUnavailable(key, pending, workspace, subscribed, request.trace?.traceId);
      return;
    }
    sessions.emit(sessionKey, { type: "providerRuntimeHeaders.request", request: data });
  }

  return {
    acceptRequest,
    acceptCancellation,
    respondProviderRuntimeHeaders,
    onDynamicSessionCaptchaCapability,
    get pendingCount() {
      return requests.size;
    },
    invalidate(client: ZCodeProtocolClient) {
      for (const [key, pending] of requests) {
        if (pending.client === client) cancel(key, pending);
      }
    },
    dispose() {
      for (const emitter of capabilities.values()) emitter.dispose();
      capabilities.clear();
      requests.clear();
    },
  };
}
