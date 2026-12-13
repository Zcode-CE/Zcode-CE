// Modified by ZCode: 参考上游 runtime-memory-permission.test.ts，在 CE 的真实执行器上验证前台授权。
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  CoreErrorType,
  HookEventName,
  SessionEventType,
  createFileSystemError,
  createSessionId,
  type FileSystemPort,
  type PermissionBrokerRequest,
  type PermissionRuleset,
  type SessionEvent,
  type SessionStorePort,
} from "@zcode/contracts";
import { createInMemoryHookRunner } from "../src/hooks/index.js";
import { PermissionService } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor/impl.js";
import { editToolEntry } from "../src/tool/handlers/edit.js";
import { writeToolEntry } from "../src/tool/handlers/write.js";
import { ToolRegistryImpl } from "../src/tool/registry.js";

const workspace = resolve("/fixture-workspace");
const memoryRoot = resolve("/fixture-storage", "memory");
const index = join(memoryRoot, "MEMORY.md");
const note = join(memoryRoot, "notes.md");
const sessionId = createSessionId("foreground-memory");
const write = { id: "write", name: "Write", input: { file_path: index, content: "Notes" } };
const edit = {
  id: "edit",
  name: "Edit",
  input: { file_path: index, old_string: "Notes", new_string: "Project notes", replace_all: false },
};

function fixture(options: {
  mode?: "build" | "plan";
  answer: "allow" | "deny";
  updatedInput?: typeof write.input;
  projectRules?: PermissionRuleset;
}) {
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const hookInputs: unknown[] = [];
  const files = new Map<string, string>();
  const registry = new ToolRegistryImpl();
  registry.register(writeToolEntry);
  registry.register(editToolEntry);
  const fileSystemPort: Pick<FileSystemPort, "readTextFile" | "writeTextFile"> = {
    async readTextFile({ path }) {
      const content = files.get(path);
      if (content === undefined) throw createFileSystemError({ code: "not_found", message: path });
      const sizeBytes = Buffer.byteLength(content);
      return { path, content, encoding: "utf8", bytesRead: sizeBytes, sizeBytes, truncated: false };
    },
    async writeTextFile({ path, content }) {
      files.set(path, content);
      return { path, bytesWritten: Buffer.byteLength(content) };
    },
  };
  const executor = createToolExecutor({
    registry,
    sessionId,
    mode: options.mode,
    workingDirectory: workspace,
    getMemoryRoot: () => memoryRoot,
    fileSystemPort: fileSystemPort as FileSystemPort,
    permissionService: new PermissionService(),
    sessionStore: options.projectRules
      ? ({
          getSession: async () => ({ projectID: "fixture-project" }),
          getProjectPermission: async () => options.projectRules,
        } as unknown as SessionStorePort)
      : undefined,
    async emitEvent(event) {
      events.push(event);
    },
    hookRunner: options.updatedInput
      ? createInMemoryHookRunner({
          hooks: [
            {
              event: HookEventName.PermissionRequest,
              matcher: "Write",
              callback: (input) => {
                if (input.hookEventName !== HookEventName.PermissionRequest) return;
                hookInputs.push(input.toolInput);
                return {
                  hookSpecificOutput: {
                    hookEventName: input.hookEventName,
                    decision: { behavior: "allow", updatedInput: options.updatedInput },
                  },
                };
              },
            },
          ],
        })
      : undefined,
    permissionBroker: {
      async requestPermission(request, brokerOptions) {
        requests.push(request);
        if (options.updatedInput && requests.length === 1) {
          // 首次请求由 hook 应答；只允许第二次询问得到用户的决定。
          const signal = brokerOptions!.signal!;
          const { promise, reject } = Promise.withResolvers<never>();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          return promise;
        }
        return { decision: options.answer };
      },
    },
  });
  return { executor, requests, files, events, hookInputs };
}

for (const call of [write, edit]) {
  test(`Plan 拒绝 ${call.name} MEMORY.md，不询问也不执行`, async () => {
    const { executor, requests, files, events } = fixture({ mode: "plan", answer: "allow" });
    const result = await executor.execute(call);
    assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
    assert.deepEqual(requests, []);
    assert.deepEqual(events.map((event) => event.type), [SessionEventType.PermissionDenied]);
    assert.equal(files.has(index), false);
  });

  test(`默认 build 的 ${call.name} 在记忆目录外置时也须经审批`, async () => {
    const { executor, requests, files, events } = fixture({ answer: "deny" });
    if (call === edit) files.set(index, "Notes");
    const result = await executor.execute(call);
    assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].ruleId, "mode.build.sideEffect");
    assert.deepEqual(requests[0].input, call.input);
    assert.equal(files.get(index), call === edit ? "Notes" : undefined);
    assert.ok(!events.some((event) => event.type === SessionEventType.ToolCallStarted));
  });
}

