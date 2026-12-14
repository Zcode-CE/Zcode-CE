// Modified by ZCode: 基于上游 82a618d4 同名文件，定位写入走 CE 锁内代次复核，只记录固定事件。
import {
  ApiError,
  ProjectAccessTokenClient,
  ProjectAccessTokenError,
  ProjectAccessTokenHttpStatusError,
  ProjectAccessTokenTransientError,
  projectAccessTokenRetryAfterMs,
  type ApiClient,
} from "@zcode/shared";
import {
  OAUTH_SESSION_REVISION_KEY,
  type LocalCredentialService,
} from "#src/credential/credential.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { readApiJson } from "#src/providers/api/apiJson.js";

const log = createServiceLogger("project-access-token");

/** 个人、团队和附加工作区共用这个 HTTP 边界。业务 envelope 原样交给 shared，不能提前解包 data。 */
export function createAccountProjectTokenClient(
  apiClient: ApiClient,
  credentials: Pick<LocalCredentialService, "load" | "updateMany" | "recoverUnreadable">,
  getLoginRevision: () => string | null,
): ProjectAccessTokenClient {
  async function writeLocation(key: string, value: string | null, assertCurrent?: () => void) {
    // 锁内同时拒绝外部窗口的换代（expected）和本进程的迟到写（assertCurrent）。
    const committed = await credentials.updateMany(
      { [key]: value },
      {
        expected: { [OAUTH_SESSION_REVISION_KEY]: getLoginRevision() },
        assertCurrent,
      },
    );
    if (!committed) throw new ProjectAccessTokenError("project_token_scope_invalidated");
  }

  return new ProjectAccessTokenClient({
    request: async (url, init) => {
      try {
        return await readApiJson(apiClient, url, { ...init, timeoutMs: 15_000 });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const status = error.status;
        // 仅明确的 404 允许签发端废弃旧定位；业务拒绝不能触发新建 Key。
        if (status === 404) return { code: 404 };
        if (status === 429 || (status !== undefined && status >= 500 && status < 600)) {
          throw new ProjectAccessTokenTransientError({
            kind: "http",
            status,
            ...(status === 429
              ? {
                  retryAfterMs: projectAccessTokenRetryAfterMs(
                    error.responseHeaders?.["retry-after"],
                  ),
                }
              : {}),
          });
        }
        if (status !== undefined) {
          if (status >= 200 && status < 300)
            throw new ProjectAccessTokenError("project_token_invalid_response");
          throw new ProjectAccessTokenHttpStatusError(status);
        }
        if (error.cause instanceof TypeError)
          throw new ProjectAccessTokenTransientError({ kind: "network" });
        // 共享签发不接收单次模型请求的 AbortSignal；这里只会被 Host 内部超时中断。
        if (
          error.cause instanceof DOMException &&
          ["AbortError", "TimeoutError"].includes(error.cause.name)
        ) {
          throw new ProjectAccessTokenTransientError({ kind: "timeout" });
        }
        throw error;
      }
    },
    // 单键 save/delete 没有锁内 guard；复用批量事务，禁止旧登录的迟到写覆盖新定位。
    locationStore: {
      load: (key) => credentials.load(key),
      save: writeLocation,
      delete: (key, assertCurrent) => writeLocation(key, null, assertCurrent),
      recoverUnreadable: (key, assertCurrent) => credentials.recoverUnreadable(key, assertCurrent),
    },
    observe: (event) => log.warn(undefined, "项目令牌签发诊断", event),
  });
}
