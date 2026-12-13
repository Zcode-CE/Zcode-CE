import { createInterface } from "node:readline";
import { getZCodeCopy, type SupportedLocale } from "@zcode/i18n";
import {
  CREDENTIAL_STORE_CHANGED_CODE,
  inspectCredentialStore,
  isCredentialStorageUnavailableError,
  recoverCredentialStore,
  resolveCredentialsFilePath,
  type CredentialInspection,
} from "@zcode/shared/credential-security";
import type { RunContext } from "@zcode/shared-types";
import type { CliEnv } from "./env.js";

export async function runCredentialsCommand(
  ctx: RunContext,
  env: CliEnv,
  locale: SupportedLocale | undefined,
): Promise<number> {
  const action = ctx.argv[1];
  if (
    ctx.argv.length !== 2 ||
    (action !== "inspect" && action !== "recover" && action !== "clear-accounts")
  ) {
    ctx.stderr.write("zcode credentials inspect|recover|clear-accounts\n");
    return 1;
  }
  const copy = getZCodeCopy(locale).cli.credentials;
  if (action !== "inspect" && !(ctx.stdin.isTTY && ctx.stderr.isTTY && ctx.stdout.isTTY)) {
    ctx.stderr.write(`${copy.terminal}\n`);
    return 1;
  }
  const options = { filePath: resolveCredentialsFilePath(env), env };
  ctx.stdout.write(`${JSON.stringify(options.filePath)}\n`);
  const describe = ({ status, entries, unreadable, accounts }: CredentialInspection) => {
    ctx.stdout.write(`${copy.status[status]}\n`);
    if (status !== "corrupt" && status !== "absent") {
      ctx.stdout.write(`${copy.counts(entries, unreadable, accounts)}\n`);
    }
  };
  try {
    if (action === "inspect") {
      describe(await inspectCredentialStore(options));
      return 0;
    }
    const result = await recoverCredentialStore(options, action, async (plan) => {
      describe(plan);
      const clear = action === "clear-accounts";
      const challenge = clear ? "CLEAR ACCOUNTS" : plan.status === "damaged" ? "RECOVER" : "RESET";
      ctx.stderr.write(`${clear ? copy.clearAccounts : copy.recover}\n${copy.prompt(challenge)}`);
      const terminal = createInterface({ input: ctx.stdin, output: ctx.stderr });
      try {
        for await (const answer of terminal) return answer === challenge;
        return false;
      } finally {
        terminal.close();
      }
    });
    ctx.stdout.write(
      `${result.backupDir ? copy.saved(JSON.stringify(result.backupDir)) : result.outcome === "cancelled" ? copy.cancelled : copy.unchanged}\n`,
    );
    return result.outcome === "cancelled" ? 1 : 0;
  } catch (error) {
    // 原生错误及 JSON 解析异常可能带有路径或凭据片段，不能原样输出。
    const changed =
      error instanceof Error && "code" in error && error.code === CREDENTIAL_STORE_CHANGED_CODE;
    ctx.stderr.write(
      `${changed ? copy.changed : isCredentialStorageUnavailableError(error) ? copy.blocked : copy.failed}\n`,
    );
    return 1;
  }
}
