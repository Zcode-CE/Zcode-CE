import { randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ensureWebServiceDir } from "./state.js";

/**
 * 令牌文件的所有者（契约 §2/§6）。
 *
 * 桌面通过 `ZCODE_SERVER_AUTH_TOKENS_FILE` 指向本文件，不把生成的令牌写入环境变量。
 * 若另行设置了 `ZCODE_SERVER_AUTH_TOKEN`，HTTP 入口也会接受它，文件轮换不影响该来源。
 *
 * 文件格式由 `packages/server/src/authToken.ts` 定义：每行 `<token>` 或 `<token> <标签>`，
 * `#` 开头与空行忽略。这里写的是**裸令牌一行**（标签留空：标签会进服务端日志，我们没有需要标的设备）。
 *
 * 权限 0600、目录 0700；跨重启复用。启动时确保有令牌，面板只读取，轮换由 HTTP 服务执行。
 */

export const WEB_SERVICE_TOKEN_BYTES = 32;

/** 生成令牌：32 字节 CSPRNG，base64url（无 `+/`，可直接进 URL query 与二维码）。 */
export function generateWebServiceToken(): string {
  return randomBytes(WEB_SERVICE_TOKEN_BYTES).toString("base64url");
}

export async function readWebServiceToken(path: string): Promise<string | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    // 与服务端解析口径一致：取第一条非注释非空行的第一个字段。
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const token = trimmed.split(/\s+/)[0];
      if (token) return token;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 确保令牌文件存在（不存在则生成），返回当前令牌。读不到内容时**重新生成**并覆盖。 */
export async function ensureWebServiceToken(path: string): Promise<string> {
  const existing = await readWebServiceToken(path);
  if (existing) return existing;

  await ensureWebServiceDir(dirname(path));
  const token = generateWebServiceToken();
  await writeFile(path, `${token}\n`, { mode: 0o600 });
  try {
    await chmod(path, 0o600);
  } catch {
    // Windows 语义不同；护栏是"以 0600 创建"。
  }
  return token;
}
