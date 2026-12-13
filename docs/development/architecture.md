# 架构与模块边界

模块边界由 `architecture-policy.yaml` 声明。`pnpm architecture:check` 检查受管模块；跨包导出还要核对各包 `package.json` 的 `exports`。

## 仓库结构

```
apps/zcode-cli/          Agent CLI 与运行时（包由根 pnpm-workspace.yaml 收录，共用根 lockfile）
  packages/              adapters / bootstrap / cli / contracts / core / i18n / tui …
  packages/*-plugin/     内置插件源码；按运行时定义与实际随包资源确定可用项
  packages/node-repl-host/ Browser Use 与 Computer Use 共用的执行宿主
  packages/bundled-skills/ 内置技能包（非插件：无 plugin.json，运行时原地发现为
                         source:"bundled" / scope:"system" 的技能根，不可卸载）
  tools/                 prompt-trajectory / typescript
packages/
  desktop/               Electron main / host / renderer / preload / scheduler
  web/                   Web 客户端
  server/                服务端
  ui/                    共享 React 组件、hooks 与 Zustand store
  services/              业务服务
  rpc/                   RPC 框架
  shared/                共享协议与类型
  client/                Agent 客户端 SDK
  provider/              模型供应商抽象
  provider-node/         供应商的 Node 侧实现
  zcode-server-cli/      独立服务端 CLI
  zcode-cua/             Computer Use 运行时（适配 MIT 的 @trycua/cua-driver）
  formal-proof/          状态空间枚举器
  model-option-map/      模型选项映射
config/provider/         内置供应商配置（zcode-builtin.json）
scripts/                 构建、检查与工具脚本
docs/                    开发者文档（本目录）
third-party/             第三方组件清单与许可快照
```

## 模块与依赖方向

模块声明 `roots`（源码根）、可选的 `requires`（依赖）、`publicEntrypoints`（公开入口）与 `owner`。源码目录嵌套时取最具体的模块。插件定义见 `apps/zcode-cli/packages/bootstrap/src/app/official-plugin-definitions.ts`，与官方包的对照见[差异说明](official-diff.md)。

### 模块清单

| 模块               | 源码根                          | 状态        | 公开入口                           |
| ------------------ | ------------------------------- | ----------- | ---------------------------------- |
| `rpc`              | `packages/rpc/src`              | legacy      | —                                  |
| `shared`           | `packages/shared/src`           | legacy      | —                                  |
| `provider`         | `packages/provider/src`         | legacy      | —                                  |
| `provider-node`    | `packages/provider-node/src`    | legacy      | —                                  |
| `services`         | `packages/services/src`         | legacy      | —                                  |
| `session`          | `packages/services/src/session` | legacy      | `session/workspaceRegistryRepo.ts` |
| `storage`          | `packages/services/src/storage` | **managed** | `storage/contract.ts`              |
| `client`           | `packages/client/src`           | legacy      | —                                  |
| `server`           | `packages/server/src`           | legacy      | —                                  |
| `zcode-server-cli` | `packages/zcode-server-cli/src` | legacy      | —                                  |
| `ui`               | `packages/ui/src`               | legacy      | —                                  |
| `web`              | `packages/web/src`              | legacy      | —                                  |
| `desktop`          | `packages/desktop/src`          | legacy      | —                                  |
| `formal-proof`     | `packages/formal-proof/src`     | legacy      | —                                  |
| `zcode-cli`        | `apps/zcode-cli`                | legacy      | —                                  |

`managed: true` 的模块执行分层、契约和入口检查。`legacy` 模块尚未纳入完整检查，架构检查通过不表示存量文件都符合行数上限。仓库 Lint 另按 `.oxlintrc.json` 检查非空、非注释行。

### RPC 事件订阅

`ServiceCollection` 通过 `ProxyChannel.fromService` 暴露服务，客户端通过 `ProxyChannel.toService` 读取事件。读取事件不启动监听；服务是数据源，RPC 只转发活跃订阅，不保存无人监听期间的数据。

```text
首个监听者 → ChannelClient 分配本轮请求 ID → EventListen → ChannelServer → 服务订阅
当前监听者 ← EventFire（含注册时同步发出的首批事件，按序送达）← 服务
末个监听者离开 → 注销本轮 ID → EventDispose → 释放对应服务订阅
```

- 每个服务代理内，普通 `onXxx` 的并发监听共享一个上游，末次退订后重订会重新接入。`onDynamicXxx(arg)` 每次独立取得事件，不按名称合并不同终端、任务或操作。传入 `DisposableStore` 时，销毁它会关闭该代理的全部监听，已取出的事件也不能重新接入。
- 注册抛错只结束本轮，服务端返回 `EventError`，客户端记录错误，不把错误投递为业务数据。同一事件可再次订阅，旧请求的迟到帧不得进入新一轮。初始化或通道注册前已取消的订阅不得补发。
- 桌面 `desktop-continuous` 的实时转发和手机 `web-remote-replayable` 的快照补缺共用此生命周期；断线补发、终端输出缓冲等由相应服务负责，不改线协议或业务序号。

