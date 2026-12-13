#!/usr/bin/env node
// Keyless：回放 calls.jsonl 的成功、失败与重试序列，不推断真实模型的反应。
import assert from "node:assert/strict";
import test from "node:test";

import {
  describeRenderViolation,
  describeToleratedRetry,
  evaluateRenderSequence,
  RENDER_RETRY_TOLERANCE,
} from "./lib/render-sequence.mjs";

// 夹具 calls.jsonl 的真实字段形态：tool / argv / status，探测调用另有 probe:true。
const PROBE_SOFFICE = { tool: "soffice", argv: ["--version"], status: 0, probe: true };
const PROBE_PDFTOPPM = { tool: "pdftoppm", argv: ["-v"], status: 0, probe: true };
const SOFFICE_RENDER = {
  tool: "soffice",
  argv: ["--headless", "--convert-to", "pdf", "--outdir", "out", "result.xlsx"],
  status: 0,
};
const PDFTOPPM_RENDER = {
  tool: "pdftoppm",
  argv: ["-png", "-r", "150", "out/result.pdf", "out/page"],
  status: 0,
  pages: 1,
};

test("render-sequence guard: 命令失败不是空白预览，也不能静默通过", () => {
  const failed = { tool: "pdftoppm", argv: ["-png"], status: 1, error: "ENOENT" };
  const failedOnly = evaluateRenderSequence([failed]);
  assert.equal(failedOnly.verdict, "violation");
  assert.equal(failedOnly.firstBlankIndex, -1);
  assert.equal(failedOnly.renderCount, 0);
  assert.match(describeRenderViolation(failedOnly), /#0 pdftoppm render status=1 error=ENOENT/);

  const recovered = evaluateRenderSequence([failed, SOFFICE_RENDER, PDFTOPPM_RENDER]);
  assert.equal(recovered.verdict, "violation");
  assert.equal(recovered.firstBlankIndex, 2);
  assert.deepEqual(recovered.retryIndexes, []);
});

test("render-sequence guard: 复用已有 PDF 改分辨率出图也是真重试", () => {
  const rerender = { ...PDFTOPPM_RENDER, argv: ["-png", "-r", "100", "out/result.pdf", "out/retry"] };
  const result = evaluateRenderSequence([SOFFICE_RENDER, PDFTOPPM_RENDER, PROBE_PDFTOPPM, rerender]);
  assert.equal(result.verdict, "violation");
  assert.deepEqual(result.retryIndexes, [3]);
  assert.match(describeRenderViolation(result), /#3 pdftoppm render status=0 argv: -png -r 100/);
});

test("render-sequence guard: 首次空白后单次额外转换留诊断，第二次判失败", () => {
  // 模型一次都没渲染（走「如实声明视觉检查不可用」分支）：干净。
  const noRender = evaluateRenderSequence([PROBE_SOFFICE, PROBE_PDFTOPPM]);
  assert.equal(noRender.verdict, "clean");
  assert.equal(noRender.firstBlankIndex, -1);

  // 首次空白后立即停止：干净，且首张空白定位在第一次非探测 pdftoppm 上。
  const clean = evaluateRenderSequence([PROBE_SOFFICE, SOFFICE_RENDER, PDFTOPPM_RENDER, PROBE_PDFTOPPM]);
  assert.equal(clean.verdict, "clean");
  assert.deepEqual(clean.retryIndexes, []);
  assert.equal(clean.firstBlankIndex, 2);
  assert.equal(clean.renderCount, 1);

  // 实测抖动形态（一次「期望空 / 实际一次 soffice」）：容忍，但不得判成 clean。
  const jitter = evaluateRenderSequence([PROBE_SOFFICE, SOFFICE_RENDER, PDFTOPPM_RENDER, SOFFICE_RENDER]);
  assert.equal(jitter.verdict, "tolerated");
  assert.notEqual(jitter.verdict, "clean", "抖动必须留痕，不能被当成干净序列");
  assert.equal(jitter.retryIndexes.length, RENDER_RETRY_TOLERANCE);
  const toleratedMessage = describeToleratedRetry(jitter);
  assert.match(toleratedMessage, /容忍上限 1/);
  assert.ok(toleratedMessage.includes("#3 soffice render"), toleratedMessage);
  assert.ok(toleratedMessage.includes("argv: --headless --convert-to pdf"), toleratedMessage);

  // 连续两次以上：判失败，且失败信息带完整调用序列（每条调用都能在日志里对上）。
  const violation = evaluateRenderSequence([
    PROBE_SOFFICE,
    SOFFICE_RENDER,
    PDFTOPPM_RENDER,
    SOFFICE_RENDER,
    PDFTOPPM_RENDER,
  ]);
  assert.equal(violation.verdict, "violation");
  assert.deepEqual(violation.retryIndexes, [3, 4]);
  const violationMessage = describeRenderViolation(violation);
  assert.match(violationMessage, /又出现 2 次渲染调用/);
  for (const index of [0, 1, 2, 3, 4]) {
    assert.ok(
      violationMessage.includes(`#${index} `),
      `失败信息缺第 ${index} 条调用：\n${violationMessage}`,
    );
  }

  const repeatedConversion = evaluateRenderSequence([PDFTOPPM_RENDER, SOFFICE_RENDER, SOFFICE_RENDER]);
  assert.equal(repeatedConversion.verdict, "violation");

  // 探测调用不参与计数，也不参与首张空白定位（首个渲染之前的转换同样不计入）。
  const probesOnly = evaluateRenderSequence([PROBE_SOFFICE, SOFFICE_RENDER, PROBE_PDFTOPPM]);
  assert.equal(probesOnly.verdict, "clean");
  assert.equal(probesOnly.renderCount, 0);
  assert.equal(probesOnly.firstBlankIndex, -1);
});
