import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

// 这里只校验工作流声明；各平台能否构建、启动和连接面板，仍以 GitHub runner 实测为准。
// 所有断言共用同一份 YAML，文件缺失或语法错误时直接失败，不静默跳过。
const workflowPath = new URL("../../.github/workflows/cross-platform.yml", import.meta.url);
const source = await readFile(workflowPath, "utf8");
const workflow = parse(source);
const job = workflow.jobs["build-and-smoke"];

test("cross-platform.yml 覆盖 Linux / macOS / Windows 三个 OS", () => {
  assert.ok(job, "cross-platform.yml 里没有 build-and-smoke job");
  const os = job.strategy?.matrix?.os;
  assert.ok(Array.isArray(os), "build-and-smoke 的 strategy.matrix.os 不是列表");
  for (const required of ["ubuntu-latest", "macos-latest", "windows-latest"]) {
    assert.ok(
      os.includes(required),
      "矩阵缺少 " +
        required +
        "（现有：" +
        os.join(", ") +
        "）—— 少了它就等于那一列永远没人测，而 job 名字仍写着 build + smoke (...) 看起来仍在测。",
    );
  }
});

test("手动桌面验收只在 Windows x64 和 Apple 芯片的原生 runner 上执行", () => {
  const targets = workflow.jobs.desktop.strategy.matrix.include;
  assert.deepEqual(targets.map(({ os, platform, arch }) => `${os}/${platform}/${arch}`).sort(), [
    "macos-15/mac/arm64",
    "windows-latest/win/x64",
  ]);
});

test("一个 OS 失败不得连坐取消另外两个（fail-fast: false）", () => {
  assert.equal(
    job.strategy?.["fail-fast"],
    false,
    "build-and-smoke 的 fail-fast 必须是 false：本 job 的产出就是「三个 OS 各自到底行不行」，" +
      "连坐取消等于把实测变回没测。",
  );
});

test("不得用 continue-on-error 吞掉失败（红必须真的是红）", () => {
  // 去注释后再扫：工作流的注释里刻意解释了「为什么不设 continue-on-error」，
  // 扫注释会逼后来者删掉那段解释（同 releaseWorkflowReleasePaths.test.mjs 的 executableLines）。
  const executable = source
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  assert.doesNotMatch(
    executable,
    /continue-on-error/u,
    "cross-platform.yml 不得出现 continue-on-error：它会把「某个 OS 跑不通」伪装成「可用」，" +
      "而「到底通不通」正是本 workflow 唯一要回答的问题（根 AGENTS.md 硬规则）。",
  );
});

// .local/archive/45-release/CE3-CHECKLIST.md §1 F2-M：三 OS 全量构建只走 nightly 或发布前实测。
test("不进每个 PR（nightly 或手动），否则三 OS 完整构建会压在每个 PR 上", () => {
  const triggers = workflow.on ?? {};
  assert.ok(
    !("pull_request" in triggers) && !("push" in triggers),
    "cross-platform.yml 不应由 pull_request / push 触发（现有触发：" +
      Object.keys(triggers).join(", ") +
      "）。CE3-CHECKLIST §1 的 F2-M 已定口径：每 PR 跑整套三 OS 构建成本过高，走 nightly 或发布前。",
  );
  assert.ok(
    "workflow_dispatch" in triggers || "schedule" in triggers,
    "cross-platform.yml 至少要有 workflow_dispatch 或 schedule 之一，否则它永远不会运行" +
      "（「可测」不等于「测过了」）。",
  );
});

test("smoke 步骤消费构建产物的精确路径，且不存在时不伪装成通过", () => {
  const smoke = job.steps.find((step) => /smoke/i.test(step.name ?? ""));
  assert.ok(smoke, "cross-platform.yml 里没有 smoke 步骤");
  const script = smoke.run ?? "";
  assert.match(
    script,
    /zcode-distribution-smoke\.mjs/u,
    "smoke 步骤没有调用 scripts/zcode-distribution-smoke.mjs —— 那它就不是本 workflow 声称的「跑既有 smoke」",
  );
  // 判据与 release.yml 同源：产物布局是 releases/<版本>/<文件>，少一层匹配不到（tar status 2），
  // 用 * 通配会连历史版本一起取到（smoke 只读 argv[2] 且 glob 按字典序 ⇒ 可能「测旧版、发新版」）。
  assert.match(
    script,
    /releases\/\$VERSION\//u,
    "smoke 的 tarball 路径必须含版本目录（形如 dist/zcode/releases/$VERSION/zcode-$VERSION.tar.gz）—— " +
      "少一层匹配不到、用 * 通配可能测到历史版本。同一条不变式由 releaseWorkflowReleasePaths.test.mjs 守着。",
  );
  assert.match(
    script,
    /exit 1/u,
    "smoke 步骤在找不到产物时必须 exit 1：不把「没东西可测」伪装成通过。",
  );
});
