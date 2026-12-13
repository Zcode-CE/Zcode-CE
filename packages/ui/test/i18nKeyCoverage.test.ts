import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  createAccountProviderRequestAuthService,
  createUsageStatsService,
} from "@zcode/services/node";
import {
  APP_USAGE_RANGES,
  BUILTIN_MODEL_PROVIDER_IDS,
  MANUAL_CLAIM_FAILURE_MESSAGE_KEYS,
  classifyManualClaimCode,
  MCP_SERVER_FAILURE_KINDS,
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  OFF_PEAK_TICKET_EXPIRED_MARKER,
  REMOTE_ASSET_INSTALL_MODES,
  SHORTCUT_COMMANDS,
  STORAGE_CATEGORY_IDS,
  appToolSearchModeSchema,
  databaseStartupErrorCodeSchema,
  getModelProviderFamilySpec,
  zcodeMcpListResultSchema,
  type CodingPlanUsageRequest,
  type ZCodeMcpServer,
} from "@zcode/shared";
import {
  WORKFLOW_RUN_OBSERVATION_STATUSES,
  WORKFLOW_RUN_STOP_REASONS,
  sessionErrorInfoSchema,
  toolCallGetWorkflowRunDisplaySchema,
  workflowRunArtifactKindSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { ChatErrorBanner } from "../src/ChatErrorBanner.js";
import { FeishuConnectionError } from "../src/BotsDialog/FeishuConnectionError.js";
import { WorkflowRunSubagentRoster } from "../src/ToolCallBlocks/renderers/get-workflow-run-roster.js";
import { WorkflowRunPhaseTrack } from "../src/ToolCallBlocks/renderers/get-workflow-run-situation.js";
import { artifactKindMessageId } from "../src/app-shell/workflow-artifacts/artifactPresentation.js";
import { BOT_PROVIDERS } from "../src/botsUi.js";
import { workflowRunStopReasonMessageId } from "../src/components/workflow-graph/run-status-presentation.js";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import en from "../src/i18n/locales/en-US.js";
import zh from "../src/i18n/locales/zh-CN.js";
import { PROVIDER_BUSINESS_ERROR_MESSAGE_IDS } from "../src/lib/providerBusinessError.js";
import { SUBAGENT_COLORS } from "../src/lib/subagentColors.js";
import { occupations } from "../src/onboarding/occupationOptions.js";
import { QUICK_PICK_SECTION_ORDER } from "../src/quickpick/quickPickCommands.js";
import {
  storageCategoryDescriptionId,
  storageCategoryTitleId,
} from "../src/resource-manager/storage/storageCategoryPresentation.js";
import {
  McpFailurePresentation,
  resolveMcpFailureMessageId,
} from "../src/settings/McpFailurePresentation.js";
import { KNOWN_CATEGORY_LABEL_IDS } from "../src/settings/pluginStoreListing.js";
import { THEME_MODES } from "../src/settings/settingsPageConfig.js";
import { UsageStatsErrorNotice } from "../src/settings/usage-stats/UsageStatsErrorNotice.js";
import { mergeMcpServerStatusSnapshots } from "../src/store/mcpStoreStatusList.js";
import { TASK_GROUP_COLORS } from "../src/workspace-grouped-tasks/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const localeDir = resolve(repoRoot, "packages/ui/src/i18n/locales");
const SCAN_DIRS = ["packages/ui/src", "packages/web/src", "packages/desktop/src"];

const locales = [
  { name: "zh-CN", messages: zh },
  { name: "en-US", messages: en },
] as const;
const zhKeys = Object.keys(zh);
// id 也可能是业务标识。只在字面量扫描中用字典的命名空间消歧，不能据此判定动态键未使用。
const NAMESPACES = new Set(zhKeys.map((key) => key.split(".", 1)[0]));

function filesUnder(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (p === localeDir) continue;
    if (entry.isDirectory()) filesUnder(p, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p);
  }
}

function literalValues(node: ts.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isConditionalExpression(node)) {
    return [...literalValues(node.whenTrue), ...literalValues(node.whenFalse)];
  }
  if (ts.isParenthesizedExpression(node)) return literalValues(node.expression);
  return [];
}

const refs = new Map<string, Set<string>>();
function addRef(key: string, file: string): void {
  if (!key.includes(".") || !NAMESPACES.has(key.split(".")[0] ?? "")) return;
  const set = refs.get(key) ?? new Set<string>();
  set.add(file);
  refs.set(key, set);
}

