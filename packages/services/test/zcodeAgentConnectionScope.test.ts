import assert from "node:assert/strict";
import test from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  V4_WIRE_PROTOCOL_VERSION,
  conversationTopic,
  workspaceConfigTopic,
  type RoutedTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentRuntimeLifecycleEvent,
} from "../src/zcode-agent/zcodeAgent.js";
import {
  createZCodeAgentConnectionScope,
  readTrustedZCodeAgentV4UnsubscribeRoute,
} from "../src/zcode-agent/zcodeAgentConnectionScope.js";

const workspace = { workspacePath: "/same", workspaceIdentity: "remote-a" };
type SubscribeReply = { ack: { subscriptionId: string } };
const ack = (subscriptionId: string): SubscribeReply => ({ ack: { subscriptionId } });

function runtimeSource() {
  let listening = false;
  const events = new Emitter<ZCodeAgentRuntimeLifecycleEvent>({
    onWillAddFirstListener: () => (listening = true),
    onDidRemoveLastListener: () => (listening = false),
  });
  return {
    event: events.event,
    listening: () => listening,
    fire(state: "available" | "unavailable", generation: number, workspaceKey = "remote-a") {
      events.fire({
        workspacePath: workspace.workspacePath,
        workspaceIdentity: workspaceKey,
        workspaceKey,
        state,
        runtimeIdentity: { workspaceKey, generation, identity: `${workspaceKey}:${generation}` },
      });
    },
  };
}

async function openWeb(base: object) {
  const scope = createZCodeAgentConnectionScope(base as IZCodeAgentService, {
    connectionId: "web",
    clientMode: "web-remote-replayable",
  });
  const { protocolVersion } = await scope.service.helloConversationV4();
  await scope.service.initializeConversationV4({
    kind: "clientHello",
    protocolVersion,
    clientId: "browser",
    appVersion: "1",
  });
  return scope;
}

test("已重启过的工作区：连接关闭后同代 ACK 只向原连接反退订，不启动运行时", async () => {
  const runtime = runtimeSource();
  const reply = Promise.withResolvers<SubscribeReply>();
  const removed: ZCodeAgentConversationUnsubscribeParams[] = [];
  const scope = await openWeb({
    onAgentRuntimeLifecycle: runtime.event,
    subscribeWorkspaceConfigV4: () => reply.promise,
    async unsubscribeWorkspaceConfigV4(params: ZCodeAgentConversationUnsubscribeParams) {
      removed.push(params);
    },
  });
  runtime.fire("unavailable", 1);
  runtime.fire("available", 2);
  const request = scope.service.subscribeWorkspaceConfigV4(workspace);
  await scope.dispose();
  runtime.fire("unavailable", 2, "remote-b");
  reply.resolve(ack("config"));
  await assert.rejects(request, /fault\.connection\.closed/);
  assert.equal(removed.length, 1);
  assert.equal(removed[0]!.runtimePolicy, "existing-only");
  assert.equal(removed[0]!.workspaceIdentity, workspace.workspaceIdentity);
  assert.equal(removed[0]!.subscriptionId, "config");
  assert.deepEqual(readTrustedZCodeAgentV4UnsubscribeRoute(removed[0]), {
    topic: workspaceConfigTopic(workspace.workspaceIdentity),
    connectionId: "web",
  });
  assert.equal(runtime.listening(), false);
});

test("连接先关、运行时随后换代，旧 ACK 不能退订新运行时的同名订阅", async () => {
  const runtime = runtimeSource();
  const reply = Promise.withResolvers<SubscribeReply>();
  const removed: string[] = [];
  const scope = await openWeb({
    onAgentRuntimeLifecycle: runtime.event,
    subscribeConversationV4: () => reply.promise,
    async unsubscribeConversationV4(params: ZCodeAgentConversationUnsubscribeParams) {
      removed.push(params.subscriptionId);
    },
  });
  const request = scope.service.subscribeConversationV4({ ...workspace, sessionId: "session" });
  await scope.dispose();
  runtime.fire("unavailable", 1);
  runtime.fire("available", 2);
  reply.resolve(ack("reused"));
  await assert.rejects(request, /fault\.subscription\.runtimeRestarted/);
  assert.deepEqual(removed, []);
  assert.equal(runtime.listening(), false);
});

test("关闭后同 topic 的请求逐个失败，最后一个失败才释放失效监听", async () => {
  const runtime = runtimeSource();
  const first = Promise.withResolvers<never>();
  const second = Promise.withResolvers<never>();
  const replies = [first, second];
  const scope = await openWeb({
    onAgentRuntimeLifecycle: runtime.event,
    subscribeSessionsIndexV4: () => replies.shift()!.promise,
  });
  const a = scope.service.subscribeSessionsIndexV4(workspace);
  const b = scope.service.subscribeSessionsIndexV4(workspace);
  await scope.dispose();
  first.reject(new Error("first failure"));
  await assert.rejects(a, /first failure/);
  assert.equal(runtime.listening(), true);
  second.reject(new Error("second failure"));
  await assert.rejects(b, /second failure/);
  assert.equal(runtime.listening(), false);
});

test("同 topic 并发 ACK 只释放自己的早帧；新订阅替换后旧流不得穿透", async () => {
  const frames = new Emitter<RoutedTopicWireCandidate>();
  const first = Promise.withResolvers<SubscribeReply>();
  const second = Promise.withResolvers<SubscribeReply>();
  const replies = [first, second];
  const params = { ...workspace, sessionId: "session" };
  const received: string[] = [];
  const cleanup: string[] = [];
  const scope = await openWeb({
    onDynamicConversationFrame: () => frames.event,
    subscribeConversationV4: () => replies.shift()!.promise,
    async unsubscribeConversationV4(request: ZCodeAgentConversationUnsubscribeParams) {
      cleanup.push(`unsubscribe:${request.subscriptionId}`);
    },
    async setConnectionFlowStateV4({ state }: { state: string }) {
      cleanup.push(state);
    },
  });
  function emit(subscriptionId: string) {
    frames.fire({
      wireVersion: V4_WIRE_PROTOCOL_VERSION,
      kind: "complete",
      logicalFrameId: subscriptionId,
      logicalFrameOrdinal: 1,
      topic: conversationTopic(params.sessionId),
      subscriptionId,
    });
  }
  scope.service.onDynamicConversationFrame(workspace)((frame) =>
    received.push(frame.subscriptionId),
  );
  const a = scope.service.subscribeConversationV4(params);
  const b = scope.service.subscribeConversationV4(params);
  emit("b");
  emit("a");
  assert.deepEqual(received, []);
  first.resolve(ack("a"));
  await a;
  assert.deepEqual(received, ["a"]);
  second.resolve(ack("b"));
  await b;
  emit("a");
  emit("b");
  await scope.dispose();
  assert.deepEqual(received, ["a", "b", "b"]);
  assert.deepEqual(cleanup, ["closed", "unsubscribe:b"]);
});
