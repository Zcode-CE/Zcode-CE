// Modified by ZCode: 对齐上游 82a618d4 的编程套餐用途，预热只确认团队项目的专用 Key ID。
import { API_KEY_USAGE_SCENE, type ApiClient } from "@zcode/shared";
import { readApiJson } from "#src/providers/api/apiJson.js";

const BIGMODEL_TEAM_PLAN_API_KEY_NAME = "zcode-team-api-key";
const BIGMODEL_TEAM_PLAN_API_KEY_TYPE = 2;

export interface BigModelTeamPlanBizContext {
  organizationId: string;
  projectId: string;
}

interface BigModelTeamPlanApiKeySummary {
  apiKey?: string | null;
  keyType?: number | null;
  name?: string | null;
}

interface BigModelBizEnvelope<T> {
  code?: number | string;
  msg?: string;
  success?: boolean;
  data?: T | null;
}

export interface BigModelTeamPlanApiKeyEnsureResult {
  status: "existing" | "created" | "missing";
  code: number | null;
  noValidAuthorization?: boolean;
}

function createBigModelBizHeaders(
  authorization: string,
  teamContext: BigModelTeamPlanBizContext,
): Record<string, string> {
  return {
    Authorization: authorization,
    "Content-Type": "application/json",
    "bigmodel-organization": teamContext.organizationId,
    "bigmodel-project": teamContext.projectId,
  };
}

function isUsableBigModelTeamPlanApiKey(item: BigModelTeamPlanApiKeySummary): boolean {
  return (
    item?.name === BIGMODEL_TEAM_PLAN_API_KEY_NAME &&
    item.keyType === BIGMODEL_TEAM_PLAN_API_KEY_TYPE &&
    typeof item.apiKey === "string" &&
    Boolean(item.apiKey.trim())
  );
}

export async function ensureBigModelTeamPlanProjectApiKeyWithStatus(params: {
  apiClient: ApiClient;
  authorization: string;
  host: string;
  teamContext: BigModelTeamPlanBizContext;
  timeoutMs: number;
}): Promise<BigModelTeamPlanApiKeyEnsureResult> {
  const listUrl = buildBigModelTeamPlanApiKeysUrl(params.host, params.teamContext);
  const listPayload = await readApiJson<BigModelBizEnvelope<BigModelTeamPlanApiKeySummary[]>>(
    params.apiClient,
    listUrl,
    {
      method: "GET",
      timeoutMs: params.timeoutMs,
      headers: createBigModelBizHeaders(params.authorization, params.teamContext),
    },
  );
  // 查询失败不是空列表，不能因此在每次刷新时重复创建团队 Key。
  if (!isSuccessfulBigModelBizEnvelope(listPayload) || !Array.isArray(listPayload.data)) {
    throw new Error("team_project_key_list_failed");
  }
  if (listPayload.data.some(isUsableBigModelTeamPlanApiKey)) {
    return {
      status: "existing",
      code: typeof listPayload.code === "number" ? listPayload.code : null,
    };
  }

  // 一个账号可能有多个 Team Plan 项目，每个项目都需要自己的 keyType=2
  // 项目级 API Key；只给当前选中团队创建会导致切换到其他团队后 runtime 无法投影。
  const createPayload = await readApiJson<BigModelBizEnvelope<BigModelTeamPlanApiKeySummary>>(
    params.apiClient,
    listUrl,
    {
      method: "POST",
      timeoutMs: params.timeoutMs,
      headers: createBigModelBizHeaders(params.authorization, params.teamContext),
      body: JSON.stringify({
        name: BIGMODEL_TEAM_PLAN_API_KEY_NAME,
        keyType: BIGMODEL_TEAM_PLAN_API_KEY_TYPE,
        usageScene: API_KEY_USAGE_SCENE.CODING_PLAN,
      }),
    },
  );
  const createData = isSuccessfulBigModelBizEnvelope(createPayload)
    ? (createPayload.data ?? null)
    : null;
  const created = createData && isUsableBigModelTeamPlanApiKey(createData);
  return {
    status: created ? "created" : "missing",
    code: typeof createPayload.code === "number" ? createPayload.code : null,
    noValidAuthorization:
      typeof createPayload.msg === "string" &&
      createPayload.msg.includes("暂无有效的团队套餐授权记录"),
  };
}

function buildBigModelTeamPlanApiKeysUrl(
  host: string,
  teamContext: BigModelTeamPlanBizContext,
): string {
  return (
    `${host}/api/biz/v1/organization/${encodeURIComponent(teamContext.organizationId)}` +
    `/projects/${encodeURIComponent(teamContext.projectId)}/api_keys`
  );
}

function isSuccessfulBigModelBizEnvelope(envelope: BigModelBizEnvelope<unknown>): boolean {
  if (envelope.success === false) {
    return false;
  }
  if (envelope.code !== undefined) {
    return (
      envelope.code === 0 ||
      envelope.code === 200 ||
      envelope.code === "0" ||
      envelope.code === "200"
    );
  }
  return envelope.success === true || envelope.data !== undefined;
}
