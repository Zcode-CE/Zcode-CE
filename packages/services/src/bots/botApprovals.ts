// Modified by ZCode: 从 zai-org/ZCode aac47556 的 botsService.ts 收口权限选择和回执（Apache-2.0）。
import type {
  BotActor,
  BotCommand,
  BotContextState,
  BotPendingPermissionOption,
} from "@zcode/shared";
import type { IZCodeTaskService } from "../session/zcodeTaskService.js";
import { findAuthorizedBot } from "./botConfigHelpers.js";
import { getBotStateKey } from "./groupSessions.js";
import type { BotsRepo } from "./repo.js";
import { getWorkspaceKey, isWorkspaceAllowed } from "./workspaceHelpers.js";

export type BotPermissionCommand = Extract<
  BotCommand,
  { type: "permission.respond" | "approve" | "deny" }
>;

type Choice = Pick<BotPendingPermissionOption, "requestId" | "optionId" | "response" | "command">;

function handled(options: BotPendingPermissionOption[] | undefined, requestId: string) {
  return options?.some((item) => item.requestId === requestId && item.handledAt !== undefined);
}

export function resolvePermissionChoice(
  options: BotPendingPermissionOption[] | undefined,
  command: BotPermissionCommand,
): Choice | "permissionExpired" | "permissionHandled" {
  if (command.type === "permission.respond") {
    const option = options?.[Number.parseInt(command.value, 10) - 1];
    if (!option) return "permissionExpired";
    return handled(options, option.requestId) ? "permissionHandled" : option;
  }
  const { requestId } = command;
  if (handled(options, requestId)) return "permissionHandled";
  if (command.type === "approve") {
    return (
      options?.find((item) => item.requestId === requestId && item.optionId === command.optionId) ??
      "permissionHandled"
    );
  }
  // 显式拒绝不依赖菜单里是否提供拒绝项。未缓存的请求也只能按原请求号拒绝，不能借此授予权限。
  const deny = options?.find((item) => item.requestId === requestId && item.command === "deny");
  return {
    requestId,
    optionId: "deny",
    command: "deny",
    response: deny?.response ?? { decision: "deny", reason: "Denied by bot command" },
  };
}

function sameTarget(expected: BotContextState, current: BotContextState) {
  if (
    current.activeTaskId !== expected.activeTaskId ||
    getWorkspaceKey(current.workspacePath, current.workspaceIdentity) !==
      getWorkspaceKey(expected.workspacePath, expected.workspaceIdentity)
  )
    return false;
  if (expected.group)
    return (
      current.group?.enabled &&
      current.group.ownerId === expected.group.ownerId &&
      current.group.authorizationId === expected.group.authorizationId
    );
  return !current.group && current.privateBindingId === expected.privateBindingId;
}

export function createBotApprovals(
  repo: BotsRepo,
  serializeStateWrite: <T>(operation: () => Promise<T>) => Promise<T>,
) {
  // 只修改写链中刚读出的权限字段；不能将等 ACK 之前的任务、问答、投递游标整份写回。
  function update(
    context: BotContextState,
    edit: (current: BotContextState) => "write" | "keep" | "stale",
    actor?: BotActor,
  ) {
    return serializeStateWrite(async () => {
      const state = await repo.readState();
      const current = state.bots[getBotStateKey(context)];
      if (!current || !sameTarget(context, current)) return false;
      if (actor) {
        const bot = findAuthorizedBot(await repo.readConfig(), actor);
        if (
          !bot ||
          bot.id !== current.botId ||
          (bot.provider === "weixin" && current.privateRecipientId !== actor.providerUserId) ||
          !isWorkspaceAllowed(
            current.workspaceId ??
              getWorkspaceKey(current.workspacePath, current.workspaceIdentity),
            bot.allowedWorkspaces,
          )
        )
          return false;
      }
      const result = edit(current);
      if (result === "write") {
        current.updatedAt = Date.now();
        await repo.writeState(state);
      }
      return result !== "stale";
    });
  }

  return {
    record(context: BotContextState, options: BotPendingPermissionOption[]) {
      return update(context, (current) => {
        if (options[0] && handled(current.pendingPermissionOptions, options[0].requestId))
          return "stale";
        current.pendingPermissionOptions = options;
        return "write";
      });
    },
    clear(context: BotContextState, requestId: string) {
      return update(context, (current) => {
        const pending = current.pendingPermissionOptions;
        if (!pending?.some((item) => item.requestId === requestId)) return "stale";
        const rest = pending.filter((item) => item.requestId !== requestId);
        current.pendingPermissionOptions = rest.length ? rest : undefined;
        return "write";
      });
    },
    async respond(
      actor: BotActor,
      context: BotContextState,
      choice: Choice,
      service: IZCodeTaskService,
    ) {
      const { requestId, optionId, response } = choice;
      const tracked = context.pendingPermissionOptions?.some(
        (item) => item.requestId === requestId,
      );
      const check = (submitted: boolean) =>
        update(
          context,
          (current) => {
            const options = current.pendingPermissionOptions;
            if (!tracked) {
              // 无缓存的显式拒绝没有可标记的选项，也不能把结果送到等待期间出现的新菜单。
              return options?.[0]?.requestId === context.pendingPermissionOptions?.[0]?.requestId
                ? "keep"
                : "stale";
            }
            if (
              !options?.some((item) => item.requestId === requestId) ||
              handled(options, requestId)
            )
              return "stale";
            if (!submitted) return "keep";
            const handledAt = Date.now();
            for (const item of options)
              if (item.requestId === requestId) item.handledAt = handledAt;
            return "write";
          },
          actor,
        );
      // 远端解析期间可能已换绑。提交与 ACK 两侧复核，绝不在写链里等待 Agent。
      if (!(await check(false))) return "permissionExpired";
      const submitted = await service.respondPermission({
        taskId: context.activeTaskId!,
        workspacePath: context.workspacePath,
        workspaceIdentity: context.workspaceIdentity,
        requestId,
        optionId,
        response,
      });
      if (!submitted) return "permissionHandled";
      if (!(await check(true))) return "permissionExpired";
      return choice.command === "deny" ? "permissionDenied" : "permissionSubmitted";
    },
  };
}
