import {
  normalizeUnknownError,
  ZCODE_AGENT_PROVIDER_NOT_READY_CODE,
  type ZCodeProvider,
  type ZCodeError,
} from "@zcode/shared";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import { normalizeZCodeUiError, type ZCodeUiError } from "@/lib/zcodeUiError.js";

export function submissionCommandError(ack: Pick<CommandAck, "reasonCode">, fallback: string) {
  return Object.assign(new Error(ack.reasonCode ?? fallback), { code: ack.reasonCode });
}

export function buildSubmissionUiError(
  error: unknown,
  fallbackMessage: string,
  taskId: string | null,
): ZCodeUiError {
  const { code, message: detail } = normalizeUnknownError(error);
  const modelUnavailable = code === "modelUnavailable" || detail.includes("provider.notInRegistry");
  return {
    code: modelUnavailable ? "ZCODE_RUNTIME_MODEL_UNAVAILABLE" : (code ?? "SEND_FAILED"),
    message: modelUnavailable ? detail : fallbackMessage,
    detail,
    ...(taskId ? { taskId } : {}),
  };
}

export const MODEL_CONFIG_MISSING_UI_ERROR_CODE = "model_config_missing";

export type ModelConfigMissingUiError = ZCodeError & {
  code: typeof MODEL_CONFIG_MISSING_UI_ERROR_CODE;
};

export function buildModelConfigMissingUiError(): ModelConfigMissingUiError {
  // provider_not_ready 是进程启动门禁的内部等待原因，直接展示会被当成
  // Agent 故障。草稿首页统一投影成已有 modelConfigMissing banner 的稳定 code。
  return {
    code: MODEL_CONFIG_MISSING_UI_ERROR_CODE,
    message: "No usable model provider is configured.",
  };
}

export function isProviderNotReadyError(error: unknown): boolean {
  return normalizeUnknownError(error).code === ZCODE_AGENT_PROVIDER_NOT_READY_CODE;
}

interface WorkspacePrepareErrorContext {
  workspacePath: string;
  provider: ZCodeProvider;
  reason:
    | "mount"
    | "retry"
    | "first-send"
    | "select-provider"
    | "reload-session"
    | "sync-model-config";
  attempt: number;
  maxAttempts: number;
  taskId?: string;
  displayMessage?: string;
}

function buildWorkspacePrepareDetail(context: WorkspacePrepareErrorContext): string {
  return (
    `workspace=${context.workspacePath} ` +
    `provider=${context.provider} ` +
    `reason=${context.reason} ` +
    `attempt=${context.attempt}/${context.maxAttempts}`
  );
}

function buildDisplayErrorInput(err: unknown, displayMessage: string | undefined): unknown {
  if (!displayMessage) {
    return err;
  }

  const displayError = new Error(displayMessage) as Error & Record<string, unknown>;
  if (err instanceof Error) {
    displayError.name = err.name;
    displayError.stack = err.stack;
  }

  if (typeof err === "object" && err !== null) {
    const errorRecord = err as Record<string, unknown>;
    for (const key of [
      "code",
      "data",
      "detail",
      "details",
      "providerCode",
      "taskId",
      "traceId",
      "attribution",
    ] as const) {
      const value = errorRecord[key];
      if (value !== undefined) {
        displayError[key] = value;
      }
    }
  }

  return displayError;
}

export function buildWorkspacePrepareUiError(
  err: unknown,
  context: WorkspacePrepareErrorContext,
): ZCodeError & { detail?: string } {
  const normalizedError = normalizeZCodeUiError(
    buildDisplayErrorInput(err, context.displayMessage),
    {
      fallbackCode: "WORKSPACE_PREPARE_FAILED",
      taskId: context.taskId,
    },
  );
  if (normalizedError.detail) {
    return normalizedError;
  }

  return {
    ...normalizedError,
    detail: buildWorkspacePrepareDetail(context),
  };
}
