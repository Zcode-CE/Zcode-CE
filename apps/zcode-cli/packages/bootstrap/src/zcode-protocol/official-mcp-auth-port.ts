/* Agent 侧的官方 MCP 身份头端口。
   Agent 进程不是身份权威：经 interaction/requestOfficialMcpAuthHeaders 反向请求 host，
   由 host 解析当前 Coding Plan 凭证后回传本次请求的身份头。凭证不落 runtime config、
   不持久化、不进日志。 */
import {
  zcodeOfficialMcpAuthHeadersResponseSchema,
  zcodeProtocolMethods,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import type { OfficialMcpAuthHeadersPort } from "@zcode/contracts";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

let requestSequence = 0;

/** 端口只需要发反向请求的能力，不需要整个 server context。 */
export type OfficialMcpAuthRequestContext = Pick<ZCodeProtocolAgentServerContext, "requestClient">;

/**
 * 构造经协议反向请求取身份头的端口。
 *
 * `resolveContext` 是惰性的：MCP 连接池的构造早于 ZCodeProtocolAgentServer，
 * server 就绪前返回 undefined，此时按不可用处理（不降级为匿名请求）。
 *
 * 失败一律走返回值（ok:false + 可枚举 reason），不抛异常：
 * 传输层异常统一归为 official_auth_unavailable，由 MCP adapter 置该 server 为 failed。
 *
 * workspace 用于请求上下文与审计；Host 通过发起请求的 stdio 连接返回响应。
 */
export function createOfficialMcpAuthHeadersPort(input: {
  resolveContext: () => OfficialMcpAuthRequestContext | undefined;
  resolveWorkspace: (input: {
    workspaceIdentity?: string;
    workspacePath?: string;
  }) => ZCodeWorkspaceRef | undefined;
}): OfficialMcpAuthHeadersPort {
  return {
    async resolveHeaders(request) {
      const context = input.resolveContext();
      const workspace = input.resolveWorkspace({
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        ...(request.workspacePath ? { workspacePath: request.workspacePath } : {}),
      });
      if (!context || !workspace) {
        return { ok: false, reason: "official_auth_unavailable" };
      }
      requestSequence += 1;
      try {
        return await context.requestClient(
          zcodeProtocolMethods.interactionRequestOfficialMcpAuthHeaders,
          {
            mcpKey: request.mcpKey,
            pluginId: request.pluginId,
            requestId: `official-mcp-auth:${requestSequence}`,
            targetOrigin: request.targetOrigin,
            workspace,
          },
          zcodeOfficialMcpAuthHeadersResponseSchema,
          request.signal ? { signal: request.signal } : {},
        );
      } catch {
        // host 不可达/协议错误：按不可用处理。错误详情不带出（可能含请求上下文），
        // host 侧已记录不含秘密的分类日志。
        return { ok: false, reason: "official_auth_unavailable" };
      }
    },
  };
}