/** 承载 i18n 键的常见属性名。labelId 等来自能力表，键值仍是字面量，不能漏。 */
const KEY_PROPERTY_NAMES = new Set(["id", "messageId", "labelId", "titleId", "descriptionId"]);

/**
 * 前缀包装：`const t = (id) => intl.formatMessage({ id: \`browser.permission.${id}\` })` 之后，
 * `t("unsupported")` 的键是 `browser.permission.unsupported`，字面量本身不含点。
 * 只认以 "." 结尾的静态头部，其余模板按动态键跳过（无法静态判定）。
 */
function prefixedId(node: ts.Expression): string | null {
  if (!ts.isTemplateExpression(node)) return null;
  const head = node.head.text;
  return head.endsWith(".") ? head : null;
}

const files: string[] = [];
for (const dir of SCAN_DIRS) filesUnder(resolve(repoRoot, dir), files);

for (const file of files) {
  const source = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const rel = file.slice(repoRoot.length + 1);
  // 先收齐本文件的前缀包装，再判定 t("...")：包装可能写在使用点之后。
  const prefixes: string[] = [];
  (function collectPrefixes(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)) {
      const name =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
      const prefix = name && KEY_PROPERTY_NAMES.has(name) ? prefixedId(node.initializer) : null;
      if (prefix) prefixes.push(prefix);
    }
    ts.forEachChild(node, collectPrefixes);
  })(sf);
  function addCallRef(value: string): void {
    if (value.includes(".")) {
      addRef(value, rel);
      return;
    }
    for (const prefix of prefixes) addRef(prefix + value, rel);
  }
  function walk(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : null;
      // format / formatMessage 是各域常见的本地包装（`const format = (id) => intl.formatMessage({ id })`），
      // 漏掉它们会让「组件接了、字典没补」整族静默通过。
      if (
        (name === "t" ||
          name === "translate" ||
          name === "useT" ||
          name === "format" ||
          name === "formatMessage") &&
        node.arguments.length > 0
      ) {
        for (const value of literalValues(node.arguments[0] as ts.Expression)) addCallRef(value);
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const name =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
      if (name && KEY_PROPERTY_NAMES.has(name)) {
        for (const value of literalValues(node.initializer)) addRef(value, rel);
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(sf);
}

test("组件引用的字面量键在两份字典中都存在", () => {
  const missing = [...refs.entries()]
    .filter(([key]) => !Object.hasOwn(zh, key) || !Object.hasOwn(en, key))
    .map(([key, where]) => key + " ← " + [...where].slice(0, 2).join(", "));
  assert.deepEqual(
    missing,
    [],
    "缺失的键会以原文显示在界面上（示例：" + missing.slice(0, 5).join("；") + "）",
  );
});

test("中英文键集一致", () => {
  const onlyZh = zhKeys.filter((key) => !Object.hasOwn(en, key));
  const onlyEn = Object.keys(en).filter((key) => !Object.hasOwn(zh, key));
  assert.deepEqual({ onlyZh, onlyEn }, { onlyZh: [], onlyEn: [] });
});

test("中英文模板接受相同的命名参数，不限制语序和重复次数", () => {
  // IntlProvider 按参数名逐个替换；单边改名会把未替换的占位符显示给用户。
  for (const key of zhKeys) {
    if (!zh[key]?.includes("{") && !en[key]?.includes("{")) continue;
    const zhParams = new Set(zh[key]?.match(/\{[\w.-]+\}/g));
    const enParams = new Set(en[key]?.match(/\{[\w.-]+\}/g));
    assert.deepEqual(zhParams, enParams, `${key} 的中英文占位符不一致`);
  }
});

type LocaleData = (typeof locales)[number];

function labelFor({ name, messages }: LocaleData, id: string): string {
  const label = messages[id]?.trim();
  assert.ok(label && label !== id, `${name} 缺少标签：${id}`);
  assert.doesNotMatch(label, /\{[\w.-]+\}/, `${name} 的 ${id} 不接收参数`);
  return label;
}

function checkLabels(ids: readonly string[]) {
  for (const locale of locales) {
    for (const id of ids) labelFor(locale, id);
  }
}

function renderLocalized(locale: LocaleData, children: ReactNode, ...labelIds: string[]) {
  const html = renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: locale.name, children }),
  );
  for (const id of labelIds) {
    const text = renderToStaticMarkup(labelFor(locale, id));
    assert.ok(html.includes(`>${text}<`), `${locale.name} 未显示 ${id}`);
  }
  assert.doesNotMatch(html, /\{[\w.-]+\}/);
  return html;
}

