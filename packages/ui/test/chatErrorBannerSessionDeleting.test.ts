import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Locale } from "@zcode/shared";
import { commandAckSchema } from "@zcode/shared/zcode-protocol-v4";
import { ChatErrorBanner } from "../src/ChatErrorBanner.js";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";
import { buildSubmissionUiError, submissionCommandError } from "../src/lib/chatPrepareError.js";
import { normalizeZCodeUiError, type ZCodeUiError } from "../src/lib/zcodeUiError.js";

function renderBanner(initialLocale: Locale, error: ZCodeUiError) {
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, {
      initialLocale,
      children: createElement(ChatErrorBanner, { error }),
    }),
  );
}

function failedSubmission(reasonCode: string) {
  const ack = commandAckSchema.parse({
    commandId: "send",
    revisionAtDecision: 1,
    status: "failed",
    reasonCode,
  });
  return submissionCommandError(ack, "sendText");
}

test("提交 ACK 拒绝写入时，中英文横幅显示删除原因和恢复操作", () => {
  const error = buildSubmissionUiError(
    failedSubmission("SESSION_DELETING"),
    "Send failed",
    "current",
  );
  assert.equal(error.taskId, "current");
  assert.match(renderBanner("zh-CN", error), /引用.*已删除.*新建会话/);
  assert.match(renderBanner("en-US", error), /referenced.*deleted.*new session/);
});

test("模型预检拒绝和旧 provider 错误都提示改选模型", () => {
  for (const cause of [new Error("provider.notInRegistry"), failedSubmission("modelUnavailable")]) {
    const error = buildSubmissionUiError(cause, "Send failed", null);
    assert.match(renderBanner("en-US", error), /select another model/i);
    assert.match(renderBanner("zh-CN", error), /选择其他模型/);
  }
});

test("验证码横幅只认业务码；外层 3007 优先，其余包装码从 detail 还原", () => {
  for (const [locale, messages] of [
    ["zh-CN", zhCN],
    ["en-US", enUS],
  ] as const) {
    const expected = messages["zcode.error.providerBusiness.3007"];
    for (const cause of [
      { code: "3007", detail: "provider_code=1005" },
      { code: "PROVIDER_BUSINESS_ERROR", data: { error: { detail: "provider_code=3007" } } },
    ]) {
      const error = normalizeZCodeUiError({ ...cause, message: "provider failure" });
      assert.equal(error.code, "3007");
      assert.ok(renderBanner(locale, error).includes(expected));
    }
    for (const message of ["请完成安全验证", "security verification"]) {
      const error = normalizeZCodeUiError({ message });
      assert.ok(!renderBanner(locale, error).includes(expected));
    }
  }
});

test("提交失败不根据普通文本猜测拒绝原因，未映射的运行错误保留可读原文", () => {
  const hook = { code: "fault.runtime.hookBlocked", message: "hooks_prompt_block: <review>" };
  for (const [locale, messages] of [
    ["zh-CN", zhCN],
    ["en-US", enUS],
  ] as const) {
    const fallback = messages["chat.error.sendFailed"];
    assert.ok(fallback);
    for (const cause of [
      new Error("SESSION_DELETING"),
      failedSubmission("fault.command.executionFailed"),
    ]) {
      const html = renderBanner(locale, buildSubmissionUiError(cause, fallback, null));
      assert.ok(html.includes(`>${renderToStaticMarkup(fallback)}<`));
      assert.ok(!html.includes(`>${cause.message}<`));
    }
    const html = renderBanner(locale, hook);
    assert.ok(html.includes("hooks_prompt_block: &lt;review&gt;"));
    assert.ok(!html.includes(hook.message));
  }
});
