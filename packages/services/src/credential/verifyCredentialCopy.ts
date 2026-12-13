import { isAbsolute } from "node:path";
import { credentialRecordSchema } from "@zcode/shared";
import {
  createSystemCredentialCipher,
  credentialKeyFailureOf,
  readCredentialSource,
  readOptionalBytes,
  type CredentialKeyStore,
  type SystemCredentialCipher,
} from "@zcode/shared/credential-security";

interface CredentialCopyDependencies {
  env: Readonly<Record<string, string | undefined>>;
  sourceKeyStore: CredentialKeyStore;
  targetKeyStore: CredentialKeyStore;
}

class CredentialCopyConflict extends Error {
  readonly code = "ZCODE_CREDENTIAL_COPY_CONFLICT";

  constructor() {
    super("The destination has conflicting credentials or a different encryption key.");
  }
}

function credentialValues(original: Buffer | null): string[] {
  if (original === null) return [];
  // 常规读取会升级旧值或备份坏文件；迁移必须只读，且不能把解析失败当成空记录。
  // 保留 BOM 交由 JSON.parse 判定，与 Host 直接读取 utf8 字符串的行为一致。
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
  return Object.values(credentialRecordSchema.parse(JSON.parse(text)));
}

/** 两端停写且目标已落在最终路径后调用；仅成功返回才允许提交数据根指针。 */
export async function verifyCredentialCopy(
  sourceFile: string,
  targetFile: string,
  dependencies?: CredentialCopyDependencies,
): Promise<void> {
  try {
    if (!isAbsolute(sourceFile) || !isAbsolute(targetFile)) throw new Error("Invalid path");
    const [original, marker] = await Promise.all([
      readOptionalBytes(sourceFile),
      readCredentialSource(sourceFile),
    ]);
    if (marker.kind === "invalid") throw new Error("Invalid credential source");
    const checkTarget = async () => {
      const [copy, copiedMarker] = await Promise.all([
        readOptionalBytes(targetFile),
        readCredentialSource(targetFile),
      ]);
      if (
        copiedMarker.kind !== marker.kind ||
        (original === null ? copy !== null : copy === null || !original.equals(copy))
      ) {
        throw new CredentialCopyConflict();
      }
    };
    await checkTarget();

    const values = credentialValues(original);
    const verify = async (cipher: SystemCredentialCipher) => {
      // 最后一条凭据删除后 os 标记仍在，新根缺少对应条目会让下次登录失败。
      if (marker.kind === "os") await cipher.initialize();
      for (const value of values) await cipher.decrypt(value);
    };
    const options = { env: dependencies?.env, verifyCopy: true };
    const source = createSystemCredentialCipher({
      ...options,
      filePath: sourceFile,
      keyStore: dependencies?.sourceKeyStore,
    });
    await verify(source);
    try {
      await source.shareKeyWithCopiedCredentials(targetFile, dependencies?.targetKeyStore);
    } catch (error) {
      // 源已验证；登记阶段的密钥不符与系统库拒绝写入需要不同的处理建议。
      if (credentialKeyFailureOf(error)?.stage === "invalid") throw new CredentialCopyConflict();
      throw error;
    }
    await checkTarget();
    await verify(
      createSystemCredentialCipher({
        ...options,
        filePath: targetFile,
        keyStore: dependencies?.targetKeyStore,
      }),
    );
  } catch (error) {
    if (error instanceof CredentialCopyConflict) throw error;
    // JSON 解析错误可能含凭据片段，原生异常及 cause 也不能进入迁移日志和 RPC。
    throw Object.assign(new Error("Could not verify the copied credentials."), {
      code: "ZCODE_CREDENTIAL_COPY_FAILED",
    });
  }
}
