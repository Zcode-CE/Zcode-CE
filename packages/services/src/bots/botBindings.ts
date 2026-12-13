// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 拆出绑定码和授权校验（Apache-2.0）。
import { randomBytes } from "node:crypto";
import {
  isFeishuBotProvider,
  type BotActor,
  type BotConfig,
  type BotsConfigFile,
} from "@zcode/shared";
import type { BotBindCodeResult, BotCreateBindCodeParams } from "./bots.js";
import { findBot, normalizeBotConfig } from "./botConfigHelpers.js";
import { BOT_BIND_CODE_TTL_MS } from "./config.js";
import { isWorkspaceAllowed, normalizeAllowedWorkspaces } from "./workspaceHelpers.js";

export function validateBotConfig(config: BotsConfigFile, candidate: BotConfig): void {
  if (!candidate.id.trim()) throw new Error("Bot id is required.");
  if (!candidate.enabled) return;
  for (const other of config.bots) {
    if (!other.enabled || other.id === candidate.id || other.provider !== candidate.provider)
      continue;
    if (candidate.providerUserId?.trim() && other.providerUserId === candidate.providerUserId) {
      throw new Error("An enabled bot with this provider user already exists.");
    }
    if (
      candidate.credentialRef?.trim() &&
      other.credentialRef === candidate.credentialRef &&
      (candidate.provider === "telegram" || isFeishuBotProvider(candidate.provider))
    ) {
      throw new Error("Enabled polling bots cannot share the same credential.");
    }
  }
}

export type BotBindResult = BotConfig | "bindCodeInvalid" | "bindBotMissing" | "botDisabled";

interface BindCode {
  botId: string;
  provider: BotConfig["provider"];
  allowedWorkspaces: string[];
  expiresAt: number;
}

function withinScope(requested: string[], bot: BotConfig) {
  // 空集合按历史约定表示全部工作区；不能用取交集再归一化的方式裁剪授权。
  const allowed = normalizeAllowedWorkspaces(bot.allowedWorkspaces);
  return requested.every((id) => isWorkspaceAllowed(id, allowed));
}

export function createBotBindCodes() {
  const codes = new Map<string, BindCode>();
  return {
    issue(config: BotsConfigFile, params: BotCreateBindCodeParams): BotBindCodeResult {
      const botId = params.botId?.trim();
      if (!botId) throw new Error("Bot id is required.");
      const bot = findBot(config, botId);
      if (!bot) throw new Error(`Bot not found: ${botId}`);
      const allowedWorkspaces = normalizeAllowedWorkspaces(
        params.allowedWorkspaces ?? bot.allowedWorkspaces,
      );
      if (!withinScope(allowedWorkspaces, bot))
        throw new Error("Workspace access is out of scope.");
      const now = Date.now();
      for (const [key, record] of codes) if (record.expiresAt <= now) codes.delete(key);
      const expiresAt = now + (params.ttlMs ?? BOT_BIND_CODE_TTL_MS);
      if (!Number.isFinite(expiresAt)) throw new Error("Invalid bind code expiration.");
      let code: string;
      do {
        code = randomBytes(3).toString("hex").toUpperCase();
      } while (codes.has(code));
      codes.set(code, { botId, provider: bot.provider, allowedWorkspaces, expiresAt });
      return { code, expiresAt };
    },
    // 校验和核销都在 Host 原有写链里完成。配置保存失败时不消耗有效码。
    resolve(config: BotsConfigFile, actor: BotActor, code: string): BotBindResult {
      const record = codes.get(code);
      if (
        !record ||
        record.expiresAt <= Date.now() ||
        record.botId !== actor.botId ||
        record.provider !== actor.provider ||
        !actor.providerUserId.trim()
      )
        return "bindCodeInvalid";
      const bot = findBot(config, actor.botId);
      if (!bot) return "bindBotMissing";
      if (!bot.enabled) return "botDisabled";
      if (bot.provider !== record.provider || !withinScope(record.allowedWorkspaces, bot))
        return "bindCodeInvalid";
      const next = normalizeBotConfig({
        ...bot,
        providerUserId: actor.providerUserId,
        displayName: actor.displayName,
        allowedWorkspaces: record.allowedWorkspaces,
      });
      validateBotConfig(config, next);
      return next;
    },
    committed(changedBindings: Set<string>, code?: string) {
      if (code) codes.delete(code);
      if (!changedBindings.size) return;
      for (const [key, record] of codes) if (changedBindings.has(record.botId)) codes.delete(key);
    },
  };
}
