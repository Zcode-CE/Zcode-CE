import { isUtf8 } from "node:buffer";
import { lstat, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWritePrivateTextFile, withFileLock } from "../node/privateFilePersistence.js";
import { isCredentialDecryptError } from "../oauth.js";
import type { SystemCredentialCipherOptions } from "./contract.js";
import {
  createCredentialStorageUnavailableError,
  createCredentialStoreChangedError,
  credentialKeyFailureOf,
} from "./credentialFailure.js";
import {
  CREDENTIAL_SOURCE_FILE,
  ENV_CIPHERTEXT_PREFIX,
  OS_CIPHERTEXT_PREFIX,
  OS_SOURCE_MARKER,
  SYSTEM_PREFIX,
  credentialKeyLockPath,
  credentialSourcePath,
  isKnownCredentialCiphertext,
  readCredentialSource,
  readOptionalBytes,
  removeOsSourceMarkerLocked,
  writeCredentialRecordLocked,
} from "./credentialFileState.js";
import {
  advanceCredentialGeneration,
  captureCredentialGeneration,
  credentialGenerationPath,
} from "./credentialGeneration.js";
import { createSystemCredentialCipher } from "./systemCredentialCipher.js";

type Options = Pick<SystemCredentialCipherOptions, "filePath" | "env" | "keyStore">;
type Action = "recover" | "clear-accounts";

export interface CredentialInspection {
  readonly status: "absent" | "healthy" | "corrupt" | "damaged" | "missing-key";
  readonly entries: number;
  readonly unreadable: number;
  readonly accounts: number;
}

interface RecoveryResult {
  outcome: "unchanged" | "cancelled" | "recovered";
  backupDir?: string;
}

function parseContainer(raw: Buffer): Record<string, unknown> | null {
  if (!isUtf8(raw)) return null;
  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// identity 坏掉后不能再从它拼接 API key。只在独立确认的整组清理中识别已知的物理键。
function isConnection(key: string): boolean {
  return (
    /^account-provider:.+:(?:identity|auth-source)$/.test(key) ||
    key.startsWith("project-key-location:v1:") ||
    /^account-provider:(?:coding-plan|start-plan|team):.+:account:[^:]+:api-key$/.test(key)
  );
}

async function requireRegularFile(path: string): Promise<void> {
  try {
    if (!(await lstat(path)).isFile()) throw createCredentialStorageUnavailableError("file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function planRecovery(options: Options, action: Action) {
  const { filePath } = options;
  await Promise.all(
    [filePath, credentialSourcePath(filePath), credentialGenerationPath(filePath)].map(
      requireRegularFile,
    ),
  );
  const generation = await captureCredentialGeneration(filePath);
  const source = await readCredentialSource(filePath);
  if (source.kind === "invalid") throw createCredentialStorageUnavailableError("source");
  const pinned = source.kind === "os";
  const raw = await readOptionalBytes(filePath);
  const record = raw === null ? {} : parseContainer(raw);
  const cipher = createSystemCredentialCipher({
    ...options,
    allowKeyCreation: false,
    verifyCopy: true,
  });
  const retained: Record<string, string> = Object.create(null);
  const entries = Object.entries(record ?? {});
  let missing = false;
  let unreadable = 0;
  let accounts = 0;
  // 即使上次中断发生在容器替换与解除标记之间，也必须能再次确认处理空库的失钥标记。
  if (pinned) {
    try {
      await cipher.initialize();
    } catch (error) {
      if (credentialKeyFailureOf(error)?.stage !== "missing") throw error;
      missing = true;
    }
  }
  for (const [key, value] of entries) {
    const account = isConnection(key);
    if (account) accounts++;
    if (typeof value !== "string") {
      if (action === "clear-accounts") throw createCredentialStorageUnavailableError("file");
      unreadable++;
      continue;
    }
    if (
      (value.startsWith("enc:") && !isKnownCredentialCiphertext(value)) ||
      (value.startsWith(SYSTEM_PREFIX) &&
        !value.startsWith(OS_CIPHERTEXT_PREFIX) &&
        !value.startsWith(ENV_CIPHERTEXT_PREFIX))
    ) {
      throw createCredentialStorageUnavailableError("source");
    }
    let bad = false;
    try {
      await cipher.decrypt(value);
    } catch (error) {
      if (credentialKeyFailureOf(error)?.stage === "missing") missing = true;
      else if (!isCredentialDecryptError(error)) throw error;
      bad = true;
      unreadable++;
    }
    if (!(action === "recover" ? bad : account)) retained[key] = value;
  }
  const status = !record
    ? "corrupt"
    : missing
      ? "missing-key"
      : raw === null
        ? "absent"
        : unreadable
          ? "damaged"
          : "healthy";
  const summary: CredentialInspection = { status, entries: entries.length, accounts, unreadable };
  const unpin = pinned && missing;
  if (action === "clear-accounts" && (!record || missing))
    throw createCredentialStorageUnavailableError("file");
  return { summary, retained, raw, pinned, unpin, generation };
}

export async function inspectCredentialStore(options: Options): Promise<CredentialInspection> {
  return (await planRecovery(options, "recover")).summary;
}

async function backupFile(path: string, data: Buffer): Promise<void> {
  await writeFile(path, data, { mode: 0o600, flag: "wx", flush: true });
  if (!data.equals(await readFile(path))) throw createCredentialStorageUnavailableError("file");
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** 终端确认在锁外；不能拿调用方提交的键列表或上一次检查结果直接覆盖凭据。 */
export async function recoverCredentialStore(
  options: Options,
  action: Action,
  confirm: (plan: CredentialInspection) => Promise<boolean>,
): Promise<RecoveryResult> {
  const before = await planRecovery(options, action);
  const { status, accounts } = before.summary;
  if (action === "clear-accounts" ? !accounts : status === "healthy" || status === "absent") {
    return { outcome: "unchanged" };
  }
  if (!(await confirm({ ...before.summary }))) return { outcome: "cancelled" };
  const { filePath } = options;
  return withFileLock(filePath, () =>
    withFileLock(credentialKeyLockPath(filePath), async () => {
      const current = await planRecovery(options, action);
      if (!isDeepStrictEqual(before, current)) throw createCredentialStoreChangedError();
      const backupDir = await mkdtemp(`${filePath}.recovery-`);
      if (current.raw !== null) await backupFile(join(backupDir, "credentials.json"), current.raw);
      if (current.pinned)
        await backupFile(join(backupDir, CREDENTIAL_SOURCE_FILE), Buffer.from(OS_SOURCE_MARKER));
      await syncDirectory(backupDir);
      await syncDirectory(dirname(filePath));
      const expectedGeneration = await advanceCredentialGeneration(filePath);
      // 仅删除，保留值已逐字节复核，不引入新密文。先提交容器再解除绑定，反过来会让旧密文失去来源。
      if (current.raw !== null) {
        await writeCredentialRecordLocked(filePath, current.retained, {
          previous: current.retained,
          expectedGeneration,
          write: (record) =>
            atomicWritePrivateTextFile(filePath, `${JSON.stringify(record, null, 2)}\n`),
        });
      }
      if (current.unpin) await removeOsSourceMarkerLocked(filePath);
      return { outcome: "recovered", backupDir };
    }),
  );
}
