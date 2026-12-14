import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DatabaseStartupState, Locale } from "@zcode/shared";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { GlobalDatabaseStartupLoading } from "../src/root/GlobalDatabaseStartupLoading.js";

function renderFailure(
  initialLocale: Locale,
  failedPhase: DatabaseStartupState["failedPhase"],
  errorCode: DatabaseStartupState["errorCode"],
): string {
  return renderToStaticMarkup(
    createElement(ZCodeIntlProvider, {
      initialLocale,
      children: createElement(GlobalDatabaseStartupLoading, {
        state: {
          schemaVersion: 1,
          startupId: "startup",
          attemptId: "diagnostic-id",
          startedAt: 1,
          updatedAt: 2,
          sequence: 3,
          phase: "failed",
          failedPhase,
          errorCode,
          disk: [],
        },
        onRetry: assert.fail,
        onExit: assert.fail,
        onCopy: async () => assert.fail(),
      }),
    }),
  );
}

test("索引损坏明确提示备份，保留诊断和退出而非重试", () => {
  for (const locale of ["zh-CN", "en-US"] as const) {
    const html = renderFailure(locale, "preparing_host_storage", "corrupt");
    assert.match(html, /tasks-index\.sqlite/);
    assert.match(html, locale === "zh-CN" ? /备份/ : /back up/i);
    assert.match(html, locale === "zh-CN" ? /复制诊断信息/ : /Copy diagnostics/);
    assert.match(html, locale === "zh-CN" ? /退出/ : /Exit/);
    assert.doesNotMatch(html, /database-startup-retry/);
  }
});

test("任务索引版本不兼容提示保留迁移记录，不误报损坏或建议重试", () => {
  for (const locale of ["zh-CN", "en-US"] as const) {
    const html = renderFailure(locale, "preparing_host_storage", "schema_too_new");
    assert.match(html, /tasks-index\.sqlite/);
    assert.match(
      html,
      locale === "zh-CN" ? /不要删除.*迁移记录/ : /do not delete.*migration records/i,
    );
    assert.match(html, locale === "zh-CN" ? /复制诊断信息/ : /Copy diagnostics/);
    assert.doesNotMatch(html, /损坏|damaged|database-startup-retry|startup\.global\./);
    const session = renderFailure(locale, "preparing_session_storage", "schema_too_new");
    assert.match(session, locale === "zh-CN" ? /会话库/ : /session database/i);
    assert.doesNotMatch(session, /tasks-index\.sqlite|startup\.global\./);
  }
});

test("会话库和服务装配不得误报任务索引损坏", () => {
  for (const html of [
    renderFailure("zh-CN", "preparing_session_storage", "corrupt"),
    renderFailure("zh-CN", "starting_services", "corrupt"),
  ]) {
    assert.doesNotMatch(html, /tasks-index\.sqlite|startup\.global\./);
  }
});
