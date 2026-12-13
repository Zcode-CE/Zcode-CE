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

test("会话库、服务装配和版本不兼容不得误报任务索引损坏", () => {
  for (const html of [
    renderFailure("zh-CN", "preparing_session_storage", "corrupt"),
    renderFailure("zh-CN", "starting_services", "corrupt"),
    renderFailure("zh-CN", "preparing_host_storage", "schema_too_new"),
  ]) {
    assert.doesNotMatch(html, /tasks-index\.sqlite|startup\.global\./);
  }
});
