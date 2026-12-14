import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { OAUTH_SESSION_REVISION_KEY } from "../src/credential/credential.js";
import { createCredentialService } from "../src/credential/credentialService.js";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { createProviderProvisioningSource } from "../src/model-provider/providerProvisioningSource.js";
import {
  createProviderProvisioningTarget,
  type ProviderProvisioningTargetOptions,
} from "../src/model-provider/providerProvisioningTarget.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";
import { setDataBaseDir } from "../src/paths.js";

const legacyKey = "account-provider:coding-plan:bigmodel:account:old:api-key";
const access = "oauth:bigmodel:access_token";
const profile = "oauth:bigmodel:user_info";
const cipher = {
  encrypt: (value: string) => `sealed:${value}`,
  decrypt(value: string) {
    assert.ok(value.startsWith("sealed:"), "不应解析非白名单内的旧密钥");
    return value.slice(7);
  },
};

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-provision-"));
  setDataBaseDir(dir);
  const personalConfigFilePath = join(dir, "personal.json");
  const stateFilePath = join(dir, "state.json");
  const credentialFilePath = join(dir, "source.json");
  const configRuntime = createProviderConfigRuntime({
    zcodeBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/zcode-builtin.json", import.meta.url),
    ),
    personalFilePath: personalConfigFilePath,
    personalPollingIntervalMs: false,
    watch: false,
  });
  const providerRuntime = new ProviderRuntime({ configRuntime });
  t.after(async () => {
    providerRuntime.dispose();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  });
  await providerRuntime.start();
  const writes: string[][] = [];
  const credentials = createCredentialService({
    cipher,
    onDidMutate: ({ keys }) => writes.push([...keys]),
  });
  await credentials.updateMany({
    [legacyKey]: "local-manual",
    [access]: "old-access",
    [profile]: "old-profile",
    [OAUTH_SESSION_REVISION_KEY]: "revision-a",
  });
  writes.length = 0;
  const common = {
    personalRepository: configRuntime.personalRepository,
    personalConfigFilePath,
    settingService: {
      get: async () => ({
        providerFamilyDomain: "bigmodel",
        providerFamilyConnectionSelections: {},
      }),
      update: async () => {},
    } as ProviderProvisioningTargetOptions["settingService"],
  };
  const source = createProviderProvisioningSource({ ...common, credentialFilePath, cipher });
  await writeFile(
    credentialFilePath,
    JSON.stringify({
      [access]: cipher.encrypt("new-access"),
      [legacyKey]: "unreadable",
      "project-key-location:v1:cached": "unreadable",
      [OAUTH_SESSION_REVISION_KEY]: "source-revision",
    }),
  );
  const target = (refresh: () => Promise<void>) =>
    createProviderProvisioningTarget({
      ...common,
      stateFilePath,
      providerRuntime,
      credentialService: credentials,
      accountProviderSource: {
        refresh,
      } as unknown as ProviderProvisioningTargetOptions["accountProviderSource"],
    });
  return { credentials, target, envelope: await source.read("sync"), writes, stateFilePath };
}

test("同步仅分发业务登录材料，应用和重放都不覆盖本机手工 Key", async (t) => {
  const { envelope, target, credentials, writes, stateFilePath } = await setup(t);
  assert.equal(envelope.schemaVersion, 2);
  assert.deepEqual(envelope.credentials, [
    { key: access, scope: "oauth-session", value: "new-access" },
  ]);
  const recipient = target(async () => {
    const group = await credentials.loadMany([access, profile, OAUTH_SESSION_REVISION_KEY]);
    assert.equal(group[access], "new-access");
    assert.equal(group[profile], null);
    assert.ok(group[OAUTH_SESSION_REVISION_KEY]);
    assert.notEqual(group[OAUTH_SESSION_REVISION_KEY], "revision-a");
  });
  assert.equal((await recipient.apply(envelope)).status, "applied");
  assert.equal((await recipient.apply(envelope)).status, "already-applied");
  assert.equal(writes.length, 1);
  assert.equal(await credentials.load(legacyKey), "local-manual");
  assert.doesNotMatch(await readFile(stateFilePath, "utf8"), /new-access|old-profile|local-manual/);
});

test("v2 禁止账号 Key，旧 v1 只应用 OAuth 白名单且不会回填派生 Key", async (t) => {
  const { envelope, target, credentials, writes } = await setup(t);
  const recipient = target(async () => {});
  envelope.credentials.push({ scope: "account-provider", key: legacyKey, value: "old-derived" });
  await assert.rejects(recipient.apply(envelope));
  assert.equal(writes.length, 0);
  const result = await recipient.apply({ ...envelope, schemaVersion: 1 });
  assert.equal(result.status, "applied");
  assert.equal(result.credentialCount, 1);
  assert.equal(await credentials.load(access), "new-access");
  assert.equal(await credentials.load(legacyKey), "local-manual");
});

for (const concurrent of [false, true]) {
  test(`权益刷新失败，${concurrent ? "并发登录不能被回滚覆盖" : "恢复整组旧会话并轮换代次"}`, async (t) => {
    const { envelope, target, credentials } = await setup(t);
    const recipient = target(async () => {
      if ((await credentials.load(access)) !== "new-access") return;
      if (concurrent)
        await credentials.updateMany({
          [access]: "other-access",
          [profile]: "other-profile",
          [OAUTH_SESSION_REVISION_KEY]: "other",
        });
      throw new Error("refresh failed");
    });
    const result = await recipient.apply(envelope);
    assert.equal(result.status, concurrent ? "rollback_failed" : "failed");
    assert.equal(result.rolledBack, !concurrent);
    assert.equal(await credentials.load(access), concurrent ? "other-access" : "old-access");
    assert.equal(await credentials.load(profile), concurrent ? "other-profile" : "old-profile");
    const revision = await credentials.load(OAUTH_SESSION_REVISION_KEY);
    assert.notEqual(revision, "revision-a");
    if (concurrent) assert.equal(revision, "other");
  });
}
