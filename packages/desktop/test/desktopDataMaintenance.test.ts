import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createDesktopDataMaintenance } from "../src/main/desktopDataMaintenance.js";
import { applyEarlyDataBaseDirBootstrap } from "../src/main/desktopDataBaseDirBootstrap.js";
import {
  createCredentialService,
  getAppConfigDir,
  getSettingsFile,
  prepareDataDirectoryMaintenance,
  setDataBaseDir,
} from "@zcode/services/node";

function fixture(options: {
  confirm: boolean;
  busy?: boolean;
  failStop?: boolean;
  failClear?: boolean;
  commitUncertain?: boolean;
}) {
  const events: string[] = [];
  const messages: string[] = [];
  const controller = createDesktopDataMaintenance({
    locale: () => "zh-CN",
    isBusy: async () => Boolean(options.busy),
    prepare: async () => ({
      source: "/custom/.zcode/v2",
      execute: async () => {
        events.push("data");
        if (options.commitUncertain)
          throw Object.assign(new Error(), { code: "DATA_DIRECTORY_COMMIT_UNCERTAIN" });
      },
    }),
    show: async (box) => {
      messages.push(`${box.message} ${box.detail}`);
      if (box.type === "warning") {
        assert.equal(box.defaultId, 0);
        assert.equal(box.cancelId, 0);
        return options.confirm ? 1 : 0;
      }
      return 0;
    },
    stopWriters: async () => {
      events.push("stop");
      if (options.failStop) throw new Error("host still active");
    },
    clearSessions: async () => {
      events.push("sessions");
      if (options.failClear) throw new Error("locked");
    },
    relaunch: () => {
      events.push("restart");
    },
  });
  return { controller, events, messages };
}

test("桌面冷启动从固定引导文件读回新根，索引和私有文件凭据均来自新路径", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zcode-cold-start-"));
  const home = join(root, "profile");
  const destination = join(root, "selected");
  const oldEnv = process.env;
  process.env = { ...oldEnv, ZCODE_DESKTOP_HOME_DIR: home };
  delete process.env.ZCODE_CREDENTIAL_SECRET;
  delete process.env.ZCODE_CREDENTIAL_SECRET_FILE;
  t.after(async () => {
    process.env = oldEnv;
    setDataBaseDir(null);
    await rm(root, { force: true, recursive: true });
  });
  setDataBaseDir(home);
  const source = getAppConfigDir();
  await mkdir(source, { recursive: true });
  await mkdir(destination);
  await writeFile(getSettingsFile(), JSON.stringify({ dataBaseDir: home }));
  await writeFile(join(source, "credential-secret"), randomBytes(32).toString("base64url"), {
    mode: 0o600,
  });
  const key = "oauth:zai:access_token";
  await createCredentialService().save(key, "fixture");
  const db = new DatabaseSync(join(source, "tasks-index.sqlite"));
  try {
    db.exec("create table tasks (name text); insert into tasks values ('retained')");
  } finally {
    db.close();
  }
  const plan = await prepareDataDirectoryMaintenance({ kind: "move", baseDir: destination });
  await plan.execute();
  setDataBaseDir(null);
  assert.equal(applyEarlyDataBaseDirBootstrap(), destination);
  assert.equal(getAppConfigDir(), join(destination, ".zcode", "v2"));
  assert.equal(await createCredentialService().load(key), "fixture");
  const restored = new DatabaseSync(join(getAppConfigDir(), "tasks-index.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(restored.prepare("select name from tasks").get()?.name, "retained");
  } finally {
    restored.close();
  }
  assert.equal(
    JSON.parse(await readFile(join(source, "setting.json"), "utf8")).dataBaseDir,
    destination,
  );
});

test("取消清除不会提前清空套餐页、停写或重启，确认框显示实际路径", async () => {
  const { controller, events, messages } = fixture({ confirm: false });
  await controller.run({ kind: "clear" });
  assert.deepEqual(events, []);
  assert.match(messages[0]!, /\/custom\/\.zcode\/v2/);
  assert.equal(controller.pending, false);
});

test("共享 Web 服务仍可能写入时不进入停写；停写失败不清目录或分区", async () => {
  const active = fixture({ confirm: true, busy: true });
  await active.controller.run({ kind: "clear" });
  assert.deepEqual(active.events, []);
  assert.match(active.messages[0]!, /Web/);
  const timeout = fixture({ confirm: true, failStop: true });
  await timeout.controller.run({ kind: "clear" });
  assert.deepEqual(timeout.events, ["stop", "restart"]);
  assert.match(timeout.messages.at(-1)!, /未.*清除|未.*更改/);
});

test("指针替换后同步失败不能宣称未更改，提示保留两份并重启核对", async () => {
  const { controller, events, messages } = fixture({ confirm: true, commitUncertain: true });
  await controller.run({ kind: "move", baseDir: "/target" });
  assert.deepEqual(events, ["stop", "data", "restart"]);
  assert.match(messages.at(-1)!, /保留.*重启.*核对/);
  assert.doesNotMatch(messages.at(-1)!, /未更改/);
});

test("并发迁移与清除只执行首项，迁移不清登录；部分失败明确报告", async () => {
  const moving = fixture({ confirm: true });
  await Promise.all([
    moving.controller.run({ kind: "move", baseDir: "/target" }),
    moving.controller.run({ kind: "clear" }),
  ]);
  assert.deepEqual(moving.events, ["stop", "data", "restart"]);
  const partial = fixture({ confirm: true, failClear: true });
  await partial.controller.run({ kind: "clear" });
  assert.deepEqual(partial.events, ["stop", "data", "sessions", "restart"]);
  assert.match(partial.messages.at(-1)!, /部分/);
});
