import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { HostMessageTypes } from "@zcode/shared";
import {
  createFsFaultInjector,
  createSettingServiceWithMigrations,
  setFsFaultInjectorForTests,
} from "@zcode/services/node";
import { runHostShutdownPhases } from "../../src/host/hostShutdownPhases.js";

const [, , path, role] = process.argv;
if (!path || !role) throw new Error("Missing test database or writer role");
const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout = 2000");
const disposed = once(process, "message");
process.send!("ready");
const [message] = await disposed;
if (role === "scheduler") {
  if (message.type !== "scheduler-dispose") throw new Error("Missing scheduler dispose");
  // 模拟 scheduler 的末条请求与 Main 的停写通知交叉。
  const reply = once(process, "message");
  process.send!({ type: "offpeak-dispatch-request", offPeakTaskId: "late" });
  const [result] = await reply;
  if (result.ok || result.failureKind !== "transient") throw new Error("Lost deferred task");
  db.prepare("INSERT INTO writers VALUES (?)").run(role);
  db.close();
  process.exit(0);
}
if (message.type !== HostMessageTypes.Dispose) throw new Error("Missing window dispose");
if (role === "failed") {
  setFsFaultInjectorForTests(
    createFsFaultInjector([
      { id: "full", operations: ["rename"], pathEndsWith: "setting.json", code: "ENOSPC" },
    ]),
  );
}
const owner = createSettingServiceWithMigrations();
// 已进入窗口队列的偏好由真实设置服务排空，退出结果不能依赖请求方仍在监听。
void owner.service.update({ locale: "zh-CN" }).catch(() => {});
const result = await runHostShutdownPhases(
  [
    {
      name: "service-dispose",
      async run() {
        const finish = once(process, "message");
        process.send!("draining");
        await finish;
        db.prepare("INSERT INTO writers VALUES (?)").run(role);
        db.close();
      },
    },
  ],
  { phaseTimeoutMs: 5_000, log: () => {}, stopWritesForShutdown: owner.stopWritesForShutdown },
);
process.exit(result.exitCode);
