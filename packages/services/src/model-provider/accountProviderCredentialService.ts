import {
  ProjectAccessTokenError,
  resolveBigModelApiOrigin,
  resolveZaiBusinessBaseUrl,
  type ApiClient,
  type ProviderFamilyDomain,
  type ZCodeAccountAccess,
} from "@zcode/shared";
import type {
  CredentialMutationEvent,
  LocalCredentialService,
} from "#src/credential/credential.js";
import type { OAuthCredentialRepo } from "#src/oauth/repo/oauthCredentialRepo.js";
import { createAccountProjectTokenClient } from "./accountProjectTokenClient.js";
import {
  resolveCurrentAccountAccess,
  type AccountProviderConnectionSettings,
} from "./accountProviderConnectionResolver.js";
import { createAccountProviderRequestAuthService } from "./accountProviderRequestAuthService.js";
import {
  createAccountRequestAuthService,
  type IAccountRequestAuthService,
} from "./accountRequestAuthService.js";

type CodingPlanAccess = Exclude<ZCodeAccountAccess, { planKind: "start-plan" }>;

export interface HostAccountRequestAuthService extends IAccountRequestAuthService {
  loadAccountIdentity(family: ProviderFamilyDomain): Promise<string | null>;
  loadPersonalProjectToken(family: ProviderFamilyDomain, accountId: string): Promise<string | null>;
  onCredentialMutation(event: CredentialMutationEvent): void;
}

/**
 * 一个 Host 只装配一个换证客户端。静态连接、登录后尚未选中的个人权益和显式团队查询
 * 共用该实例；短期令牌不经过长期 Key 的读写接口，也不进入通用 RPC。
 */
export function createHostAccountRequestAuthService(options: {
  apiClient: ApiClient;
  credentialService: LocalCredentialService;
  oauthCredentialRepo: OAuthCredentialRepo;
  readSettings: () => Promise<AccountProviderConnectionSettings>;
}): HostAccountRequestAuthService {
  const { oauthCredentialRepo, readSettings } = options;
  let revision: string | null | undefined;
  const tokens = createAccountProjectTokenClient(
    options.apiClient,
    options.credentialService,
    () => revision ?? null,
  );
  let generation = 0;
  const loadAccountIdentity = async (family: ProviderFamilyDomain) =>
    (await oauthCredentialRepo.loadUserProfile(family))?.id ?? null;

  async function resolveProjectToken(
    access: CodingPlanAccess,
    expectedAccountId?: string,
  ): Promise<string | null> {
    const { family } = access;
    const captured = generation;
    const previousRevision = revision;
    const session = await oauthCredentialRepo.loadProjectSession(family);
    if (captured !== generation)
      throw new ProjectAccessTokenError("project_token_scope_invalidated");
    if (!session || (expectedAccountId !== undefined && session.accountId !== expectedAccountId))
      return null;
    // 外部 CLI / 窗口重登时可能复用同一 access，且不会触发本进程的 onCredentialMutation。
    // 先到的并发读取已经切代时，不允许后到的旧快照把缓存切回去。
    if (revision !== session.revision) {
      if (previousRevision !== revision)
        throw new ProjectAccessTokenError("project_token_scope_invalidated");
      if (revision !== undefined) tokens.clear();
      revision = session.revision;
    }
    const { token } = await tokens.resolve({
      origin:
        family === "zai"
          ? resolveZaiBusinessBaseUrl(process.env)
          : resolveBigModelApiOrigin(process.env),
      family,
      loginToken: session.loginToken,
      accountId: session.accountId,
      ...(access.planKind === "team-coding-plan"
        ? { team: { organizationId: access.organizationId, projectId: access.projectId } }
        : { personalProjectSelection: "non-team" }),
    });
    // 其他窗口或 CLI 也会写同一凭据文件；进程内 clear 不能替代签发后的快照复核。
    const current = await oauthCredentialRepo.loadProjectSession(family);
    if (
      captured !== generation ||
      current?.accountId !== session.accountId ||
      current.loginToken !== session.loginToken ||
      current.revision !== session.revision
    ) {
      throw new ProjectAccessTokenError("project_token_scope_invalidated");
    }
    return token;
  }

  const auth = createAccountRequestAuthService(
    createAccountProviderRequestAuthService({
      resolveCurrentAccountAccess: (access) =>
        resolveCurrentAccountAccess({ access, readSettings, loadAccountIdentity }),
      loadOAuthTokenSet: (provider) => oauthCredentialRepo.loadTokenSet(provider),
      resolveProjectToken,
    }),
  );
  return {
    ...auth,
    loadAccountIdentity,
    loadPersonalProjectToken(family: ProviderFamilyDomain, accountId: string) {
      return resolveProjectToken(
        { type: "zhipu-account", family, planKind: "individual-coding-plan" },
        accountId,
      );
    },
    onCredentialMutation(event: CredentialMutationEvent) {
      // 只失效登录材料，不让定位元数据写入清掉本次正在签发的请求。
      if (
        !(event.operation === "recover" && event.keys.length === 0) &&
        !event.keys.some(
          (key) =>
            key === "zcodejwttoken" ||
            (key.startsWith("oauth:") && key !== "oauth:login_attribution"),
        )
      )
        return;
      generation++;
      revision = undefined;
      tokens.clear();
    },
  };
}