test("封闭选项的专用键集与消费方一致，标签无需传参即可显示", () => {
  function checkGroup<T extends string>(
    prefix: string,
    options: readonly T[],
    messageId: (value: T) => string = (value) => prefix + value,
  ) {
    const ids = options.map(messageId);
    const keys = zhKeys.filter((key) => key.startsWith(prefix));
    assert.deepEqual(keys.sort(), ids.sort(), prefix);
    checkLabels(ids);
  }

  // 设置页隐藏的命令仍可能是快捷键冲突提示中的占用方。
  checkGroup(
    "settings.shortcuts.command.",
    SHORTCUT_COMMANDS.map(({ id }) => id),
  );
  checkGroup("quickPick.section.", QUICK_PICK_SECTION_ORDER);
  // 新建列表隐藏 Webhook，已配置机器人的列表仍按渠道显示名称。
  checkGroup(
    "bots.channel.",
    BOT_PROVIDERS.map(({ id }) => id),
  );
  checkGroup(
    "settings.themeMode.",
    THEME_MODES.map(({ mode }) => mode),
  );
  // all 用来查询累计用量，不是用量趋势页签。
  checkGroup(
    "settings.usage.range.",
    APP_USAGE_RANGES.filter((option) => option !== "all"),
  );
  checkGroup("settings.subagents.color.", SUBAGENT_COLORS);
  checkGroup("settings.toolPolicy.toolSearch.mode.", appToolSearchModeSchema.options);
  checkGroup("ssh.assetInstallMode.", REMOTE_ASSET_INSTALL_MODES);
  checkGroup("taskGroup.color.", TASK_GROUP_COLORS);
  checkGroup("resourceManager.storage.category.", STORAGE_CATEGORY_IDS, storageCategoryTitleId);
  checkGroup(
    "resourceManager.storage.categoryDescription.",
    STORAGE_CATEGORY_IDS,
    storageCategoryDescriptionId,
  );
  checkGroup("chat.toolCall.workflow.run.status.", WORKFLOW_RUN_OBSERVATION_STATUSES);
  checkGroup(
    "chat.toolCall.workflow.run.stopReason.",
    WORKFLOW_RUN_STOP_REASONS,
    workflowRunStopReasonMessageId,
  );
  checkGroup(
    "chat.toolCall.workflow.run.artifacts.kind.",
    workflowRunArtifactKindSchema.options,
    artifactKindMessageId,
  );
  checkGroup(
    "chat.toolCall.workflow.getRun.phase.state.",
    toolCallGetWorkflowRunDisplaySchema.shape.phases.unwrap().element.shape.state.options,
  );
});

test("共享前缀只校验实际的职业选项、插件分类和服务错误映射", () => {
  checkLabels(occupations.map((value) => `occupationOnboarding.${value}`));
  checkLabels(Object.values(KNOWN_CATEGORY_LABEL_IDS));
  checkLabels(Object.values(PROVIDER_BUSINESS_ERROR_MESSAGE_IDS));
  checkLabels(MCP_SERVER_FAILURE_KINDS.map(resolveMcpFailureMessageId));
  checkLabels(databaseStartupErrorCodeSchema.options.map((code) => `startup.global.error.${code}`));
});

test("领取套餐遇到验证码错误与模型请求提供不同的双语恢复指引", () => {
  const key = MANUAL_CLAIM_FAILURE_MESSAGE_KEYS[classifyManualClaimCode(3007)];
  for (const locale of locales) {
    assert.notEqual(labelFor(locale, key), labelFor(locale, "zcode.error.providerBusiness.3007"));
    assert.notEqual(
      labelFor(locale, key),
      labelFor(locale, "manual_claim_failure_captcha_unavailable"),
    );
  }
});

