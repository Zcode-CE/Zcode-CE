import type { BashCommandInvocation } from "./bash-command-parser.js";
import {
  READONLY_ALLOW_ANY_ARG_COMMANDS,
  READONLY_COMMAND_POLICIES,
  READONLY_MULTIWORD_COMMAND_POLICIES,
} from "./bash-readonly-policy-commands.js";
import { isSedInPlaceOption } from "./bash-readonly-policy-callbacks.js";
import {
  evaluateDirectReadonlyArgv,
  isFindWriteOption,
} from "./bash-readonly-policy-argv-direct.js";
import { isArgvAllowedByPolicy } from "./bash-readonly-policy-argv-flags.js";
import { OPTION_PATTERN, UNIQ_SAFE_FLAGS } from "./bash-readonly-policy-flags.js";
import {
  hasDangerousGitGlobalOption,
  isGitReadOnlyCommand,
} from "./bash-readonly-policy-argv-git.js";
import {
  areEnvAssignmentsAllowed,
  areRedirectsAllowed,
  isUnsafeWindowsUncPath,
  stripSafeCommandWrappers,
} from "./bash-readonly-policy-argv-io.js";
import type { BashReadonlyCommandPolicy } from "./bash-readonly-policy-types.js";

export function evaluateBashReadonlyPolicy(
  commandPart: BashCommandInvocation,
): boolean | undefined {
  if (!areEnvAssignmentsAllowed(commandPart)) return false;
  if (!areRedirectsAllowed(commandPart)) return false;

  const argv = stripSafeCommandWrappers(commandPart.argv);
  if (argv.length === 0) return false;
  if (argv.some(isUnsafeWindowsUncPath)) return false;
  if (argvHasKnownWriteOption(commandPart, argv)) return false;
  if (argv[0] === "git") return isGitReadOnlyCommand(argv);

  const directArgvResult = evaluateDirectReadonlyArgv(argv);
  if (directArgvResult !== undefined) return directArgvResult;

  const prefixPolicyResult = evaluateReadonlyPrefixPolicy(argv, commandPart.commandText);
  if (prefixPolicyResult !== undefined) return prefixPolicyResult;

  if (READONLY_ALLOW_ANY_ARG_COMMANDS.has(argv[0] ?? "")) return true;
  if (process.platform === "win32" && argv[0] === "xargs") return undefined;

  const policy = READONLY_COMMAND_POLICIES.get(argv[0] ?? "");
  if (!policy) return undefined;
  if (argv[0] === "cd" && argv.length > 2) return false;
  if (policy.additionalCommandIsDangerousCallback?.(commandPart.commandText, argv.slice(1)))
    return false;
  if (!isArgvAllowedByPolicy(argv, policy, argv[0] ?? "")) return false;
  if (policy.regex && !policy.regex.test(commandPart.commandText)) return false;
  return true;
}

export function hasKnownBashWriteOption(commandPart: BashCommandInvocation): boolean {
  return argvHasKnownWriteOption(commandPart, stripSafeCommandWrappers(commandPart.argv));
}

function argvHasKnownWriteOption(commandPart: BashCommandInvocation, argv: readonly string[]): boolean {
  const commandName = argv[0];
  if (commandName === "uniq") return uniqHasOutputRisk(commandPart, argv);
  if (commandName === "sed") return argv.some(isSedInPlaceOption);
  if (commandName === "find") return argv.some(isFindWriteOption);
  if (commandName === "tree") return treeArgvHasOutputOption(argv);
  if (commandName === "git") return hasDangerousGitGlobalOption(argv);
  return false;
}

// Modified by ZCode: 按上游 82a618d4 收紧 uniq [INPUT [OUTPUT]]。
// 第二个操作数会创建或覆盖文件；未引用的 glob 在执行时可能从一个词变成多个操作数。
function uniqHasOutputRisk(commandPart: BashCommandInvocation, argv: readonly string[]): boolean {
  if (commandPart.hasDynamicWords || commandPart.words.some((word) => word.hasUnquotedGlob))
    return true;

  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index]!;
    if (word === "--") return index + 2 < argv.length;
    // BSD 在输入后停止解析选项，GNU 可能重排；两者都不能放过 `uniq input -c` 这样的尾参。
    if (word === "-" || !word.startsWith("-"))
      return index + 1 < argv.length || /^\+\d+$/.test(word);
    if (!OPTION_PATTERN.test(word) || (!word.startsWith("--") && word.includes("="))) return true;
    // 与通用选项校验共用参数类型；只有独立的数字选项才消耗下一个词。
    if (UNIQ_SAFE_FLAGS[word] === "number") {
      if (!/^\d+$/.test(argv[index + 1] ?? "")) return true;
      index += 1;
    }
  }
  return false;
}

function evaluateReadonlyPrefixPolicy(
  argv: readonly string[],
  commandText: string,
): boolean | undefined {
  for (const [commandPrefix, policy] of sortedReadOnlyMultiwordPolicies()) {
    const prefixWords = commandPrefix.split(" ");
    if (!prefixWords.every((word, index) => argv[index] === word)) continue;
    const args = argv.slice(prefixWords.length);
    if (argsContainUnsafeSafeFlagText(args)) return false;
    if (policy.additionalCommandIsDangerousCallback?.(commandPrefix, args)) return false;
    if (!isArgvAllowedByPolicy(argv, policy, argv[0] ?? "", prefixWords.length)) return false;
    if (policy.regex && !policy.regex.test(commandText)) return false;
    return true;
  }
  return undefined;
}

let readOnlyMultiwordPoliciesByLength: Array<[string, BashReadonlyCommandPolicy]> | undefined;

function sortedReadOnlyMultiwordPolicies(): Array<[string, BashReadonlyCommandPolicy]> {
  readOnlyMultiwordPoliciesByLength ??= [...READONLY_MULTIWORD_COMMAND_POLICIES.entries()].sort(
    (left, right) => {
      return right[0].split(" ").length - left[0].split(" ").length;
    },
  );
  return readOnlyMultiwordPoliciesByLength;
}

function argsContainUnsafeSafeFlagText(args: readonly string[]): boolean {
  return args.some(
    (arg) => arg.includes("$") || (arg.includes("{") && (arg.includes(",") || arg.includes(".."))),
  );
}

function treeArgvHasOutputOption(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    if (!word) continue;
    if (word === "--") return false;
    if (word === "-o" || word === "--output" || word.startsWith("--output=")) return true;
    if (word.startsWith("-") && !word.startsWith("--") && word.slice(1).includes("o")) return true;
  }
  return false;
}
