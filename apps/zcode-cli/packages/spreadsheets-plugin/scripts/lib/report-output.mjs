// 插件独立分发；Office 与 PDF 的副本由 checkOffice.test.mjs 对比。
import { constants } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

async function existingFile(path) {
  try {
    return await stat(path, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function aliasesInput(output, inputs, handle) {
  const target = handle ? await handle.stat({ bigint: true }) : await existingFile(output);
  if (handle && !target.isFile()) throw new Error("Report destination must be a regular file");
  for (const path of inputs) {
    if (!path) continue;
    if (resolve(path) === resolve(output)) return true;
    if (!target) continue;
    const source = await existingFile(path);
    if (source && target.dev === source.dev && target.ino === source.ino) return true;
  }
  return false;
}

export async function writeReport(output, inputs, json) {
  if (await aliasesInput(output, inputs)) return false;
  await mkdir(dirname(output), { recursive: true });
  // 不能用 'w'：即使路径预检通过，打开时也可能已被换成原件的链接。检查和截断使用同一描述符。
  const handle = await open(output, constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK);
  try {
    if (await aliasesInput(output, inputs, handle)) return false;
    await handle.truncate(0);
    await handle.writeFile(json);
    return true;
  } finally {
    await handle.close();
  }
}