### Agent 进程的启动与回收

每个进程管理器只负责自己的通道。工作区、插件管理和 MCP 状态查询不共用进程所有权。工作区身份隔离并发启动；仅读取现有实例的调用不能触发启动。进程管理器持有启动请求、运行代次和在管子进程。服务层只消费可用性事件，不能凭已缓存的客户端认定进程仍可用。

```mermaid
flowchart LR
    A[同工作区并发启动] --> B[共享一次启动]
    B --> C{启动仍有效}
    C -->|是| D[登记当前代并通知可用]
    C -->|否| E[取消启动并清理已创建资源]
    D --> F[退出或主动关闭]
    F --> G[撤销该代可用性并回收进程树]
```

单个工作区关闭后可以重新启动，管理器整体关闭后拒绝新启动。关闭期间的迟到启动结果不能登记，旧进程退出不能清除新进程。等待式关闭覆盖仍由管理器持有的进程，重复关闭不重复报告失效；不能以取消等待代替回收。

进程可用不等于已完成会话初始化。身份查询不触发初始化。被动订阅与主动启动共用本代的工作区偏好和工具策略同步结果。模型执行还需通过供应商就绪检查；多个调用同时等待时共享一次检查。读取期间收到就绪通知，若读到的仍是未就绪快照，只唤醒仍在等待的工作区。

订阅回执只在原客户端仍属于该工作区时登记。即使新进程复用了话题、连接和订阅编号，旧客户端的迟到回执也不能覆盖或删除新路由。

宿主正常退出时等待聊天、插件和 MCP 探测各自的进程树回收完毕，再报告失败。Node 的同步 `exit` 回调不能等待异步操作，直接向仍在管理的进程发送终止信号。

### 连接关闭与订阅回执

Host 按连接、工作区身份和运行时代次管理 `conversation`、`sessions-index`、`workspace-config` 订阅。连接关闭后不再转发数据，也不接受新订阅。关闭与订阅回执交错时：

- 同一代的成功回执仍需按原连接和订阅 ID 退订，不重新登记，不启动新进程。运行时曾经重启过不等于这次请求已失效。
- 请求发出后，工作区运行时失效或换代，旧回执只能在本地丢弃。即使连接已先关闭，也不能在新运行时退订同名订阅。
- 挂起请求失败或全部结算后，关闭的连接不再保留监听器。不同工作区和不同连接互不影响。

### 分层（仅 `storage` 已启用）

`storage` 声明了三层与顺序：

| 层         | 目录       | 职责           |
| ---------- | ---------- | -------------- |
| `domain`   | `domain`   | 领域模型与规则 |
| `app`      | `app`      | 应用编排       |
| `adapters` | `adapters` | 外部 I/O 适配  |

`layerOrder: [domain, app, adapters]` —— **依赖只能沿此顺序单向流动**。

## 全局约束

| 约束                | 值      | 含义                                     |
| ------------------- | ------- | ---------------------------------------- |
| `maxFileLines`      | **400** | 单个源文件上限；超过须按高内聚低耦合拆分 |
| `maxContractLines`  | 300     | 契约文件上限                             |
| `maxPublicMethods`  | 12      | 单模块公开方法上限                       |
| `forbidCycles`      | true    | 禁止循环依赖                             |
| `forbidDeepImports` | true    | 禁止跨模块深层导入（须走公开入口）       |
| `managedOnly`       | true    | 检查默认只作用于 `managed` 模块          |

## 跨包导入规则

- **使用公开入口**，遵守现有路径别名（`@zcode/*`、`@/`）
- 不直接导入其他包的内部实现路径
- 禁止循环依赖
- 新增模块间交互时**先补接口契约**，再实现逻辑

## 工具

| 命令                                    | 用途                     |
| --------------------------------------- | ------------------------ |
| `pnpm architecture:check --changed`     | 检查变更文件的架构合规性 |
| `pnpm architecture:check`               | 全量检查                 |
| `pnpm architecture:report`              | 生成报告                 |
| `pnpm architecture:baseline:update`     | 更新基线（存量违规快照） |
| `pnpm architecture:context <module-id>` | 生成该模块的受控阅读包   |
| `pnpm dep:graph`                        | 依赖图                   |
| `pnpm dep:refs`                         | 导出引用查询             |
| `pnpm knip`                             | 未使用依赖与导出         |

### 基线机制

`.architecture-baseline.json` 记录已接受的存量违规，新增违规阻断检查。仅在边界变更经过评审后更新基线。

## 相关文档

- [本地开发](local-setup.md) —— 环境准备与验证命令
- [与上游的差异](upstream-diff.md) —— 本仓库相对官方 ZCode 的改动
- [遥测与隐私](telemetry.md) —— 数据流向与保留的能力边界
- 根目录 [AGENTS.md](../../AGENTS.md) —— 编码代理的工作规则
