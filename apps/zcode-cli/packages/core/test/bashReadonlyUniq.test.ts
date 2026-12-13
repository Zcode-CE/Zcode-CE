// Modified by ZCode: 按上游 82a618d4 的 uniq 权限边界改写为 CE 的 node:test 用例。
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionRuleset } from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.js";
import { analyzeBashCommand } from "../src/tool/handlers/bash-command-parser.js";
import { hasKnownBashWriteOption } from "../src/tool/handlers/bash-readonly-policy.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";

function check(command: string, mode: "build" | "plan", rules?: PermissionRuleset) {
  const input = { command };
  return new PermissionService().checkPermission(
    { toolName: "Bash", input, mode, riskLevel: bashToolEntry.metadata.riskLevel },
    resolveRuntimePermissionCapability(bashToolEntry, input, { mode }),
    rules,
    rules && bashToolEntry.resolvePermissionRulePolicy?.(input, { mode }),
  );
}

test("uniq：单输入、标准输入及静态选项在 Build 和 Plan 都只读", () => {
  for (const command of [
    "uniq",
    "uniq -c -",
    "uniq --",
    "uniq -- -c",
    "uniq -ic input",
    "uniq -D -i -z input",
    "uniq -f 0 -s2 -w 10 input",
    "uniq --skip-fields=1 --skip-chars 2 --check-chars=10 input",
    "uniq --group input",
    "uniq --group=prepend input",
    "uniq --all-repeated input",
    "uniq --all-repeated=separate input",
    "uniq --help",
    "uniq --version",
    "uniq 'a*.txt'",
    'uniq "file?[ab]"',
    String.raw`uniq a\*`,
    "uniq < input",
    "sort *.txt | uniq -c",
    "LC_ALL=C command -p uniq -c input",
  ]) {
    for (const mode of ["build", "plan"] as const) {
      assert.equal(check(command, mode).ruleId, `mode.${mode}.readOnly`, command);
    }
  }
});

function assertNeedsAuthorization(command: string) {
  assert.equal(check(command, "build").decision, "ask", command);
  assert.equal(check(command, "plan").decision, "deny", command);
}

test("uniq：首个操作数后的选项、空串和标准输入也占位置，不能掩盖输出文件", () => {
  for (const command of [
    "uniq input output",
    "uniq -ic input output",
    "uniq -D input output",
    "uniq -f 1 -s2 -w 10 input output",
    "uniq --skip-fields=1 --check-chars 5 input output",
    "uniq --all-repeated input output",
    "uniq --group input output",
    "uniq --group=both input output",
    "uniq - output",
    "uniq - -",
    'uniq "" output',
    "uniq input -c",
    "uniq input --",
    "uniq input -c output",
    "uniq -- - output",
    "uniq -c -- -c output",
    "uniq < input - output",
    "uniq input > output",
    "sort input | uniq - output",
    "uniq input && LC_ALL=C command uniq input output",
  ]) {
    assertNeedsAuthorization(command);
  }
});

test("uniq：未知选项、数字参数错误和未确定的展开不按只读放行", () => {
  for (const command of [
    "uniq -X input",
    "uniq -:-c input",
    "uniq --output=output input",
    "uniq -1 input",
    "uniq +1",
    "uniq -f",
    "uniq -w -1 input",
    "uniq --skip-fields=abc input",
    "uniq -cf 1 input",
    "uniq -D=none input",
    "uniq *.txt",
    "uniq -c a?",
    "uniq -- [ab]",
    "LANG=C command -p uniq 'prefix'*.txt",
    "uniq {a,b}.txt",
    "uniq $files",
    'uniq "$@"',
    "uniq $(printf input)",
  ]) {
    assertNeedsAuthorization(command);
  }
});

test("uniq：管道中的已知写入只取决于对应命令段的操作数和展开", () => {
  for (const [command, expected] of [
    ["sort *.txt | uniq -f 1 -c", false],
    ["command uniq --group 'a*.txt'", false],
    ["sort input | command uniq - output", true],
    ["uniq input -c", true],
    ["uniq -f input output", true],
    ["LC_ALL=C command -p uniq *.txt", true],
  ] as const) {
    assert.equal(analyzeBashCommand(command).commands.some(hasKnownBashWriteOption), expected, command);
  }
});

test("uniq：相邻段授权不覆盖可能写出的命令，完整授权不越过 Plan", () => {
  const adjacent = { allow: [{ toolName: "Bash", ruleContent: "npm run test:*" }] };
  assert.equal(check("sort input | uniq -c && npm run test", "build", adjacent).decision, "allow");
  for (const prefix of ["uniq -c input output", "uniq - output", "uniq *.txt"]) {
    const command = `${prefix} && npm run test`;
    assert.equal(check(command, "build", adjacent).decision, "ask", command);
    const exact = { allow: [{ toolName: "Bash", ruleContent: command }] };
    assert.equal(check(command, "build", exact).decision, "allow", command);
    assert.equal(check(command, "plan", exact).decision, "deny", command);
  }
});
