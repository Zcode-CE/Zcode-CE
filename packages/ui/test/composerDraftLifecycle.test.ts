import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { $createParagraphNode, $createTextNode, $getRoot, createEditor } from "lexical";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useZCodeSessionStore } from "../src/store/zcodeSessionStore.js";
import {
  useDraftConfigControl,
  type DraftConfigControl,
} from "../src/v4/composer/useDraftConfigControl.js";
import { clearPersistedComposerDraft } from "../src/lib/chatComposerDraftStorage.js";
import { captureComposerContent } from "../src/v4/composer/composerEditorContent.js";
import {
  captureV4ComposerSubmission,
  clearV4ComposerDraft,
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT as root,
} from "../src/v4/composer/composerDraftStore.js";
import { requestV4ComposerDraftWorkspaceTransfer } from "../src/v4/composer/composerDraftWorkspaceTransfer.js";
import { seedImportedSessionDraft } from "../src/v4/composer/newTaskDraft.js";

const path = "/same";
const a = "remote-a";
const b = "remote-b";
const config = {
  mode: "build",
  planEnabled: true,
  modelSelection: { providerId: "p", modelId: "m", options: { reasoningLevel: "high" } },
} as const;
const mention = {
  category: "plugins",
  id: "plugin:test@local",
  value: "test@local",
  label: "test",
  markdown: "[@test](plugin://test@local)",
} as const;
const text = `${mention.markdown} 后续内容 `;

function installStorage(t: test.TestContext) {
  const data = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  function reopen() {
    const localStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage, HTMLIFrameElement: class {} },
    });
  }
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  reopen();
  return { data, reopen };
}

test("快速切换前的真实 Lexical 更新能恢复 mention 和尾空格，不把附件写进草稿", async (t) => {
  // 静态导入会在 Node 绑定图片解析钩子之前加载 Mention 组件的 PNG 图标。
  const assets = registerHooks({
    load(url, context, next) {
      return /\.(png|svg)$/.test(url)
        ? { format: "module", source: `export default ${JSON.stringify(url)}`, shortCircuit: true }
        : next(url, context);
    },
  });
  t.after(() => assets.deregister());
  const { $createPromptMentionNode, PromptMentionNode } =
    await import("../src/mentions/nodes/PromptMentionNode.js");
  const { $getPromptMarkdown } = await import("../src/mentions/promptSerialization.js");
  const { data, reopen } = installStorage(t);
  const editor = createEditor({ nodes: [PromptMentionNode] });
  editor.registerUpdateListener(({ editorState }) => {
    const markdown = editorState.read(() => $getPromptMarkdown());
    const content = captureComposerContent(markdown, editorState);
    const draft = { ...content, ...config, attachments: [{ localPath: "never-persist.pdf" }] };
    persistV4ComposerDraft(path, ` ${a} `, "s", draft);
  });
  editor.update(
    () => {
      $getRoot().append(
        $createParagraphNode().append(
          $createPromptMentionNode(mention),
          $createTextNode(" 后续内容 "),
        ),
      );
    },
    { discrete: true },
  );
  persistV4ComposerDraft(path, b, "s", { text: "另一个身份" });
  persistV4ComposerDraft(path, undefined, "s", { text: "本地" });
  reopen();
  const draft = readV4ComposerDraft(path, a, "s")!;
  assert.equal(draft.text, text);
  assert.deepEqual(draft.modelSelection, config.modelSelection);
  const restored = createEditor({ nodes: [PromptMentionNode] });
  const state = restored.parseEditorState(draft.editorStateJson!);
  assert.equal(
    state.read(() => $getPromptMarkdown()),
    text,
  );
  assert.equal(
    state.read(() => $getRoot().getFirstDescendant()?.getType()),
    "prompt-mention",
  );
  assert.equal(readV4ComposerDraft(path, b, "s")?.text, "另一个身份");
  assert.equal(readV4ComposerDraft(path, "  ", "s")?.text, "本地");
  assert.doesNotMatch([...data.values()].join(""), /never-persist|attachments/);
});

