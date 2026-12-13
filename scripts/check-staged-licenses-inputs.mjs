#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { repositoryRoot } from "./third-party-notices.mjs";

const inventory = "third-party/inventory.json";
const exec = promisify(execFile);
const git = async (...args) => {
  const { stdout } = await exec("git", args, { cwd: repositoryRoot, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

async function checkStagedInputs() {
  // 重命名按删除旧路径和新增路径处理；不能从未暂存的工作副本推断本次提交的登记范围。
  const paths = (await git("diff", "--cached", "--name-only", "--no-renames", "-z")).split("\0");
  let inputs;
  try {
    ({ inputs } = JSON.parse(await git("show", `:${inventory}`)));
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 128) throw error;
    console.error(`暂存区缺少有效的 ${inventory}，请运行 pnpm licenses:notices 并暂存清单。`);
    process.exitCode = 1;
    return;
  }
  if (paths.includes(inventory)) return;
  const changed = paths.filter((file) => Object.hasOwn(inputs, file));
  if (changed.length) {
    console.error(
      `以下许可输入已变更，请运行 pnpm licenses:notices 并将 ${inventory} 一并暂存：\n${changed.join("\n")}`,
    );
    process.exitCode = 1;
  }
}

if (process.env.SKIP_LICENSES_INPUTS_CHECK === "1") {
  console.warn("已按 SKIP_LICENSES_INPUTS_CHECK=1 跳过暂存区许可检查");
} else {
  await checkStagedInputs();
}
