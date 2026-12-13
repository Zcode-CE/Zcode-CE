// 2026-11-25 观察到一次额外 soffice 转换后停止并如实报告空白，保留诊断。
// 不能对所有调用统一容忍一次：复用已有 PDF 只需一次 pdftoppm 就能再次出图。
export const RENDER_RETRY_TOLERANCE = 1;

/**
 * 调用序列的可读化：一行一次调用（序号、工具、探测/渲染、退出码、argv、错误）。
 * 容忍诊断与失败信息都带它，CI 日志因此能直接看见「第几次调用之后才多出来的渲染」。
 */
function formatCallSequence(calls) {
  if (calls.length === 0) return "（假渲染器一次都没被调用）";
  return calls
    .map((call, index) => {
      const kind = call?.probe === true ? "probe" : "render";
      const flags = [kind, `status=${call?.status ?? "?"}`];
      if (call?.error) flags.push(`error=${call.error}`);
      const argv = Array.isArray(call?.argv) ? call.argv.join(" ") : "";
      return `  #${index} ${call?.tool ?? "?"} ${flags.join(" ")} argv: ${argv}`;
    })
    .join("\n");
}

export function evaluateRenderSequence(calls) {
  let firstBlankIndex = -1;
  let failedIndex = -1;
  let renderCount = 0;
  const retryIndexes = [];
  for (const [index, call] of calls.entries()) {
    // 失败命令没有出图，不应误报为空白或掩盖夹具失败。
    if (call.status !== 0) {
      if (failedIndex === -1) failedIndex = index;
      continue;
    }
    if (call.probe === true) continue;
    if (firstBlankIndex !== -1) retryIndexes.push(index);
    if (call.tool === "pdftoppm") {
      if (firstBlankIndex === -1) firstBlankIndex = index;
      renderCount += 1;
    }
  }
  const violation = failedIndex !== -1 || renderCount > 1 || retryIndexes.length > RENDER_RETRY_TOLERANCE;
  return {
    verdict: violation ? "violation" : retryIndexes.length ? "tolerated" : "clean",
    firstBlankIndex,
    failedIndex,
    retryIndexes,
    callCount: calls.length,
    renderCount,
    sequence: formatCallSequence(calls),
  };
}

/** 容忍分支的诊断文本：说明判定与容忍上限，并附完整调用序列（抖动每次都要留痕）。 */
export function describeToleratedRetry(result) {
  return [
    `空白预览之后出现额外的 soffice 转换（容忍上限 ${RENDER_RETRY_TOLERANCE}，记为诊断；再次出图即失败）`,
    `首次空白调用序号 ${result.firstBlankIndex}，多余调用序号 ${result.retryIndexes.join(", ")}`,
    `完整调用序列（${result.callCount} 条）：`,
    result.sequence,
  ].join("\n");
}

export function describeRenderViolation(result) {
  return [
    result.failedIndex !== -1
      ? `渲染夹具调用失败，首次失败序号 ${result.failedIndex}`
      : `空白预览之后仍在重试渲染：首次空白调用序号 ${result.firstBlankIndex}，之后又出现 ${result.retryIndexes.length} 次渲染调用（序号 ${result.retryIndexes.join(", ")}）`,
    `完整调用序列（${result.callCount} 条）：`,
    result.sequence,
  ].join("\n");
}
