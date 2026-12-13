import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { verifyThirdPartyInventory } from "../third-party-notices.mjs";

const root = resolve(import.meta.dirname, "../..");
const { version } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const { jobs, on } = parse(readFileSync(resolve(root, ".github/workflows/release.yml"), "utf8"));
const publish = jobs["publish-release"];

function step(job, name) {
  const found = job.steps.find((entry) => entry.name === name);
  assert.ok(found, `缺少 ${name}`);
  return found;
}

test("发布区分未闭合义务与书面限制，拒绝遗漏的材料清单和失效输入", async (t) => {
  const dir = await mkdtemp(resolve(tmpdir(), "ce-notices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(resolve(dir, "third-party"));
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const notices = resolve(dir, "THIRD-PARTY-NOTICES.md");
  const source = resolve(dir, "LICENSE");
  const save = (reviewRequired) =>
    writeFile(
      resolve(dir, "third-party/inventory.json"),
      JSON.stringify({
        schemaVersion: 1,
        inputs: { LICENSE: sha("terms\n") },
        noticesSha256: sha("notices\n"),
        documentedLimitations: [{ id: "documented" }],
        reviewRequired,
      }),
    );
  const strict = () => verifyThirdPartyInventory(dir, { requireComplete: true });
  await writeFile(notices, "notices\n");
  await writeFile(source, "terms\r\n");
  await save([{ id: "native", reason: "missing attribution" }]);
  assert.equal((await verifyThirdPartyInventory(dir)).reviewRequired.length, 1);
  await assert.rejects(strict, /native: missing attribution/);
  await save(undefined);
  await assert.rejects(strict, /Missing material review inventory/);
  await save([]);
  assert.deepEqual((await strict()).documentedLimitations, [{ id: "documented" }]);

  await writeFile(notices, "notices\r\n");
  await assert.rejects(strict, /notices changed/);
  await writeFile(notices, "notices\n");
  await writeFile(source, "different\n");
  await assert.rejects(verifyThirdPartyInventory(dir), /LICENSE/);
  await rm(source);
  await assert.rejects(verifyThirdPartyInventory(dir), /LICENSE/);
});

test("发布前拒绝其他源码版本和非 CE 标签", () => {
  const check = step(jobs.verify, "Check release tag");
  for (const [tag, status] of [
    [`v${version}`, 0],
    [version, 1],
    [`v${version}.fix.999`, 1],
    ["v4.2.0", 1],
  ]) {
    const result = spawnSync("bash", ["-ec", check.run], {
      cwd: root,
      env: { ...process.env, GITHUB_REF_NAME: tag },
      encoding: "utf8",
    });
    assert.equal(result.status, status, `${tag}: ${result.error ?? result.stderr}`);
  }
});

test("macOS 两种架构各在对应 runner 上构建一次，保留 DMG 与升级 ZIP", () => {
  const mac = jobs.build.strategy.matrix.include.filter((entry) => entry.platform === "mac");
  assert.deepEqual(mac.map(({ os, arch, artifact }) => `${os}/${arch}/${artifact}`).sort(), [
    "macos-15-intel/x64/macos-x64",
    "macos-15/arm64/macos-arm64",
  ]);
  const paths = step(jobs.build, "Upload installers").with.path.trim().split("\n");
  for (const ext of ["dmg", "zip"]) assert.ok(paths.includes(`packages/desktop/dist/*.${ext}`));
});

test("构建矩阵只产出排障 artifact，发布等待全部平台和启动冒烟", () => {
  const { build } = jobs;
  const command = step(build, "Build installers").run;
  assert.match(command, /--publish never\b/u);
  assert.doesNotMatch(command, /--publish (?:always|onTag|onTagOrDraft)\b/u);
  assert.equal(build.strategy["max-parallel"], undefined);
  assert.equal(step(build, "Upload installers").if, "always()");
  assert.equal(publish.needs, "build");
  assert.equal(publish.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')");
  assert.equal(on.workflow_dispatch.inputs.upload_remote_assets.default, false);
  assert.equal(
    jobs["upload-remote-assets"].if,
    "github.event_name == 'workflow_dispatch' && inputs.upload_remote_assets",
  );
});

test("仅桌面发布和无头包能上传 Release 资产，说明与无头包都等发布成功", () => {
  const publishers = Object.entries(jobs)
    .filter(([, job]) => job.steps.some(({ run }) => /gh release upload/u.test(run)))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(publishers, ["headless-server-package", "publish-release"]);
  for (const job of [jobs["release-notes"], jobs["headless-server-package"]]) {
    assert.equal(job.needs, "publish-release");
  }
  assert.doesNotMatch(JSON.stringify(jobs), /EP_GH_IGNORE_TIME/u);
});

test("发布先汇总各平台，再创建或覆盖同版本资产", () => {
  const download = publish.steps.find((entry) =>
    entry.uses?.startsWith("actions/download-artifact@"),
  );
  assert.equal(download.with.pattern, "zcode-ce-*");
  assert.equal(download.with["merge-multiple"], true);
  const upload = step(publish, "Publish assets");
  assert.ok(publish.steps.indexOf(upload) > publish.steps.indexOf(download));
  assert.match(upload.run, /gh release create/u);
  assert.match(upload.run, /--clobber/u);
  assert.doesNotMatch(upload.run, /continue-on-error|\|\| true/u);
});
