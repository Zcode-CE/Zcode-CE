import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitEnvironmentProvider } from "../src/git/providers/gitEnvironmentProvider.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const exec = promisify(execFile);

test("服务端 Git 读取使用原文，不执行仓库程序，显式暂存和还原保留转换", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zcode-git-read-")));
  const originalEnv = process.env;
  t.after(async () => {
    process.env = originalEnv;
    await rm(root, { recursive: true, force: true });
  });
  process.env = {
    ...Object.fromEntries(Object.entries(originalEnv).filter(([key]) => !/^GIT_/i.test(key))),
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "global"),
  };
  delete process.env.ZCODE_GIT_BINARY;
  const cwd = join(root, "repo");
  const path = "tracked.txt";
  const tracked = join(cwd, path);
  const marker = join(cwd, ".git", "calls");
  const git = async (...args: string[]) => (await exec("git", args, { cwd })).stdout;
  await mkdir(cwd);
  await git("init", "-q");
  await git("config", "user.name", "Git Read Test");
  await git("config", "user.email", "test@example.com");
  await git("config", "core.autocrlf", "false");
  await writeFile(join(cwd, ".gitattributes"), "*.txt filter=Mixed.Name=1 diff=preview\n");
  await writeFile(tracked, "old\n");
  await git("add", ".");
  await git("commit", "-qm", "base");
  await writeFile(tracked, "new\n");
  await utimes(tracked, 1_700_000_000, 1_700_000_000);
  await writeFile(
    join(cwd, ".git", "record.sh"),
    `echo "$1" >> .git/calls
case "$1" in
  clean|smudge) echo "$1"; cat ;;
  monitor|process) exit 1 ;;
  *) echo "converted-$1" ;;
esac
`,
  );
  const provider = createGitCommandProvider();
  const repo = createGitCliRepo({ commandProvider: provider });
  const query = { workspacePath: cwd, path };
  const run = (args: string[]) => provider.run({ cwd, args });
  assert.equal((await repo.getStatus(cwd)).summary.isDirty, true);

  // 先做原生 Git 对照。第二轮必须重新探测，不能沿用第一轮的空配置。
  await git("config", "--global", "filter.Mixed.Name=1.clean", "sh .git/record.sh clean");
  await git("config", "filter.Mixed.Name=1.smudge", "sh .git/record.sh smudge");
  await git("config", "filter.Mixed.Name=1.required", "true");
  await git("config", "diff.preview.textconv", "sh .git/record.sh textconv");
  await git("config", "diff.external", "sh .git/record.sh external");
  await git("config", "core.fsmonitor", "sh .git/record.sh monitor");
  await git("status", "--short");
  await git("diff");
  await git("diff", "--no-ext-diff", "--binary");
  const calls = await readFile(marker, "utf8");
  for (const name of ["monitor", "clean", "external", "textconv"]) {
    assert.ok(calls.includes(name), calls);
  }
  await rm(marker);

  const status = await repo.getStatus(cwd);
  assert.equal(status.entries.find((entry) => entry.path === path)?.y, "M");
  assert.equal(status.unstagedStats.get(path)?.added, 1);
  assert.equal(status.unstagedStats.get(path)?.removed, 1);
  const diff = await repo.getDiff(query);
  assert.equal(diff.availability, "patch");
  assert.match(diff.patch ?? "", /-old\n\+new\n/);
  assert.equal(diff.beforeContent, "old\n");
  assert.equal(diff.afterContent, "new\n");
  assert.equal((await repo.getCommitGraph(cwd)).commits[0]?.subject, "base");
  for (const args of [
    ["show", "HEAD"],
    ["log", "-p", "-1"],
    ["diff-tree", "-p", "--root", "HEAD"],
  ]) {
    const result = await run(args);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /\+old\n/);
    assert.deepEqual(result.args, args);
  }
  for (const args of [
    ["diff-files", "-p"],
    ["diff-index", "-p", "HEAD"],
  ]) {
    const result = await run(args);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /-old\n\+new\n/);
  }
  await writeFile(join(cwd, "other.txt"), "other\n");
  const noIndex = await run(["diff", "--no-index", "--", path, "other.txt"]);
  assert.equal(noIndex.exitCode, 1, noIndex.stderr);
  assert.match(noIndex.stdout, /-new\n\+other\n/);
  assert.equal(existsSync(marker), false);

  // 命令级的 process 驱动不能被工作区内另一条并行查询的空探测结果覆盖。
  await writeFile(join(cwd, ".gitattributes"), "*.txt filter=Scoped diff=preview\n");
  const [, scoped] = await Promise.all([
    run(["diff", "--numstat"]),
    provider.run({
      cwd,
      args: ["diff", "--numstat", "--", path],
      env: {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "filter.Scoped.process",
        GIT_CONFIG_VALUE_0: "sh .git/record.sh process",
      },
    }),
  ]);
  assert.equal(scoped.stdout, "1\t1\ttracked.txt\n", scoped.stderr);
  assert.equal(existsSync(marker), false);

  await writeFile(join(cwd, ".gitattributes"), "*.txt filter=Mixed.Name=1 diff=preview\n");

  // 无法确认 Git 支持独立键值时，含等号的驱动不能用 -c 安全表示。
  const legacy = createGitCommandProvider({
    environmentProvider: { ...createGitEnvironmentProvider(), supportsConfigCount: false },
  });
  const denied = await createGitCliRepo({ commandProvider: legacy }).getDiff(query);
  assert.equal(denied.availability, "unavailable");
  assert.equal(denied.patch, null);
  assert.equal(existsSync(marker), false);

  await repo.stage(cwd, [path]);
  assert.match(await readFile(marker, "utf8"), /clean/);
  assert.equal(await git("show", `:${path}`), "clean\nnew\n");
  await rm(marker);
  const staged = await repo.getDiff({ ...query, staged: true });
  assert.equal(staged.beforeContent, "old\n");
  assert.equal(staged.afterContent, "clean\nnew\n");
  assert.match(staged.patch ?? "", /-old\n\+clean\n\+new\n/);
  assert.equal(existsSync(marker), false);
  await writeFile(tracked, "discard this\n");
  await repo.discard(cwd, [path], false);
  assert.match(await readFile(marker, "utf8"), /smudge/);
  assert.equal(await readFile(tracked, "utf8"), "smudge\nclean\nnew\n");
  await rm(marker);

  // 带点的驱动可以在旧版 Git 上正常直通，不能因一个驱动就拒绝所有读取。
  await git("config", "--remove-section", "filter.Mixed.Name=1");
  await git("config", "--global", "--remove-section", "filter.Mixed.Name=1");
  await git("config", "filter.Other.Name.clean", "sh .git/record.sh clean");
  await git("config", "filter.Other.Name.required", "true");
  await writeFile(join(cwd, ".gitattributes"), "*.txt filter=Other.Name diff=preview\n");
  await writeFile(tracked, "raw\n");
  const raw = await legacy.run({ cwd, args: ["diff", "--", path] });
  assert.equal(raw.exitCode, 0, raw.stderr);
  assert.match(raw.stdout, /\+raw\n/);
  assert.equal(existsSync(marker), false);

  // 过滤器键名总量超过探测预算时，即使 Git 最终正常退出也不能消费部分结果。
  await writeFile(
    join(cwd, ".git", "filters"),
    '[filter "many"]\n' + "clean = cat\n".repeat(32_000),
  );
  await git("config", "include.path", "filters");
  const truncated = await run(["diff", "--numstat"]);
  assert.equal(truncated.outputTruncated, true);
  assert.equal(truncated.stdout, "");
  assert.equal(existsSync(marker), false);
});