test("会话横幅区分附件预算、验证码、参数错误和带旧业务码的闲时票据过期", () => {
  // V4 control.lastError 直接携带投影后的 code；闲时网关的旧 3001 另带稳定标记。
  const cases = [
    [
      MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
      "Current attachments are too large to send.",
      "zcode.error.MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE",
    ],
    ["3007", "security verification", "zcode.error.providerBusiness.3007"],
    ["3001", "invalid request", "zcode.error.providerBusiness.3001"],
    [
      "3001",
      `${OFF_PEAK_TICKET_EXPIRED_MARKER}: invalid request`,
      "zcode.error.providerBusiness.3102",
    ],
  ] as const;
  for (const [code, message, id] of cases) {
    const error = sessionErrorInfoSchema.parse({
      code,
      message,
      source:
        code === MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE ? "runtime" : "provider",
      recoverable: false,
      at: 1,
    });
    for (const locale of locales) {
      const html = renderLocalized(locale, createElement(ChatErrorBanner, { error }), id);
      assert.ok(!html.includes(message), `${locale.name} 显示了 ${code} 的原始诊断`);
    }
  }
});

test("飞书和 Lark 仅在组件加载失败时引导检查部署，不误导用户解除现有绑定", () => {
  for (const locale of locales) {
    for (const provider of ["feishu", "lark"] as const) {
      const runtime = {
        botId: "test",
        provider,
        status: "error" as const,
        message: "connection failed 12345678",
      };
      const boundHint = `bots.runtime.${provider}ConnectionRecoverySuggestion`;
      for (const bound of [true, false]) {
        const loadError = renderLocalized(
          locale,
          createElement(FeishuConnectionError, {
            runtime: { ...runtime, messageId: "bots.runtime.feishuSdkLoadFailed" },
            bound,
          }),
          "bots.runtime.feishuSdkLoadFailed",
        );
        assert.ok(!loadError.includes(runtime.message));
        const recovery = bound ? boundHint : "bots.runtime.connectionBlocksBinding";
        assert.ok(!loadError.includes(labelFor(locale, recovery)));
        const interrupted = renderLocalized(
          locale,
          createElement(FeishuConnectionError, { runtime, bound }),
          recovery,
        );
        assert.ok(interrupted.includes(runtime.message));
        assert.ok(!interrupted.includes(labelFor(locale, "bots.runtime.feishuSdkLoadFailed")));
      }
    }
  }
});

function checkUsageCredentialNotice(error: string) {
  for (const locale of locales) {
    const html = renderLocalized(
      locale,
      createElement(UsageStatsErrorNotice, { error }),
      "usage.error.stats.credential",
      "settings.usage.checkApiKey",
    );
    assert.match(html, /<button\b/);
    assert.ok(!html.includes(error), `${locale.name} 显示了凭据错误原文：${error}`);
  }
}

test("编程套餐连接失效或缺少请求凭据时，用量统计引导检查账号", async (t) => {
  const unexpected = () => assert.fail("缺少连接或凭据时不应请求上游或读取本地用量");
  const service = createUsageStatsService({
    apiClient: { request: unexpected },
    zcodeAgentService: { getAppUsageStats: unexpected },
    accountRequestAuthService: createAccountProviderRequestAuthService({
      resolveCurrentAccountAccess: async () => null,
      loadOAuthTokenSet: unexpected,
      loadIndividualPlanApiKey: unexpected,
      resolveTeamPlanApiKey: async () => null,
    }),
  });
  async function checkFailure(request: CodingPlanUsageRequest) {
    await t.test(request.preferredProviderId, async () => {
      await assert.rejects(service.getCodingPlanUsageSnapshot(request), (error: unknown) => {
        assert.ok(error instanceof Error);
        checkUsageCredentialNotice(error.message);
        return true;
      });
    });
  }

  // 个人来源在请求时解析当前连接；团队来源已带项目身份，取不到项目凭据时走另一条错误路径。
  for (const accountType of ["zai", "bigmodel"] as const) {
    await checkFailure({
      range: "7d",
      preferredProviderId: getModelProviderFamilySpec(accountType).individualCodingPlanProviderId,
      accountAccess: {
        type: "zhipu-account",
        mode: "individual-coding-plan",
        accountType,
        entitled: true,
      },
    });
  }
  await checkFailure({
    range: "7d",
    preferredProviderId: BUILTIN_MODEL_PROVIDER_IDS.bigmodelTeamCodingPlan,
    accountAccess: {
      type: "zhipu-account",
      family: "bigmodel",
      planKind: "team-coding-plan",
      productId: "plan",
      organizationId: "org",
      projectId: "project",
    },
  });
});

