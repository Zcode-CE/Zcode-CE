import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import zhCN from "../src/i18n/locales/zh-CN.js";
import enUS from "../src/i18n/locales/en-US.js";
import { BOT_REPLY_GRANULARITIES } from "../src/botsUi.js";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

test("群绑定和私聊重发操作提供双语标签", () => {
  for (const key of [
    "bots.boundGroups.title",
    "bots.boundGroups.count",
    "bots.privateDelivery.retry",
  ]) {
    assert.ok(key in zhCN && key in enUS, "F8 群/话题与私聊重试的键必须在位：" + key);
  }
});

/** 取一个表达式里的字面量字符串（含三元两支）；只有它们能静态判定。 */
function literalStrings(node: ts.Expression): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isConditionalExpression(node)) {
    return [...literalStrings(node.whenTrue), ...literalStrings(node.whenFalse)];
  }
  if (ts.isParenthesizedExpression(node)) return literalStrings(node.expression);
  return [];
}

/**
 * AST 提取组件里的消息 id。
 *
 * 为什么不用正则（2026-10-29 审计 P0-2）：原实现只扫 4 个文件、正则不认三元 id，
 * 13 条群/话题与私聊重试的键因此全漏，测试一直绿而界面显示键名。
 * 这里覆盖 `id`/`messageId` 属性（含三元）与 `t()` 字面量；动态拼接仍不可静态判定。
 */
function extractMessageIds(relPath: string): string[] {
  const file = join(packageRoot, relPath);
  const source = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  function walk(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)) {
      const name =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
      if (name === "id" || name === "messageId") out.push(...literalStrings(node.initializer));
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (["t", "translate"].includes(node.expression.text) && node.arguments[0]) {
        out.push(...literalStrings(node.arguments[0]));
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(sf);
  return out;
}

test("i18n：组件引用的每一条消息键都在两份 locale 里（含动态模板族）", () => {
  // 静态键：扫 BotsDialog 主文件与 BotsDialog/ 下全部子组件（新增组件自动纳入）。
  const botDialogDir = join(packageRoot, "src/BotsDialog");
  const componentFiles = [
    "src/BotsDialog.tsx",
    ...readdirSync(botDialogDir)
      .filter((name) => name.endsWith(".tsx"))
      .map((name) => "src/BotsDialog/" + name),
  ];
  const staticIds = componentFiles.flatMap((rel) => extractMessageIds(rel));

  // 动态模板族：botsUi 的 provider 列表 × 渠道文案 / 描述 / 状态。
  const providers = ["weixin", "feishu", "lark", "telegram", "webhook"];
  const dynamicIds: string[] = [];
  for (const provider of providers) {
    dynamicIds.push(`bots.channel.${provider}`);
    dynamicIds.push(`bots.botTokenDescription.${provider}`);
    dynamicIds.push(`bots.newBot.providerDescription.${provider}`);
  }
  for (const domain of ["feishu", "lark"]) {
    dynamicIds.push(`bots.feishuRegistrationScanHint.${domain}`);
  }
  // 组件实际引用的状态族：feishu 的 pending 走 common.loading、success 走独立 toast 键，
  // 故模板族只覆盖 access_denied/expired/error；weixin 的 pending/scanned 有独立文案。
  for (const status of ["access_denied", "expired", "error"]) {
    dynamicIds.push(`bots.feishuRegistration.${status}`);
  }
  for (const status of ["pending", "scanned", "expired", "error"]) {
    dynamicIds.push(`bots.weixinRegistration.${status}`);
  }
  for (const granularity of BOT_REPLY_GRANULARITIES) {
    dynamicIds.push(granularity.labelId);
    dynamicIds.push(granularity.descriptionId);
  }

  const missing = [...new Set([...staticIds, ...dynamicIds])].filter(
    (id) => !(id in zhCN) || !(id in enUS),
  );
  assert.deepEqual(
    missing,
    [],
    "组件引用但 locale 缺失的键：" + missing.join(", ") + "（渲染会出现回退字面量）",
  );
});
