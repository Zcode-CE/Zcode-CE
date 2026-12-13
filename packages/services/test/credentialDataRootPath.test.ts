import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  resolveCredentialsFilePath,
  resolveCredentialsFilePathIn,
} from "@zcode/shared/credential-paths";
import {
  createLegacyCredentialCipher,
  createSystemCredentialCipher,
  credentialSourcePath,
  privateSecretPath,
  readOptionalBytes,
  type CredentialKeyStore,
} from "@zcode/shared/credential-security";
import { createCredentialService } from "../src/credential/credentialService.js";
import { verifyCredentialCopy } from "../src/credential/verifyCredentialCopy.js";
import { getCredentialsFilePath, setDataBaseDir } from "../src/paths.js";

/**
 * T13：凭据文件路径必须「跟随数据根」且与 CLI 逐字节相等。
 *
 * 为什么必须钉住：系统凭据库条目名 = sha256(凭据文件绝对路径)。Host 与 CLI 若解析出不同路径，
 * 就会给同一个文件造两把密钥 —— 一半密文永久解不开，用户表现为「时不时掉登录」。
 * 桌面切数据根时只有 Host 知道新根（setDataBaseDir），所以 Host 侧必须真的跟着新根走；
 * CLI 侧用同一个解析器（`resolveCredentialsFilePath(env)`），两者只差 baseDir 的来源。
 *
 * 运行：cd packages/services && node --import tsx --test test/credentialDataRootPath.test.ts
 */

const temporaryDirs: string[] = [];

