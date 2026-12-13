import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  TID_LOGIN_API_KEY_SKIP_BUTTON,
  TID_LOGIN_USE_API_KEY_BUTTON,
  ZCODE_AGENT_PROVIDER,
} from "@zcode/shared";
import type { Page } from "playwright-core";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const webDist = join(repoRoot, "packages/web/dist");
const serverEntry = join(repoRoot, "packages/server/dist/entry-http.js");

export async function waitFor(
  label: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number,
) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("等待超时：" + label);
    await delay(400);
  }
}

export async function openWorkspace(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  // 非空凭据文件并不代表能恢复登录。每个新客户端都通过正式的免密钥入口进入工作台。
  await page.getByTestId(TID_LOGIN_USE_API_KEY_BUTTON).click();
  await page.getByTestId(TID_LOGIN_API_KEY_SKIP_BUTTON).click();
  await page
    .locator('[data-testid^="workspace-item-"]')
    .first()
    .waitFor({ state: "attached", timeout: 60_000 });
}

async function resolveChromiumExecutable() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(process.env.HOME ?? "", ".cache/ms-playwright"),
  ];
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    for (const entry of await readdir(root)) {
      if (!entry.startsWith("chromium-")) continue;
      const candidate = join(root, entry, "chrome-linux64/chrome");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

async function allocateFreePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  listener.close();
  await once(listener, "close");
  if (!address || typeof address === "string") throw new Error("未分配到 TCP 端口");
  return address.port;
}

// 先让真实服务端通过 server-info 完成索引迁移，再由独立连接写入任务。注册表由服务端枚举生成。
function seedTasks(configDir: string, paths: readonly string[]) {
  const db = new DatabaseSync(join(configDir, "tasks-index.sqlite"));
  try {
    const insert = db.prepare(`INSERT INTO tasks
      (workspace_key, workspace_path, task_id, title, created_at, updated_at, provider, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now();
    for (const [index, workspacePath] of paths.entries()) {
      for (let n = 0; n <= index; n++) {
        const taskId = `project-${index}-task-${n}`;
        const updatedAt = now - index * 1000 - n;
        const meta = {
          taskId,
          traceId: `trace-${taskId}`,
          title: `Task ${index}.${n}`,
          workspacePath,
          createdAt: updatedAt,
          updatedAt,
          mode: "build",
          provider: ZCODE_AGENT_PROVIDER,
        };
        insert.run(
          workspacePath,
          workspacePath,
          taskId,
          meta.title,
          updatedAt,
          updatedAt,
          meta.provider,
          JSON.stringify(meta),
        );
      }
    }
  } finally {
    db.close();
  }
}

export async function createWebFixture(t: TestContext) {
  if (!existsSync(join(webDist, "index.html")) || !existsSync(serverEntry)) {
    t.skip("缺少构建产物，请先构建 web 与 server");
    return;
  }
  const executablePath = await resolveChromiumExecutable();
  if (!executablePath) {
    t.skip("未找到 Playwright Chromium");
    return;
  }
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
  const stops: Array<() => Promise<void>> = [];
  const root = await mkdtemp(join(tmpdir(), "zcode-web-"));
  t.after(async () => {
    await browser.close();
    await Promise.all(stops.map((stop) => stop()));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspaces = Array.from({ length: 5 }, (_, i) => join(root, `project-${i}`));
  await Promise.all(workspaces.map((path) => mkdir(path)));

  async function startServer(
    paths: readonly string[],
    options: {
      restoreRecent?: boolean;
      localProvider?: boolean;
      onOutput?: (chunk: string) => void;
    } = {},
  ) {
    const home = await mkdtemp(join(root, "profile-"));
    const configDir = join(home, ".zcode", "v2");
    await mkdir(configDir, { recursive: true });
    const settingPath = join(configDir, "setting.json");
    const recentProjects = options.restoreRecent ? paths.slice(0, 1) : [];
    await writeFile(
      settingPath,
      JSON.stringify({
        locale: "zh-CN",
        providerFamilyDomain: options.localProvider ? "zai" : undefined,
        recentProjects,
        lastWorkspaceSession: recentProjects.map((workspacePath) => ({
          kind: "local",
          workspacePath,
        })),
      }),
    );
    const port = await allocateFreePort();
    const baseUrl = `http://127.0.0.1:${port}/`;
    // 「暂时跳过」只对本次挂载有效。验证自动重连需持久的个人配置，地址仅指向隔离服务的回环端口。
    if (options.localProvider) {
      const providerId = "local-test";
      const modelId = "local-model";
      const provider = {
        providerId,
        providerName: "Local",
        enabled: true,
        config: {
          group: "standard-personal",
          api: { type: "openai-chat-completions", baseUrl: `${baseUrl}v1` },
          access: { type: "api-key", apiKey: randomUUID() },
          personalModelIds: [modelId],
        },
      };
      await writeFile(
        join(configDir, "provider_config.json"),
        JSON.stringify({
          schemaVersion: 1,
          config: {
            providerConfigRules: { providerRules: [provider] },
            modelConfigRules: {
              providerModelRules: [{ providerId, modelId, config: { enabled: true } }],
              manualProviderModelRules: [],
            },
          },
        }),
        { mode: 0o600 },
      );
    }
    const token = randomUUID();
    const infoUrl = `${baseUrl}api/server-info?token=${token}`;
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      PORT: String(port),
      ZCODE_SERVER_HOST: "127.0.0.1",
      ZCODE_WEB_STATIC_ROOT: webDist,
      ZCODE_DATA_BASE_DIR: home,
      ZCODE_SERVER_AUTH_TOKEN: token,
      ZCODE_CREDENTIAL_SECRET: randomBytes(32).toString("hex"),
    };
    let child: ChildProcess | undefined;
    async function stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed;
      child = undefined;
    }
    stops.push(stop);
    async function start() {
      const server = spawn(process.execPath, [serverEntry], {
        cwd: repoRoot,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = server;
      let tail = "";
      const record = (chunk: Buffer) => {
        const text = chunk.toString();
        tail = (tail + text).slice(-2000);
        options.onOutput?.(text);
      };
      server.stdout.on("data", record);
      server.stderr.on("data", record);
      await once(server, "spawn");
      await waitFor(
        "Web 服务端就绪",
        async () => {
          if (server.exitCode !== null || server.signalCode !== null)
            throw new Error(`Web 服务端启动失败：${tail}`);
          const response = await fetch(infoUrl).catch((error: NodeJS.ErrnoException) => {
            if ((error.cause as NodeJS.ErrnoException)?.code !== "ECONNREFUSED") throw error;
            return null;
          });
          if (!response) return false;
          await response.body?.cancel();
          if (!response.ok) throw new Error(`server-info: HTTP ${response.status}`);
          return true;
        },
        120_000,
      );
    }
    await start();
    seedTasks(configDir, paths);
    return { start, stop, settingPath, infoUrl, url: `${baseUrl}?token=${token}` };
  }
  return { browser, workspaces, startServer };
}