test("React 草稿 owner 切换身份后返回、连续新建、切模型与首发接纳只影响当前周期", async (t) => {
  installStorage(t);
  const initialStore = useZCodeSessionStore.getState();
  const actFlag = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  // 组件没有 DOM 输出，React 只需要根容器作为事件目标；保留真实挂载、effect 与卸载顺序。
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: Object.assign(new EventTarget(), { defaultView: window }),
  });
  const mount = createRoot(container as unknown as HTMLElement);
  let current!: DraftConfigControl;
  function Probe(props: { workspaceIdentity: string; sessionId: string | null }) {
    current = useDraftConfigControl({
      workspacePath: path,
      ...props,
      sessionConfig: props.sessionId ? { mode: "yolo" } : null,
      modelSelectionService: null,
      agentStartupAllowed: false,
    });
    return null;
  }
  async function open(workspaceIdentity: string, sessionId: string | null) {
    await act(async () => {
      const probe = createElement(Probe, { workspaceIdentity, sessionId });
      const tabs = createElement(TabStoreProvider, { children: probe });
      const platform = createElement(PlatformProvider, { platform: {} as never, children: tabs });
      mount.render(createElement(ServiceProvider, { services: {} as never, children: platform }));
    });
  }
  try {
    await open(a, "s");
    await act(() => current.updateComposerContent({ text: "第一稿" }));
    const first = current;
    const stale = current.captureComposerSubmission();
    await open(b, "s");
    await act(() => current.updateComposerContent({ text: "另一台" }));
    await open(a, "s");
    assert.equal(current.composerDraft.text, "第一稿");
    await act(() => {
      current.updateComposerContent({ text: "第二稿" });
      first.updateComposerContent({ text: "旧编辑器回调" });
      stale();
    });
    assert.equal(current.composerDraft.text, "第二稿");
    assert.equal(readV4ComposerDraft(path, a, "s")?.text, "第二稿");
    assert.equal(readV4ComposerDraft(path, b, "s")?.text, "另一台");

    await open(a, null);
    await act(() => {
      current.handleDraftSelectModel("p", "m");
      current.updateComposerContent({ text: "首发" });
    });
    const accept = current.captureComposerSubmission();
    const acceptModel = current.captureAcceptedModelSelection({ providerId: "p", modelId: "m" });
    await act(() => {
      current.handleDraftSelectModel("p", "new");
      current.updateComposerContent({ text, mention });
      acceptModel();
      accept("created");
    });
    await open(a, "created");
    assert.equal(current.composerDraft.text, text);
    assert.deepEqual(current.composerDraft.mention, mention);
    assert.equal(current.composerDraft.modelSelection?.modelId, "new");
    assert.equal(readV4ComposerDraft(path, a, root), null);

    await open(a, null);
    await act(() => current.updateComposerContent({ text: "草稿" }));
    const previousRoot = current;
    const acceptPreviousRoot = current.captureComposerSubmission();
    await act(() => useZCodeSessionStore.getState().startDraft(path, undefined, a));
    await act(() => {
      current.updateComposerContent({ text: "又一份草稿" });
      previousRoot.updateComposerContent({ text: "迟到的写入" });
      acceptPreviousRoot("old-session");
    });
    assert.equal(current.composerDraft.text, "又一份草稿");
    assert.equal(readV4ComposerDraft(path, a, root)?.text, "又一份草稿");
    assert.equal(readV4ComposerDraft(path, a, "old-session"), null);
  } finally {
    await act(() => mount.unmount());
    useZCodeSessionStore.setState(initialStore, true);
    if (actFlag) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actFlag);
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  }
});

test("首发接纳只移交当前编辑周期；后续文字、模式和模型一起恢复，迟到的重复回执不动新任务", (t) => {
  const { reopen } = installStorage(t);
  persistV4ComposerDraft(path, a, root, { text: "首发", ...config });
  const accept = captureV4ComposerSubmission(path, a, root);
  persistV4ComposerDraft(path, a, root, { text, mention, ...config, mode: "yolo" });
  accept("created", { text, mention });
  persistV4ComposerDraft(path, a, root, { text: "新任务" });
  accept("created");
  reopen();
  const created = readV4ComposerDraft(path, a, "created")!;
  assert.equal(created.text, text);
  assert.deepEqual(created.mention, mention);
  assert.equal(created.mode, "yolo");
  assert.equal(created.planEnabled, true);
  assert.deepEqual(created.modelSelection, config.modelSelection);
  assert.equal(readV4ComposerDraft(path, a, root)?.text, "新任务");
});

