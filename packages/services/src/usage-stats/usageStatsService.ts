import type {
  ApiClient,
  AppUsageRequest,
  AppUsageSnapshot,
  CodingPlanUsageRequest,
  CodingPlanRegularTpsRequest,
  CodingPlanUsageSnapshot,
  CodingPlanResetOpportunityRequest,
  CodingPlanResetOpportunityResult,
  CodingPlanResetScopeRequest,
  CodingPlanResetStatusSnapshot,
  CodingPlanResetUseRequest,
  CodingPlanResetUseResult,
  UsageEntitlementRequest,
  UsageEntitlementSnapshot,
  UsageStatsRequest,
  UsageStatsSnapshot,
} from "@zcode/shared";
import { isCodingPlanModelProviderId, isStartPlanModelProviderId } from "@zcode/shared";
import type { LocalCredentialService } from "../credential/credential.js";
import { withOAuthSessionRevision } from "../oauth/repo/oauthCredentialRepo.js";
import type { IAccountRequestAuthService } from "../model-provider/accountRequestAuthService.js";
import type { IZCodeAgentService } from "../zcode-agent/zcodeAgent.js";
import type { IUsageStatsService } from "./usageStats.js";
import {
  BigModelUsageQuotaProvider,
  type UsageApiAuthorizationRequest,
  type UsageApiAuthorization,
} from "./providers/bigmodelUsageQuotaProvider.js";
import type { OfficialMcpCredentialSource } from "./providers/zcodeMcpQuotaProvider.js";

interface UsageStatsServiceDependencies {
  apiClient: ApiClient;
  accountRequestAuthService: Pick<
    IAccountRequestAuthService,
    "resolveAccessCurrent" | "resolveCurrent" | "assertCurrent"
  >;
  resolveApiAuthorization?: (
    request: UsageApiAuthorizationRequest,
  ) => Promise<UsageApiAuthorization | null>;
  credentialService?: Pick<LocalCredentialService, "load" | "loadMany">;
  env?: NodeJS.ProcessEnv;
  /** App Usage 经 ZCode Protocol 读取 agent 数据库真实统计。 */
  zcodeAgentService: Pick<IZCodeAgentService, "getAppUsageStats">;
  /**
   * 官方 Server MCP 额度的凭证来源（与 server MCP 调用同一套 5 个身份头）。
   * 缺省时 entitlement 快照不含 MCP 额度。
   */
  officialMcpCredentialSource?: OfficialMcpCredentialSource;
}

function isCodingPlanProviderId(providerId: string | undefined): boolean {
  return Boolean(providerId && isCodingPlanModelProviderId(providerId));
}

// Modified by ZCode: 增量自上游 aac47556——Highspeed 常规 TPS 读数的缓存时长。
const CODING_PLAN_REGULAR_TPS_CACHE_MS = 5 * 60_000;