test("用量统计保留团队拒绝原因，未知失败不误导用户检查账号", () => {
  checkUsageCredentialNotice("token expired");
  const reason = "您当前暂无有效的团队套餐授权记录，无法创建API Key";
  const unknown = "Unexpected response: bigmodel_coding_plan_api_key_required";
  for (const locale of locales) {
    const team = renderLocalized(locale, createElement(UsageStatsErrorNotice, { error: reason }));
    assert.ok(team.includes(`>${reason}<`));
    const generic = renderLocalized(
      locale,
      createElement(UsageStatsErrorNotice, { error: unknown }),
      "usage.error.stats.generic",
    );
    assert.ok(!generic.includes(unknown));
    const action = labelFor(locale, "settings.usage.checkApiKey");
    assert.ok(!team.includes(action) && !generic.includes(action));
  }
});

test("MCP 授权未完成时显示专用提示，缺分类的旧快照和列表缺行分别降级", () => {
  const server: ZCodeMcpServer = {
    id: "docs",
    name: "docs",
    config: { type: "http" },
    enabled: true,
    source: "zcodeagentmcp",
    scope: "user",
    status: "connecting",
  };
  const failed = {
    status: "failed",
    transport: "http",
    updatedAt: "2026-01-01T00:00:00Z",
    toolCount: 0,
    error:
      "MCP server docs OAuth authorization is still in progress; complete it in the browser and reconnect",
  };
  for (const [statuses, id] of [
    [
      { docs: { ...failed, failureKind: "oauth_authorization_failed" } },
      "settings.mcp.failure.oauth_authorization_failed",
    ],
    [{ docs: failed }, "settings.mcp.failure.connection_failed"],
    [{}, "settings.mcp.failure.status_unavailable"],
  ] as const) {
    const result = zcodeMcpListResultSchema.parse({ statuses });
    const [row] = mergeMcpServerStatusSnapshots([server], result.statuses);
    assert.ok(row && row.status === "error");
    for (const locale of locales) {
      const html = renderLocalized(locale, createElement(McpFailurePresentation, row), id);
      assert.ok(!html.includes(failed.error));
      const details = labelFor(locale, "settings.mcp.failure.technicalDetails");
      assert.equal(html.includes(`aria-label="${details}"`), "docs" in statuses);
    }
  }
});

test("工作流阶段卡按运行状态显示阶段名和步数", () => {
  for (const terminal of [false, true]) {
    const state = terminal ? "unfinished" : "current";
    const track = createElement(WorkflowRunPhaseTrack, {
      generatedAt: undefined,
      terminal,
      phases: [
        { name: "Review", state, rounds: terminal ? 2 : 1, nodesSettled: 3, nodesRunning: 17 },
      ],
    });
    for (const locale of locales) {
      const html = renderLocalized(
        locale,
        track,
        `chat.toolCall.workflow.getRun.phase.state.${state}`,
      );
      const steps =
        locale.messages[
          `chat.toolCall.workflow.getRun.phase.${terminal ? "unfinished" : "running"}`
        ];
      assert.ok(steps?.includes("{count}") && html.includes(steps.replace("{count}", "17")));
      assert.doesNotMatch(html, /chat\.toolCall\.workflow\./);
    }
  }
});

test("工作流子代理列表按协议状态显示双语标签，完成行显示已结算步数", () => {
  const states =
    toolCallGetWorkflowRunDisplaySchema.shape.subagents.unwrap().element.shape.state.options;
  const subagents = states.map((state, ordinal) => ({
    siteId: "review",
    ordinal,
    state,
    stepsSettled: state === "done" ? 13 : 0,
    stepsFailed: 0,
    tokens: 0,
  }));
  const roster = createElement(WorkflowRunSubagentRoster, { subagents, generatedAt: undefined });
  const labels = states.map((state) => `chat.toolCall.workflow.getRun.subagent.state.${state}`);
  for (const locale of locales) {
    const html = renderLocalized(locale, roster, ...labels);
    const steps = locale.messages["chat.toolCall.workflow.getRun.subagent.steps"];
    assert.ok(steps?.includes("{count}") && html.includes(steps.replace("{count}", "13")));
    assert.doesNotMatch(html, /chat\.toolCall\.workflow\./);
  }
});
