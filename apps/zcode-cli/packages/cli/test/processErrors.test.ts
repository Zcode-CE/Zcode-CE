import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { parseZCodeProcessDiagnostic } from "@zcode/shared/process-diagnostic";
import { installCliProcessErrorBoundary } from "../src/process-errors.js";

test("strict 拒绝保留原始非 Error 原因，只写一个诊断帧和旧 Host 可读尾部", () => {
  const target = new EventEmitter();
  const reasons: unknown[] = [];
  let stderr = "";
  const dispose = installCliProcessErrorBoundary({
    target,
    stderr: {
      write(chunk) {
        stderr += chunk;
      },
    },
    onFatal: (reason) => reasons.push(reason),
  });
  const wrapper = new Error("Node rejection wrapper");
  const reason = { code: "fixture-rejection" };
  target.emit("uncaughtExceptionMonitor", wrapper, "unhandledRejection");
  target.emit("uncaughtException", wrapper, "unhandledRejection");
  target.emit("unhandledRejection", reason);
  target.emit("uncaughtException", new Error("during shutdown"), "uncaughtException");
  dispose();

  assert.deepEqual(reasons, [reason]);
  const [frame, marker, detail, ...rest] = stderr.split("\n");
  const diagnostic = parseZCodeProcessDiagnostic(frame!);
  assert.equal(diagnostic?.kind, "unhandledRejection");
  assert.equal(diagnostic?.message, JSON.stringify(reason));
  assert.equal(marker, "[zcode] process error kind=unhandledRejection origin=unhandledRejection");
  assert.equal(detail, JSON.stringify(reason));
  assert.deepEqual(rest, [""]);
});

test("stderr 已断开仍交给入口关闭，迟到错误不再次写坏管道", () => {
  const target = new EventEmitter();
  const reasons: unknown[] = [];
  let attempts = 0;
  const dispose = installCliProcessErrorBoundary({
    target,
    stderr: {
      write() {
        attempts++;
        throw new Error("broken pipe");
      },
    },
    onFatal: (reason) => reasons.push(reason),
  });
  const error = new Error("startup");
  target.emit("uncaughtException", error, "uncaughtException");
  target.emit("unhandledRejection", new Error("late"));
  dispose();
  assert.deepEqual(reasons, [error]);
  assert.equal(attempts, 1);
});