export function createUsageStatsService(
  dependencies: UsageStatsServiceDependencies,
): IUsageStatsService {
  const quotaProvider = new BigModelUsageQuotaProvider({
    apiClient: dependencies.apiClient,
    accountRequestAuthService: dependencies.accountRequestAuthService,
    resolveApiAuthorization: dependencies.resolveApiAuthorization,
    credentialService: dependencies.credentialService,
    env: dependencies.env,
    ...(dependencies.officialMcpCredentialSource
      ? { officialMcpCredentialSource: dependencies.officialMcpCredentialSource }
      : {}),
  });

  // Modified by ZCode: 增量自上游 aac47556——Highspeed 常规 TPS 的短缓存 + in-flight 去重，
  // 避免同一 provider/账号在面板刷新时重复打 monitor。
  const regularTpsCache = new Map<string, { expiresAt: number; value: number | undefined }>();
  const regularTpsInFlight = new Map<string, Promise<number | undefined>>();

  // 签发之后还有订阅和 monitor IO。另一个窗口或 CLI 可能在此期间换号，
  // 既不能把旧快照交给新登录，也不能让新账号加入旧账号的 TPS 在途请求。
  async function withAccountRevision<T>(
    request: Pick<UsageEntitlementRequest, "preferredProviderId" | "accountAccess">,
    read: (revision: string | null) => Promise<T>,
  ): Promise<T> {
    const store = dependencies.credentialService;
    const { preferredProviderId } = request;
    if (
      !store ||
      !request.accountAccess ||
      !preferredProviderId ||
      !isCodingPlanModelProviderId(preferredProviderId) ||
      isStartPlanModelProviderId(preferredProviderId)
    )
      return read(null);
    return withOAuthSessionRevision(store, read);
  }

  function regularTpsCacheKey(
    request: CodingPlanRegularTpsRequest,
    revision: string | null,
  ): string {
    return JSON.stringify([
      revision,
      request.preferredProviderId,
      // Team scope（organizationId/projectId）已内含在 accountAccess 里，整体入 key，
      // 避免同一 provider 下不同账号或不同团队项目共用同一条 TPS 缓存。
      request.accountAccess,
      request.timeZone ?? null,
    ]);
  }

  return {
    async getAppUsageSnapshot(request: AppUsageRequest): Promise<AppUsageSnapshot> {
      // App Usage 现读取 agent 数据库真实统计（model_usage/turn_usage/tool_usage），
      // 经 ZCode Protocol usage/stats 取回。不再读本地 session JSON 估算。
      return dependencies.zcodeAgentService.getAppUsageStats({
        range: request.range,
        timeZone: request.timeZone,
      });
    },
    async getCodingPlanUsageSnapshot(
      request: CodingPlanUsageRequest,
    ): Promise<CodingPlanUsageSnapshot> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        // Coding Plan 页面只允许预置的 Z.AI/BigModel Coding Plan 账号。
        // 普通 provider id 不能进入 monitor 链路，避免误读 API Key 或环境变量。
        throw new Error("no_bigmodel_api_key");
      }
      return withAccountRevision(request, () => quotaProvider.getCodingPlanUsageSnapshot(request));
    },
    async getCodingPlanRegularTps(
      request: CodingPlanRegularTpsRequest,
    ): Promise<number | undefined> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        throw new Error("no_bigmodel_api_key");
      }
      return withAccountRevision(request, async (revision) => {
        const key = regularTpsCacheKey(request, revision);
        const cached = regularTpsCache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.value;
        const existing = regularTpsInFlight.get(key);
        if (existing) return existing;

        const requestPromise = quotaProvider
          .getCodingPlanRegularTps(request)
          .then((value) => {
            regularTpsCache.set(key, {
              expiresAt: Date.now() + CODING_PLAN_REGULAR_TPS_CACHE_MS,
              value,
            });
            return value;
          })
          .finally(() => {
            regularTpsInFlight.delete(key);
          });
        regularTpsInFlight.set(key, requestPromise);
        return requestPromise;
      });
    },
    async getCodingPlanResetStatus(
      request: CodingPlanResetScopeRequest,
    ): Promise<CodingPlanResetStatusSnapshot> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        throw new Error("no_bigmodel_api_key");
      }
      return quotaProvider.getCodingPlanResetStatus(request);
    },
    async requestCodingPlanResetOpportunity(
      request: CodingPlanResetOpportunityRequest,
    ): Promise<CodingPlanResetOpportunityResult> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        throw new Error("no_bigmodel_api_key");
      }
      return quotaProvider.requestCodingPlanResetOpportunity(request);
    },
    async useCodingPlanReset(
      request: CodingPlanResetUseRequest,
    ): Promise<CodingPlanResetUseResult> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        throw new Error("no_bigmodel_api_key");
      }
      return quotaProvider.useCodingPlanReset(request);
    },
    async markCodingPlanResetHistoryRead(request: CodingPlanResetScopeRequest): Promise<void> {
      if (!isCodingPlanProviderId(request.preferredProviderId)) {
        throw new Error("no_bigmodel_api_key");
      }
      await quotaProvider.markCodingPlanResetHistoryRead(request);
    },
    async getSnapshot(request: UsageStatsRequest): Promise<UsageStatsSnapshot> {
      // App Usage 已迁移到 getAppUsageSnapshot（agent 数据库）。getSnapshot 仅服务 Coding Plan monitor 链路。
      // 任何 monitor 失败都不能回退本地数据，保持数据源隔离。
      return withAccountRevision(request, () => quotaProvider.getUsageStatsSnapshot(request));
    },
    async getEntitlementSnapshot(
      request: UsageEntitlementRequest = {},
    ): Promise<UsageEntitlementSnapshot> {
      return withAccountRevision(request, () => quotaProvider.getSnapshotForRequest(request));
    },
  };
}