test("build 批准后由 Write 写入记忆并记录来源会话", async () => {
  const { executor, requests, files } = fixture({ answer: "allow" });
  const content = "---\nname: Project notes\nmetadata:\n  type: project\n---\nNotes";
  const result = await executor.execute({ ...write, input: { file_path: note, content } });
  assert.equal(result.success, true, result.error?.message);
  assert.equal(requests.length, 1);
  assert.equal(
    files.get(note),
    content.replace(
      "  type: project",
      `  node_type: memory\n  type: project\n  originSessionId: ${sessionId}`,
    ),
  );
});

test("显式项目允许规则在 build 生效，但不能解除 Plan 的只读限制", async () => {
  const projectRules = { allow: [{ toolName: "Write", ruleContent: index }] };
  for (const mode of ["build", "plan"] as const) {
    const { executor, requests, files } = fixture({ mode, answer: "deny", projectRules });
    const result = await executor.execute(write);
    assert.deepEqual(requests, []);
    assert.equal(result.success, mode === "build", result.error?.message);
    assert.equal(files.get(index), mode === "build" ? write.input.content : undefined);
  }
});

const ordinaryWrite = { ...write, input: { file_path: "draft.md", content: "Draft" } };
for (const [filePath, answer] of [
  [index, "deny"],
  [note, "allow"],
  [join(memoryRoot, "skills", "guide.md"), "deny"],
] as const) {
  test(`hook 改写到 ${filePath} 后单独审批：${answer}`, async () => {
    const updatedInput = { file_path: filePath, content: "Updated note" };
    const { executor, requests, events, files, hookInputs } = fixture({ updatedInput, answer });
    const result = await executor.execute(ordinaryWrite);
    assert.deepEqual(hookInputs, [ordinaryWrite.input]);
    assert.equal(requests.length, 2);
    const [first, second] = requests;
    assert.notEqual(first.requestId, second.requestId);
    assert.deepEqual(second.input, updatedInput);
    assert.equal(second.suggestedPermissionUpdates?.[0].rules[0].ruleContent, filePath);
    const prompts = events.filter((event) => event.type === SessionEventType.PermissionRequested);
    assert.equal(prompts.length, 2);
    assert.partialDeepStrictEqual(prompts[1].payload, {
      requestId: second.requestId,
      input: updatedInput,
    });
    const decisions = events.filter((event) => event.type === SessionEventType.PermissionResolved);
    assert.equal(decisions.length, 2);
    assert.partialDeepStrictEqual(decisions[0].payload, {
      requestId: first.requestId,
      decision: "modify",
    });
    assert.ok(events.indexOf(decisions[0]) < events.indexOf(prompts[1]));
    assert.partialDeepStrictEqual(decisions[1].payload, {
      requestId: second.requestId,
      decision: answer,
    });
    assert.equal(result.success, answer === "allow", result.error?.message);
    assert.equal(files.get(filePath), answer === "allow" ? updatedInput.content : undefined);
    assert.equal(files.has(join(workspace, "draft.md")), false);
  });
}

test("hook 改写普通文件时只在项目要求询问时重新审批", async () => {
  const updatedInput = { file_path: "other.md", content: "Updated note" };
  const path = join(workspace, updatedInput.file_path);
  for (const ask of [false, true]) {
    const { executor, requests, files } = fixture({
      updatedInput,
      answer: "deny",
      projectRules: ask
        ? { ask: [{ toolName: "Write", ruleContent: updatedInput.file_path }] }
        : undefined,
    });
    const result = await executor.execute(ordinaryWrite);
    assert.equal(result.success, !ask, result.error?.message);
    assert.equal(requests.length, ask ? 2 : 1);
    assert.equal(files.get(path), ask ? undefined : updatedInput.content);
  }
});

test("hook 改写后仍以项目拒绝规则为准，不发第二次审批", async () => {
  const { executor, requests, files } = fixture({
    updatedInput: write.input,
    answer: "allow",
    projectRules: { deny: [{ toolName: "Write", ruleContent: index }] },
  });
  const result = await executor.execute(ordinaryWrite);
  assert.equal(result.error?.type, CoreErrorType.PermissionDenied);
  assert.equal(requests.length, 1);
  assert.equal(files.size, 0);
});
