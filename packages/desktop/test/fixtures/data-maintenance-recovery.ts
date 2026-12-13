import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createSettingService,
  getAppConfigDir,
  getSettingsFile,
  prepareDataDirectoryMaintenance,
} from "@zcode/services/node";
import { applyEarlyDataBaseDirBootstrap } from "../../src/main/desktopDataBaseDirBootstrap.js";

const [, , boundary, baseDir] = process.argv;
assert.ok(baseDir);
const target = join(baseDir, ".zcode", "v2");
const settings = getSettingsFile();
const selected = applyEarlyDataBaseDirBootstrap();

if (boundary === "restart") {
  const owner = createSettingService();
  const root = getAppConfigDir();
  const db = new DatabaseSync(join(root, "tasks-index.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(db.prepare("SELECT sum(id) AS total FROM tasks").get()?.total, 7);
  } finally {
    db.close();
  }
  assert.equal(await fs.readFile(join(root, "config.json"), "utf8"), "{}");
  // 重启不仅要能读，还必须能回收崩溃进程的设置锁并继续提交偏好。
  await owner.update({ locale: "zh-CN" });
  assert.equal((await owner.get()).dataBaseDir, selected ?? undefined);
  if (root !== target) {
    await assert.rejects(prepareDataDirectoryMaintenance({ kind: "move", baseDir }), {
      code: "DATA_DIRECTORY_NOT_EMPTY",
    });
  }
  process.send!({ selected, root });
} else {
  const plan = await prepareDataDirectoryMaintenance({ kind: "move", baseDir });
  const rename = fs.rename;
  // 卡在真实文件系统调用的两侧。只有测试子进程会被终止；操作系统、页缓存都保留。
  const interrupt = () => {
    process.send!(boundary);
    return new Promise<void>(() => process.once("disconnect", () => process.exit(1)));
  };
  fs.rename = async (from, to) => {
    if (to === settings && boundary === "before") return interrupt();
    await rename(from, to);
    if (to === settings && boundary === "after") return interrupt();
    if (dirname(String(to)) === target && boundary === "partial") return interrupt();
  };
  syncBuiltinESMExports();
  await plan.execute();
  assert.fail("missed commit boundary");
}
