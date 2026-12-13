// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 拆出入站附件准备，保留 CE 路径和下载校验（Apache-2.0）。
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BotActor,
  BotConfig,
  BotInboundAttachment,
  BotInboundMessage,
  Locale,
  ZCodePromptAttachment,
} from "@zcode/shared";
import { getAppConfigDir } from "../paths.js";
import { resolveAllowedAttachmentLocalPath } from "./attachmentPathGuard.js";
import { assertAllowedAttachmentUrl, fetchBotAttachmentFromUrl } from "./attachmentUrlGuard.js";
import {
  BOT_MAX_ATTACHMENTS_PER_MESSAGE,
  BOT_MAX_ATTACHMENT_SIZE_BYTES,
} from "./botAttachmentLimits.js";
import { formatBotMessage as msg } from "./messages.js";
import type { BotProviderAdapter, BotProviderDownloadedAttachment } from "./providers/types.js";

const DOWNLOAD_TIMEOUT_MS = 30_000;

export interface PreparedBotMessageContent {
  content: string;
  zcodeAttachments: ZCodePromptAttachment[];
}

export function formatAttachmentRejectedReason(error: unknown, locale: Locale | undefined): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/exceeds 5MB/i.test(message)) return msg(locale, "attachmentTooLarge");
  // 渠道下载错误可能包含内部 HTTP 细节，只显示用户可操作的原因。
  if (
    /(?:attachment|file) download (?:failed|timed out)/i.test(message) ||
    /download .+ (?:failed: HTTP|timed out)/i.test(message)
  ) {
    return msg(locale, "attachmentDownloadUnavailable");
  }
  return message;
}

function sanitizeFilename(filename: string): string {
  const normalized = Array.from(filename.trim(), (char) =>
    char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? "_" : char,
  ).join("");
  return normalized.slice(0, 160) || "attachment";
}

function formatAttachmentSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "unknown size";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.ceil(bytes / 1024)}KB`;
  return `${bytes}B`;
}

async function cacheAttachment(
  botId: string,
  providerMessageId: string | undefined,
  { attachment, data }: BotProviderDownloadedAttachment,
): Promise<string> {
  const messageKey = providerMessageId?.trim() || `message-${Date.now()}`;
  const digest = createHash("sha256")
    .update(`${botId}:${messageKey}:${attachment.id}`)
    .digest("hex")
    .slice(0, 16);
  const directory = join(
    getAppConfigDir(),
    "bot-attachments",
    sanitizeFilename(botId),
    sanitizeFilename(messageKey),
  );
  const localPath = join(directory, `${digest}-${sanitizeFilename(attachment.filename)}`);
  await mkdir(directory, { recursive: true });
  await writeFile(localPath, data);
  return localPath;
}

async function resolveAttachmentBytes(
  provider: BotProviderAdapter | null,
  bot: BotConfig,
  actor: BotActor,
  attachment: BotInboundAttachment,
): Promise<BotProviderDownloadedAttachment | null> {
  if (attachment.dataBase64)
    return { attachment, data: Buffer.from(attachment.dataBase64, "base64") };
  if (attachment.localPath) {
    const path = await resolveAllowedAttachmentLocalPath(attachment.localPath);
    return { attachment, data: await readFile(path) };
  }
  // 入站 URL 交给任何渠道前都要预检。通用下载再按每跳 DNS 结果绑定连接地址。
  if (attachment.downloadUrl) await assertAllowedAttachmentUrl(attachment.downloadUrl);
  const downloaded = await provider?.downloadAttachment?.(bot, attachment, actor);
  if (downloaded) return downloaded;
  if (!attachment.downloadUrl) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const { bytes } = await fetchBotAttachmentFromUrl(attachment.downloadUrl, {
      signal: controller.signal,
    });
    return { attachment, data: bytes };
  } catch (error) {
    if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
      throw new Error(`download ${attachment.filename} timed out.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function encodeAttachmentData(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

export async function prepareBotMessageContent(
  bot: BotConfig,
  message: BotInboundMessage,
  locale: Locale | undefined,
  provider: BotProviderAdapter | null,
): Promise<PreparedBotMessageContent> {
  const { actor, attachments } = message;
  if (!attachments?.length) return { content: message.text.trim(), zcodeAttachments: [] };
  const isGroup = actor.chatType === "group";
  if (isGroup && attachments.length > BOT_MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(
      locale === "en-US"
        ? `Attach at most ${BOT_MAX_ATTACHMENTS_PER_MESSAGE} files per message.`
        : `每条消息最多提交 ${BOT_MAX_ATTACHMENTS_PER_MESSAGE} 个附件，请拆分后发送。`,
    );
  }
  const zcodeAttachments: ZCodePromptAttachment[] = [];
  const fileLines: string[] = [];
  const count = Math.min(attachments.length, BOT_MAX_ATTACHMENTS_PER_MESSAGE);
  for (let i = 0; i < count; i++) {
    const raw = attachments[i]!;
    const resolved = await resolveAttachmentBytes(provider, bot, actor, raw);
    if (!resolved) {
      if (isGroup) throw new Error("attachment download failed");
      fileLines.push(
        `附件：${raw.filename} (${raw.mimeType}, ${formatAttachmentSize(raw.sizeBytes)})，未能下载。`,
      );
      continue;
    }
    const { attachment, data } = resolved;
    if (data.byteLength > BOT_MAX_ATTACHMENT_SIZE_BYTES) {
      throw new Error(`${attachment.filename} exceeds 5MB.`);
    }
    const localPath = await cacheAttachment(bot.id, actor.providerMessageId, resolved);
    const { kind, filename, mimeType } = attachment;
    const media = kind === "image" || kind === "audio";
    // 群输入只走 V4 附件；私聊普通文件只需要本地路径，不必再编码整份文件。
    if (isGroup || media) {
      const dataBase64 = encodeAttachmentData(data);
      zcodeAttachments.push(
        media && !isGroup
          ? { kind, filename, mimeType, dataBase64, localPath }
          : {
              kind: media ? kind : "file",
              filename,
              mimeType,
              sizeBytes: data.byteLength,
              dataBase64,
              localPath,
            },
      );
    }
    if (isGroup) continue;
    const label = `附件：${filename} (${mimeType}, ${formatAttachmentSize(data.byteLength)})`;
    fileLines.push(
      media
        ? `${label}，已作为${kind === "image" ? "图片" : "音频"}输入提供，并保存到：${localPath}。如需读取附件，请直接使用这个本地路径，不要下载或访问临时/远程 URL。`
        : `${label}，已保存到：${localPath}`,
    );
  }
  const baseContent = message.text.trim() || msg(locale, "attachmentOnlyPrompt");
  return {
    content: fileLines.length
      ? [baseContent, ...fileLines].filter(Boolean).join("\n\n")
      : baseContent,
    zcodeAttachments,
  };
}