test("失败或等待时重启保留原稿；换模型不重复发送旧正文，旧 ACK 不清除同毫秒内删后重输的内容", (t) => {
  const { reopen } = installStorage(t);
  t.mock.method(Date, "now", () => 10);
  const original = { text, mention, ...config };
  persistV4ComposerDraft(path, a, "s", original);
  const accept = captureV4ComposerSubmission(path, a, "s");
  reopen();
  assert.equal(readV4ComposerDraft(path, a, "s")?.text, text);
  const nextModel = { ...config.modelSelection, modelId: "new" };
  persistV4ComposerDraft(path, a, "s", { ...original, modelSelection: nextModel }, "config");
  accept();
  const cleared = readV4ComposerDraft(path, a, "s")!;
  assert.equal(cleared.text, "");
  assert.equal(cleared.mention, undefined);
  assert.deepEqual(cleared.modelSelection, nextModel);
  persistV4ComposerDraft(path, a, "s", original);
  const late = captureV4ComposerSubmission(path, a, "s");
  persistV4ComposerDraft(path, a, "s", { text: "", ...config });
  persistV4ComposerDraft(path, a, "s", original);
  late();
  assert.equal(readV4ComposerDraft(path, a, "s")?.text, text);
});

test("等待首发期间另一面板更新新任务，迟到的模型与提交回执不能回填旧正文或迁走新稿", (t) => {
  installStorage(t);
  const old = { text: "第一面板", ...config };
  persistV4ComposerDraft(path, a, root, old);
  const accept = captureV4ComposerSubmission(path, a, root);
  persistV4ComposerDraft(path, a, root, { text, mention, ...config }, "edit");
  persistV4ComposerDraft(path, a, root, { ...old, mode: "yolo" }, "config");
  accept("created", old);
  const latest = readV4ComposerDraft(path, a, root)!;
  assert.equal(latest.text, text);
  assert.deepEqual(latest.mention, mention);
  assert.equal(readV4ComposerDraft(path, a, "created"), null);
});

test("抢占清屏后重新粘贴相同文字仍是新输入，旧 ACK 不清空", (t) => {
  installStorage(t);
  const prompt = { text: "再执行一次", ...config };
  persistV4ComposerDraft(path, a, "s", prompt);
  const accepted = captureV4ComposerSubmission(path, a, "s");
  persistV4ComposerDraft(path, a, "s", prompt, "edit");
  accepted();
  assert.equal(readV4ComposerDraft(path, a, "s")?.text, prompt.text);
});

test("明确切换执行目录只交接源身份的新任务；普通切换和目标已有文字时都不覆盖", (t) => {
  const { reopen } = installStorage(t);
  persistV4ComposerDraft(path, a, root, { text: "无关任务" });
  persistV4ComposerDraft(path, b, root, { text, mention, ...config });
  const transition = {
    sourceWorkspacePath: path,
    sourceWorkspaceIdentity: b,
    targetWorkspacePath: "/conversation",
  };
  requestV4ComposerDraftWorkspaceTransfer(transition);
  reopen();
  const target = readV4ComposerDraft("/conversation", undefined, root)!;
  assert.equal(target.text, text);
  assert.deepEqual(target.mention, mention);
  assert.deepEqual(target.modelSelection, config.modelSelection);
  requestV4ComposerDraftWorkspaceTransfer({ ...transition, sourceWorkspaceIdentity: a });
  assert.equal(readV4ComposerDraft("/conversation", undefined, root)?.text, text);
  assert.equal(readV4ComposerDraft(path, a, root)?.text, "无关任务");
});

test("Root 预填保留配置，分享仅继承配置；归档清旧键不删正文，永久删除不被迟到的提交重新建档", (t) => {
  installStorage(t);
  persistV4ComposerDraft(path, a, root, { text: "旧正文", editorStateJson: "旧编辑器", ...config });
  persistV4ComposerDraft(path, a, root, { text, mention });
  const prefill = readV4ComposerDraft(path, a, root)!;
  assert.equal(prefill.editorStateJson, undefined);
  assert.deepEqual(prefill.mention, mention);
  assert.deepEqual(prefill.modelSelection, config.modelSelection);
  seedImportedSessionDraft({
    workspacePath: path,
    workspaceIdentity: a,
    sessionId: "s",
    reused: false,
  });
  const imported = readV4ComposerDraft(path, a, "s")!;
  assert.equal(imported.text, "");
  assert.deepEqual(imported.modelSelection, config.modelSelection);
  persistV4ComposerDraft(path, a, "s", { ...imported, text: "未提交" });
  const accept = captureV4ComposerSubmission(path, a, "s");
  clearPersistedComposerDraft(path, "s", a);
  assert.equal(readV4ComposerDraft(path, a, "s")?.text, "未提交");
  clearV4ComposerDraft(path, a, "s");
  accept();
  assert.equal(readV4ComposerDraft(path, a, "s"), null);
  assert.equal(readV4ComposerDraft(path, a, root)?.text, text);
});