after(async () => {
  setDataBaseDir(null);
  await Promise.all(temporaryDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-cred-root-"));
  temporaryDirs.push(dir);
  return dir;
}

const CREDENTIAL_KEY = "oauth:zai:access_token";
const CREDENTIAL_SECRET_FILE_NAME = "credential-secret";

/**
 * 在每个数据根预置私有主密钥，把密钥来源钉在「同目录 credential-secret」上。
 *
 * 为什么必须钉：装了原生 @napi-rs/keyring 且本机系统凭据库可用时，密钥来源会变成 `os`，
 * 目录里不会发布 credential-secret（密钥来源优先级见 CONTRACT.md）。不钉的话同一份测试在
 * 「有 keyring 的机器」与「CI 上没有 keyring 的机器」会走两条不同路径：本机读不到这个文件，
 * CI 又能读到，两边断言的含义并不相同。
 *
 * 预置文件命中优先级 3，因此本机与 CI 走同一条路径；CLI 侧 cipher 用 `env: {}` 创建也能
 * 读到同一把密钥，路径契约与密钥契约可以一起覆盖。
 */
async function publishCredentialSecret(root: string): Promise<string> {
  const secret = randomBytes(32).toString("base64url");
  const secretDir = join(root, ".zcode", "v2");
  const secretPath = join(secretDir, CREDENTIAL_SECRET_FILE_NAME);
  await mkdir(secretDir, { recursive: true });
  // 私有密钥要求 0600：权限放宽会被判 stage=managed 并拒绝使用。
  await writeFile(secretPath, secret, { mode: 0o600 });
  await chmod(secretPath, 0o600);
  return secret;
}

test("T13：同一 env + 同一数据根下，Host 与 CLI 的凭据路径逐字节相等", () => {
  const root = "/tmp/zcode-cred-path-contract";
  const env = { ZCODE_DATA_BASE_DIR: root, HOME: "/tmp/zcode-cred-path-home" };

  // CLI 侧（adapters 的 resolveSharedZCodeCredentialsPath 无 baseDir/filePath 时就是这一支）。
  const cliPath = resolveCredentialsFilePath(env);
  setDataBaseDir(root);
  assert.equal(getCredentialsFilePath(), cliPath, "两侧必须解析出同一个文件");

  // 归一化差异（相对段、尾斜杠）也不能让两侧分叉：解析器用 resolve() 折叠。
  setDataBaseDir(`${root}/nested/..`);
  assert.equal(getCredentialsFilePath(), cliPath);
  assert.equal(
    resolveCredentialsFilePath({ ...env, ZCODE_DATA_BASE_DIR: `${root}/nested/..` }),
    cliPath,
    "带 .. 的数据根必须归一到同一路径",
  );
  assert.equal(resolveCredentialsFilePathIn(root), cliPath);

  // 反向：不同数据根必须得到不同路径（否则切根会读写同一个文件）。
  setDataBaseDir("/tmp/zcode-cred-path-other");
  assert.notEqual(getCredentialsFilePath(), cliPath);
  setDataBaseDir(null);
});

test("数据根切换：根 A 写入 → 切到根 B → Host/CLI 都读 B，A 的密文不被误读", async () => {
  const rootA = await createRoot();
  const rootB = await createRoot();
  const secretA = await publishCredentialSecret(rootA);
  const secretB = await publishCredentialSecret(rootB);
  assert.notEqual(secretA, secretB, "不同数据根必须各自持有密钥");
  const service = createCredentialService();

  setDataBaseDir(rootA);
  const fileA = getCredentialsFilePath();
  assert.equal(fileA, resolveCredentialsFilePathIn(rootA));
  await service.save(CREDENTIAL_KEY, "token-A");
  assert.equal(await service.load(CREDENTIAL_KEY), "token-A");
  const recordA = JSON.parse(await readFile(fileA, "utf8")) as Record<string, string>;
  assert.ok(recordA[CREDENTIAL_KEY]?.startsWith("enc:v2:"), "根 A 必须是 v2 密文");
  assert.ok(
    recordA[CREDENTIAL_KEY]?.startsWith("enc:v2:env:"),
    "预置 credential-secret ⇒ 必须走文件源，本机有无系统凭据库都一致",
  );

  // 切到根 B：路径跟随新根，且读不到 A 的值（不是「回落到旧根」）。
  setDataBaseDir(rootB);
  const fileB = getCredentialsFilePath();
  assert.equal(fileB, resolveCredentialsFilePathIn(rootB), "凭据路径必须跟随数据根");
  assert.notEqual(fileB, fileA);
  assert.equal(await service.load(CREDENTIAL_KEY), null, "切根后不得读到旧根的值");
  await service.save(CREDENTIAL_KEY, "token-B");
  assert.equal(await service.load(CREDENTIAL_KEY), "token-B");

  // CLI 视角：同一 env/dataRoot ⇒ 同一路径 ⇒ 同一把密钥 ⇒ 能解 Host 在 B 写的值。
  const cliPath = resolveCredentialsFilePath({ ZCODE_DATA_BASE_DIR: rootB });
  assert.equal(cliPath, fileB);
  const recordB = JSON.parse(await readFile(cliPath, "utf8")) as Record<string, string>;
  const cliCipher = createSystemCredentialCipher({ filePath: cliPath, env: {} });
  assert.equal(await cliCipher.decrypt(recordB[CREDENTIAL_KEY]!), "token-B");

  // 两个数据根各有自己的密钥（预置的私有文件被原样使用，没有被改写或替换成系统库条目），
  // 因此 A 的密文在 B 的密钥下必须明确失败，而不是被当成可解析内容返回。
  assert.equal(
    await readFile(join(rootA, ".zcode", "v2", CREDENTIAL_SECRET_FILE_NAME), "utf8"),
    secretA,
  );
  assert.equal(
    await readFile(join(rootB, ".zcode", "v2", CREDENTIAL_SECRET_FILE_NAME), "utf8"),
    secretB,
  );
  await assert.rejects(
    () => cliCipher.decrypt(recordA[CREDENTIAL_KEY]!),
    (error: { code?: string }) => error.code === "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
    "用 B 的密钥解 A 的密文必须报告存储/密钥错误，不得静默返回内容",
  );

  // 切回根 A：A 的文件与密钥都完好，值仍可解（切换不是破坏性操作）。
  setDataBaseDir(rootA);
  assert.equal(getCredentialsFilePath(), fileA);
  assert.equal(await service.load(CREDENTIAL_KEY), "token-A");
  setDataBaseDir(null);
});

class MemoryKeyStore implements CredentialKeyStore {
  value: string | null = null;
  reads = 0;
  writes = 0;

  async get() {
    this.reads++;
    return this.value;
  }

  async set(value: string) {
    this.writes++;
    this.value = value;
  }
}

const conflict = { code: "ZCODE_CREDENTIAL_COPY_CONFLICT" };
const failed = { code: "ZCODE_CREDENTIAL_COPY_FAILED" };

async function createCopy(env: Readonly<Record<string, string | undefined>> = {}) {
  const source = join(await createRoot(), "credentials.json");
  const target = join(await createRoot(), "credentials.json");
  const sourceKeyStore = new MemoryKeyStore();
  const targetKeyStore = new MemoryKeyStore();
  const writer = createSystemCredentialCipher({ filePath: source, env, keyStore: sourceKeyStore });
  const verify = () =>
    verifyCredentialCopy(source, target, { env, sourceKeyStore, targetKeyStore });
  const copy = async (raw: string) => {
    await writeFile(source, raw, { mode: 0o600 });
    await copyFile(source, target);
  };
  return { source, target, sourceKeyStore, targetKeyStore, writer, verify, copy };
}

async function createOsCopy() {
  const fixture = await createCopy();
  const { source, target, sourceKeyStore, writer, copy } = fixture;
  sourceKeyStore.value = randomBytes(32).toString("base64url");
  const encrypted = await writer.encrypt("copied-token");
  await copyFile(credentialSourcePath(source), credentialSourcePath(target));
  await copy(JSON.stringify({ [CREDENTIAL_KEY]: encrypted, old: "legacy" }));
  return { ...fixture, encrypted };
}

test("T14：最终路径独立解密，重试不重复登记，不升级源或目标的旧值", async () => {
  const { source, target, sourceKeyStore, targetKeyStore, verify } = await createOsCopy();
  const original = await readFile(source);
  await verify();
  await verify();
  assert.equal(sourceKeyStore.writes, 0);
  assert.equal(targetKeyStore.writes, 1);
  assert.ok(targetKeyStore.value === sourceKeyStore.value);
  const reader = createSystemCredentialCipher({
    filePath: target,
    env: {},
    keyStore: targetKeyStore,
  });
  const raw = await readFile(target);
  assert.deepEqual(raw, original);
  assert.deepEqual(await readFile(source), original);
  assert.equal(await reader.decrypt(JSON.parse(raw.toString())[CREDENTIAL_KEY]), "copied-token");
});

test("仅剩 os 标记仍须绑定原密钥，目标异钥不覆盖", async () => {
  const { source, target, sourceKeyStore, targetKeyStore, verify } = await createOsCopy();
  await Promise.all([rm(source), rm(target)]);
  const other = randomBytes(32).toString("base64url");
  targetKeyStore.value = other;
  await assert.rejects(verify, conflict);
  assert.ok(targetKeyStore.value === other);
  assert.equal(targetKeyStore.writes, 0);
  targetKeyStore.value = null;
  await verify();
  assert.ok(targetKeyStore.value === sourceKeyStore.value);
  assert.equal(await readOptionalBytes(target), null);
});

test("源已失钥不能复用写入缓存或借用目标密钥；目标异钥拒绝覆盖", async () => {
  const { source, target, sourceKeyStore, targetKeyStore, verify } = await createOsCopy();
  targetKeyStore.value = randomBytes(32).toString("base64url");
  await assert.rejects(verify, conflict);
  targetKeyStore.value = sourceKeyStore.value;
  sourceKeyStore.value = null;
  await assert.rejects(verify, failed);
  assert.equal(sourceKeyStore.writes + targetKeyStore.writes, 0);
  assert.equal(await readOptionalBytes(privateSecretPath(source)), null);
  assert.equal(await readOptionalBytes(privateSecretPath(target)), null);
  sourceKeyStore.value = targetKeyStore.value;
  await verify();
});

test("系统库暂时不可用不补写文件，不生成替代密钥", async () => {
  const { source, target, sourceKeyStore, targetKeyStore, verify } = await createOsCopy();
  sourceKeyStore.get = async () => {
    throw new Error("locked");
  };
  await assert.rejects(verify, failed);
  assert.equal(sourceKeyStore.writes + targetKeyStore.writes, 0);
  assert.equal(await readOptionalBytes(privateSecretPath(source)), null);
  assert.equal(await readOptionalBytes(privateSecretPath(target)), null);
});

test("登记读回不一致或之后换钥都不能提交，恢复后可按原路径重试", async () => {
  const { targetKeyStore, verify } = await createOsCopy();
  const set = targetKeyStore.set.bind(targetKeyStore);
  targetKeyStore.set = async () => {
    targetKeyStore.value = randomBytes(32).toString("base64url");
  };
  await assert.rejects(verify, failed);
  targetKeyStore.value = null;
  targetKeyStore.set = set;
  const get = targetKeyStore.get.bind(targetKeyStore);
  targetKeyStore.get = async () => {
    const value = await get();
    if (value) targetKeyStore.value = randomBytes(32).toString("base64url");
    return value;
  };
  await assert.rejects(verify, failed);
  assert.equal(targetKeyStore.writes, 1);
  targetKeyStore.get = get;
  targetKeyStore.value = null;
  await verify();
  assert.ok(targetKeyStore.value);
});

test("系统库写入失败不暴露原生异常、密钥或路径，登记期间副本变化也要拒绝", async () => {
  const { target, targetKeyStore, verify } = await createOsCopy();
  targetKeyStore.set = async (value) => {
    throw new Error(`${target}:${value}`);
  };
  await assert.rejects(verify, (error: Error & { code?: string }) => {
    assert.equal(error.code, failed.code);
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(target));
    return true;
  });
  targetKeyStore.set = async (value) => {
    targetKeyStore.value = value;
    await writeFile(target, "{}");
  };
  await assert.rejects(verify, conflict);
});

test("副本缺失、目标多出数据或来源标记不符时不登记系统密钥", async () => {
  const { source, target, targetKeyStore, verify } = await createOsCopy();
  await rm(target);
  await assert.rejects(verify, conflict);
  await writeFile(target, "{}");
  await assert.rejects(verify, conflict);
  await copyFile(source, target);
  await rm(credentialSourcePath(target));
  await assert.rejects(verify, conflict);
  assert.equal(targetKeyStore.writes, 0);
  await rm(credentialSourcePath(source));
  await verify();
  assert.equal(await readOptionalBytes(credentialSourcePath(source)), null);
  assert.equal(await readOptionalBytes(credentialSourcePath(target)), null);
});

test("原样复制的损坏记录也必须失败，不能跳过坏值或注册密钥", async () => {
  const { source, target, encrypted, copy, targetKeyStore, verify } = await createOsCopy();
  for (const raw of [
    '{"private-token":',
    "\uFEFF{}",
    "[]",
    '{"bad":42}',
    JSON.stringify({ ok: encrypted, bad: "enc:v9:unknown" }),
    JSON.stringify({ ok: encrypted, bad: `${encrypted}!` }),
  ]) {
    await copy(raw);
    await assert.rejects(verify, failed);
    assert.equal(await readFile(source, "utf8"), raw);
  }
  await writeFile(credentialSourcePath(source), "unknown");
  await copyFile(credentialSourcePath(source), credentialSourcePath(target));
  await copy("{}");
  await assert.rejects(verify, failed);
  assert.equal(targetKeyStore.writes, 0);
});

test("空目录、空记录、明文和 v1 只读兼容，不探测系统库或创建私有密钥", async () => {
  const { source, target, copy, sourceKeyStore, targetKeyStore, verify } = await createCopy();
  await verify();
  await copy("{}");
  await verify();
  const raw = JSON.stringify({ plain: "", old: createLegacyCredentialCipher({}).encrypt("old") });
  await copy(raw);
  await verify();
  for (const path of [source, target]) {
    assert.equal(await readFile(path, "utf8"), raw);
    assert.equal(await readOptionalBytes(privateSecretPath(path)), null);
  }
  assert.equal(sourceKeyStore.reads + targetKeyStore.reads, 0);
});

test("显式密钥、显式文件及私有文件不访问系统库，私有文件被替换后不能复用缓存", async () => {
  const secret = randomBytes(32).toString("base64url");
  const secretFile = join(await createRoot(), "managed");
  await writeFile(secretFile, secret, { mode: 0o600 });
  for (const env of [
    { ZCODE_CREDENTIAL_SECRET: secret },
    { ZCODE_CREDENTIAL_SECRET_FILE: secretFile },
    {},
  ]) {
    const { source, target, writer, copy, sourceKeyStore, targetKeyStore, verify } =
      await createCopy(env);
    if (!Object.keys(env).length) {
      await copyFile(secretFile, privateSecretPath(source));
      await copyFile(secretFile, privateSecretPath(target));
    }
    await copy(JSON.stringify({ key: await writer.encrypt("managed-token") }));
    await verify();
    if (!Object.keys(env).length) {
      const replacement = randomBytes(32).toString("base64url");
      await writeFile(privateSecretPath(target), replacement);
      await assert.rejects(verify, conflict);
      assert.ok((await readFile(privateSecretPath(target), "utf8")) === replacement);
      await writeFile(privateSecretPath(source), replacement);
      await assert.rejects(verify, failed);
    }
    assert.equal(sourceKeyStore.reads + targetKeyStore.reads, 0);
  }
});
