// Windows 会锁住本进程加载的 conpty.node。必须先让探针退出，再由外层删除解包目录。
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

const runner = process.argv[2];
const pty = createRequire(runner)("node-pty");
const terminal = pty.spawn(process.execPath, [runner], {
  cwd: process.cwd(),
  env: process.env,
  cols: 110,
  rows: 32,
});
let screen = "";
let exit;
terminal.onData((data) => {
  screen += data;
});
const exited = new Promise((resolve) => {
  terminal.onExit((event) => {
    exit = event;
    resolve(event);
  });
});

try {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (
      exit ||
      Date.now() >= deadline ||
      /SQLite migration initialization failed|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/.test(
        screen,
      )
    ) {
      throw new Error(
        `TUI 启动失败：${stripVTControlCharacters(screen).replace(/\s+/g, " ").slice(-2000)}`,
      );
    }
    if (/ZCode/.test(screen) && /(?:登录|\/login|输入提示词|Type a prompt)/i.test(screen)) break;
    await delay(100);
  }
  assert.ok((await stat(join(process.env.HOME, ".zcode/cli/db/db.sqlite"))).size > 0);
  // 终端行规程可能截获按键。这里验收信号终止，不把它当作键盘退出测试。
  process.kill(terminal.pid, "SIGTERM");
  const result = await Promise.race([exited, delay(20_000)]);
  assert.ok(result, "TUI did not exit after SIGTERM");
  if (process.platform === "win32") {
    assert.ok(typeof result.exitCode === "number" || result.signal !== undefined);
    console.log("tui exit code: SKIPPED the POSIX 143 assertion on win32");
  } else {
    assert.equal(result.exitCode, 143, screen);
  }
} finally {
  if (!exit) terminal.kill();
}
// onExit 已证明 TUI 终止；不要让 ConPTY 转发线程延长探针生命周期。
process.exit(0);
