import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Emitter } from "@zcode/rpc";
import type { ModelSelectionView } from "@zcode/provider";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE } from "../src/zcode-agent/zcodeAgent.js";

const readyView: ModelSelectionView = {
  revision: 1,
  providers: [
    {
      providerId: "zai-start-plan",
      providerName: "Z.ai Start Plan",
      templateId: "zai-start-plan",
      config: {},
      models: [{ modelId: "glm-5", config: {} }],
    },
  ],
};

// 真实进程和 stdio，夹具只应答工作区偏好和订阅，不启动模型。
const FAKE_AGENT = fileURLToPath(
  new URL("./support/fakeProviderRuntimeHeadersAgent.mjs", import.meta.url),
);

interface Record_ {
  kind: string;
  params?: { additionalDirectories?: string[] };
}

async function readRecords(outPath: string): Promise<Record_[]> {
  const raw = await readFile(outPath, "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record_);
}

async function withService(
  t: TestContext,
  resolveWorkspaceAdditionalDirectories: (
    workspaceKey: string,
  ) => Promise<readonly string[] | undefined>,
  run: (harness: {
    service: ReturnType<typeof createZCodeAgentService>;
    workspacePath: string;
    outPath: string;
  }) => Promise<void>,
  options?: Pick<
    NonNullable<Parameters<typeof createZCodeAgentService>[0]>,
    "resolveDynamicWorkflowClientConfig" | "modelSelectionReadinessSource"
  >,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-cold-resume-dirs-"));
  const workspacePath = join(dir, "workspace");
  await mkdir(workspacePath, { recursive: true });
  const outPath = join(dir, "agent-records.jsonl");
  const service = createZCodeAgentService({
    commandResolver: () => ({
      command: process.execPath,
      args: [FAKE_AGENT],
      cwd: dir,
      env: {
        ZCODE_WORKSPACE_PATH: dir,
        ZCODE_WORKSPACE_IDENTITY: "stale",
        FAKE_AGENT_OUT: outPath,
        FAKE_AGENT_WORKSPACE: workspacePath,
        FAKE_AGENT_SESSION_ID: "session-cold-resume",
      },
    }),
    modelSelectionReadinessSource: { getView: async () => readyView },
    accountRequestAuthService: {
      resolveAccessCurrent: async () => null,
      assertCurrent: async () => undefined,
      resolveCurrent: async () => ({ apiKey: "acct-jwt" }),
    },
    resolveWorkspaceAdditionalDirectories,
    ...options,
  });
  t.after(async () => {
    try {
      await service.disposeAllAndWait();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  await run({ service, workspacePath, outPath });
}

test("订阅参数带上该工作区的附加目录", async (t) => {
  await withService(
    t,
    async (workspaceKey) =>
      workspaceKey.endsWith("/workspace") ? ["/work/extra", "/work/lib"] : undefined,
    async ({ service, workspacePath, outPath }) => {
      await service.subscribeConversationV4({
        workspacePath,
        sessionId: "session-cold-resume",
      });
      const records = await readRecords(outPath);
      const subscribe = records.find((entry) => entry.kind === "v4-subscribe");
      assert.deepEqual(subscribe?.params?.additionalDirectories, ["/work/extra", "/work/lib"]);
      assert.deepEqual(
        records.find((item) => item.kind === "workspace"),
        {
          kind: "workspace",
          workspacePath,
        },
      );
    },
  );
});

test("自定义启动目录不改变远端会话的项目和身份", async (t) => {
  await withService(
    t,
    async () => undefined,
    async ({ service, workspacePath, outPath }) => {
      const workspaceIdentity = "remote:docker:qa:/project";
      await service.subscribeConversationV4({
        workspacePath,
        workspaceIdentity,
        sessionId: "session-cold-resume",
      });
      assert.deepEqual(
        (await readRecords(outPath)).find((item) => item.kind === "workspace"),
        {
          kind: "workspace",
          workspacePath,
          workspaceIdentity,
        },
      );
    },
  );
});

test("provider 抛错时仍能恢复，且不写 additionalDirectories", async (t) => {
  await withService(
    t,
    async () => {
      throw new Error("settings unreadable");
    },
    async ({ service, workspacePath, outPath }) => {
      await service.subscribeConversationV4({
        workspacePath,
        sessionId: "session-cold-resume",
      });
      const records = await readRecords(outPath);
      const subscribe = records.find((entry) => entry.kind === "v4-subscribe");
      assert.ok(subscribe?.params, "恢复到订阅这一步失败");
      assert.equal(subscribe.params.additionalDirectories, undefined);
    },
  );
});

test("存储预热后被动订阅先接入：本代偏好先于订阅送达，换代后重新送达", async (t) => {
  await withService(
    t,
    async () => undefined,
    async ({ service, workspacePath, outPath }) => {
      const target = { workspacePath, runtimePolicy: "existing-only" as const };
      await assert.rejects(service.subscribeSessionsIndexV4(target), {
        code: ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
      });
      await service.syncAppRuntimePreferences({
        askUserQuestionAutoResolutionEnabled: false,
        modelIoFullRetentionEnabled: true,
      });
      await service.prepareStorage(target);
      await service.getWorkspaceRuntimeIdentity(target);
      const first = await service.subscribeSessionsIndexV4(target);
      assert.equal((await service.initialize(target)).available, true);
      await service.disposeWorkspace(target);
      await assert.rejects(
        service.resyncSessionsIndexV4({
          ...target,
          subscriptionId: first.ack.subscriptionId,
          base: null,
        }),
        /fault\.subscription\.notOwned/,
      );
      await service.subscribeConversationV4({ workspacePath, sessionId: "next" });
      const records = await readRecords(outPath);
      assert.deepEqual(
        records.filter(({ kind }) => kind !== "workspace").map(({ kind }) => kind),
        ["auto-off", "retain-all", "v4-subscribe", "auto-off", "retain-all", "v4-subscribe"],
      );
    },
  );
});

test("等待工具策略时回收工作区，后到的读请求不能绕过就绪等待", async (t) => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<undefined>();
  await withService(
    t,
    async () => undefined,
    async ({ service, workspacePath }) => {
      const first = service.initialize({ workspacePath });
      await started.promise;
      const observer = assert.rejects(
        service.subscribeWorkspaceConfigV4({ workspacePath, runtimePolicy: "existing-only" }),
        { code: ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE },
      );
      try {
        await service.disposeWorkspace({ workspacePath });
      } finally {
        gate.resolve(undefined);
      }
      assert.equal((await first).available, false);
      await observer;
      assert.equal((await service.initialize({ workspacePath })).available, true);
    },
    {
      resolveDynamicWorkflowClientConfig: () => {
        started.resolve();
        return gate.promise;
      },
    },
  );
});

test("同一工作区并发启动：晚返回的就绪读取不把已成功的启动判作回收", async (t) => {
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  await withService(
    t,
    async () => undefined,
    async ({ service, workspacePath }) => {
      const first = service.initialize({ workspacePath });
      const second = service.initialize({ workspacePath });
      try {
        assert.equal((await first).available, true);
      } finally {
        gate.resolve();
      }
      assert.equal((await second).available, true);
    },
    {
      modelSelectionReadinessSource: {
        async getView() {
          if (++reads > 1) await gate.promise;
          return readyView;
        },
      },
    },
  );
});

test("读取旧快照期间供应商就绪：只唤醒仍在等待的工作区", async (t) => {
  const change = new Emitter<ModelSelectionView>();
  t.after(() => change.dispose());
  const old = Promise.withResolvers<ModelSelectionView>();
  let view = old.promise;
  await withService(
    t,
    async () => undefined,
    async ({ service, workspacePath }) => {
      const kept = { workspacePath };
      const closed = { workspacePath, workspaceIdentity: "remote:docker:qa:/project" };
      const available = Promise.withResolvers<string>();
      const active: string[] = [];
      const subscription = service.onAgentRuntimeLifecycle((event) => {
        if (event.state !== "available") return;
        active.push(event.workspaceKey);
        available.resolve(event.workspaceKey);
      });
      t.after(() => subscription.dispose());
      const a = service.initialize(kept);
      const b = service.initialize(closed);
      view = Promise.resolve(readyView);
      change.fire(readyView);
      await service.disposeWorkspace(closed);
      old.resolve({ revision: 0, providers: [] });
      assert.equal((await a).available, false);
      assert.equal((await b).available, false);
      assert.equal(await available.promise, workspacePath);
      await service.prepareStorage(kept);
      await assert.rejects(service.getWorkspaceRuntimeIdentity(closed), {
        code: ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
      });
      assert.deepEqual(active, [workspacePath]);
    },
    { modelSelectionReadinessSource: { getView: () => view, onDidChange: change.event } },
  );
});
