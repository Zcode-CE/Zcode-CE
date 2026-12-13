import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { DEFAULT_BOT_COMMANDS } from "@zcode/shared";
import { BOTS_CONFIG_FILE } from "../src/bots/config.js";
import { createBotsService } from "../src/bots/botsService.js";
import { createWeixinBotProvider } from "../src/bots/providers/weixinProvider.js";
import { BotAttachmentUrlRejectedError } from "../src/bots/attachmentUrlGuard.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";

// 分别验证渠道下载和真实回调，避免其中一层的拒绝掩盖另一层的回归。

test("provider 层：weixin downloadAttachment 拒绝指向回环的 downloadUrl", async () => {
  const provider = createWeixinBotProvider({ loadCredential: async () => null });
  await assert.rejects(
    () =>
      provider.downloadAttachment?.(
        { id: "bot-1", provider: "weixin" } as never,
        {
          id: "a1",
          kind: "file",
          filename: "probe.bin",
          mimeType: "application/octet-stream",
          downloadUrl: "http://127.0.0.1/ssrf-probe",
          providerMetadata: { weixinAesKey: "0".repeat(16) },
        } as never,
        undefined,
      ),
    (error: unknown) => {
      assert.ok(error instanceof BotAttachmentUrlRejectedError, "必须由 SSRF 校验器拒绝");
      return true;
    },
  );
});

test("provider 层：无 downloadUrl 时返回 null（不改变交给通用路径的降级语义）", async () => {
  const provider = createWeixinBotProvider({ loadCredential: async () => null });
  const result = await provider.downloadAttachment?.(
    { id: "bot-1", provider: "weixin" } as never,
    { id: "a1", kind: "file", filename: "x.bin", mimeType: "application/octet-stream" } as never,
    undefined,
  );
  assert.equal(result, null, "缺下载信息的附件应交给后续通用路径处理，而不是抛错");
});

function weixinBot() {
  return {
    id: "bot-1",
    name: "bot-1",
    provider: "weixin",
    enabled: true,
    providerUserId: "u-1",
    allowedWorkspaces: ["*"],
    allowedCommands: { ...DEFAULT_BOT_COMMANDS },
    currentOptions: {},
    replyMode: "assistant_changes",
  };
}

test("微信回调处理附件并回复，不能向回环地址发送请求", async () => {
  const home = await mkdtemp(join(tmpdir(), "zcode-weixin-guard-"));
  setDataBaseDir(home);
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "(no url)");
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(new Uint8Array(64));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const probe = "http://127.0.0.1:" + (server.address as { port: number }).port + "/ssrf-probe";
  const originalLog = console.log;
  console.log = () => {};
  try {
    const configPath = join(getAppConfigDir(), BOTS_CONFIG_FILE);
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ version: 3, bots: [weixinBot()] }, null, 2));
    const service = createBotsService({
      credentialService: {
        load: async () => null,
        save: async () => undefined,
        delete: async () => undefined,
      },
      zcodeTaskService: { listWorkspaceRefs: async () => [] } as never,
      modelSelectionService: { getView: async () => ({}) } as never,
      settingService: {
        get: async () => ({ lastWorkspaceSession: [{ kind: "local", workspacePath: home }] }),
        update: async () => undefined,
        ensureDefaultProject: async () => ({ path: home, created: false }),
      } as never,
      runStartupBackgroundTasks: false,
    });
    try {
      // 首条消息只激活微信。两次都应走到发送回复，不能因回调提前返回而误判为安全。
      for (const message of [
        { text: "激活" },
        {
          text: "请查看这份附件",
          attachments: [
            {
              kind: "file",
              id: "a1",
              filename: "probe.bin",
              downloadUrl: probe,
              providerMetadata: { weixinAesKey: "0".repeat(16) },
            },
          ],
        },
      ]) {
        await assert.rejects(
          service.handleProviderCallbackResponse("weixin", {
            botId: "bot-1",
            msgs: [{ from_user_id: "u-1", ...message }],
          }),
          /Weixin iLink bot token is missing/,
          message.text,
        );
      }
    } finally {
      // 同步关闭只发起回收，读状态时的延迟写入可能与删除临时目录竞争。
      await service.disposeAllAndWait();
    }
  } finally {
    console.log = originalLog;
    await server[Symbol.asyncDispose]();
    setDataBaseDir(null);
    await rm(home, { recursive: true, force: true });
  }
  assert.deepEqual(hits, [], "不应向本机发送附件请求");
});
