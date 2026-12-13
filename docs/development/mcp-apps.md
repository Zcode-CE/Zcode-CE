# MCP Apps / mcp-ui 契约

## 目的

把上游 `zai-org/ZCode` v3.15.1（`aac47556`，Apache-2.0）的「UI 插件（MCP App）」**契约层**搬到 CE，为桌面 host sandbox 与 UI 提供共享类型与协议 schema。本仓库不实现插件沙箱与渲染，只协定三端共用的契约。

## MCP 服务器连接隔离（独立于 MCP App）

`mcp.servers.<名称>.isolation` 控制连接复用，不改变服务器的存储位置或信任级别。stdio、HTTP 和 SSE 默认每个会话独立连接（`"session"`）。打开「在同一工作区的会话间共享连接」或在 JSON 中填写 `"isolation": "workspace"` 后，同一运行时连接池内，只有工作区标识、服务器名和完整运行配置相同的会话才复用连接（stdio 共用子进程）。标识取 `workspaceIdentity`，缺省取工作目录。同路径的不同远程身份不共享。仅建议无状态服务开启；服务端状态可能被其他会话读到。

```text
表单 ⇄ 单服务器 JSON 草稿 → 保存 ┐
导入服务器配置 ─────────────────┴→ 用户或工作区配置文件 → CLI 解析或 Host 协议投影 → 工作区信任检查 → 连接池
```

- 配置文件中的服务器条目是唯一持久来源。表单、JSON 切换、保存、重读、启停和同步导入均须保留 `"workspace"` 及 [禁用工具清单](tool-policy.md)。关闭开关、删除 JSON 字段、显式 `"session"` 或表单读到非法值时，开关关闭，保存省略该键；不得从旧草稿继承共享。
- 直接编辑文件时只接受上述两个字符串或缺省。CLI 对其他值报告该服务器的配置诊断并跳过该项，其他合法服务器仍可用。Host 下发前过滤非法值，协议拒绝显式非法值。旧配置无需迁移。
- 工作区声明仍须按摘要授权；只改隔离方式也会使旧授权失效。配置中的 `source`、`scope` 不能冒充用户来源。新配置在下次连接准入时生效，不更改已有连接的归属或权限。

### 外部服务器的连接与回收

```text
会话启动 / 手动连接 / 设置页刷新 → 信任检查 → 连接池登记租约 → adapter 握手、列出工具
                                           │                    ↓
                               释放租约 → 取消本次等待      返回当前连接的状态
                                           └─ 最后一个引用 → 关闭传输与子进程
```

- 连接池管理租约和复用，adapter 持有实际连接、状态和工具。相同连接正在握手时，并发请求只等待同一次握手；各自的授权等待预算和取消信号互不影响。等待预算用完只返回当时的状态，不结束授权。
- 失败或意外断开后，再次连接可以重试一次；设置页显式刷新还会探测已连接的服务。读取状态和工具列表不触发连接，断开后不再列出旧工具。已注册工具仍可按原规则在调用时恢复意外断开的连接；手动断开、禁用和未授权的服务不能因此重启。不定时重试，不自动重放已提交的写操作。
- 释放租约先撤销访问，再清理资源。关闭会话时，独立连接立即关闭并等待回收；共享连接仍有其他引用时保持可用，最后一个引用释放后进入 30 秒空闲宽限期，期间复用会取消回收。关闭整个连接池不等宽限期。关闭后不得重新建连，握手、探测和工具清单的迟到结果不能恢复已释放的连接或跨工作区返回。
- stdio 回收包括协议探测的临时进程和正式进程。Windows 下的进程树托管句柄随进程退出或连接关闭而释放，即使托管晚于关闭完成也不能遗留句柄。
- 旧版 SSE 的事件流结束或中断即为断线。关闭该流，取消 SDK 隐式重试，撤下旧工具；不能让新流沿用旧握手。单次工具返回错误不等于断流。Streamable HTTP 的可选事件流不适用此规则。
- OAuth 按原有规则刷新令牌或请求交互授权。进入重新授权时撤下失效连接的工具。用户拒绝、授权失败或重试仍被要求授权时，停止本次恢复并保留失败状态。显式再连成功后只列出新连接的工具。
- 单个等待者退出不取消共享授权，手动断开后该租约不再展示授权入口。实际连接回收时停止该代交互授权，过期回调不能打开授权页、开始发布凭据或恢复连接。已提交的共享令牌刷新仍可完成轮换，但其结果不能重开已关闭的流。
- 验收覆盖握手开始前及进行中关闭、失败后并发重连、探测中切换工作区、共享连接部分释放及最后释放、默认独立会话分别关闭。桌面实时链与手机恢复链共用同一 CLI 租约，不新增持久状态或配置迁移。

```text
旧版 SSE 断流 → adapter 关闭该代传输 → disconnected，工具清空 → 按既有准入重新握手
OAuth 要求重新授权 → 退休原连接 → connecting，工具清空 → 当前事务回调 + 重新握手 → 新工具
                                           ├─ 拒绝 / 失败 → failed
                                           └─ 连接回收 → 关闭回调端口，丢弃迟到结果
```

**本地实测**：[回环协议用例](../../apps/zcode-cli/packages/adapters/test/mcpSseOAuth.test.ts)使用实际 SDK、合成身份和临时凭据目录。SSE 对端覆盖工具列出与调用、正常结束、调用中断流和显式再连；OAuth 对端覆盖发现、动态注册、授权码与 PKCE 校验、令牌失效、拒绝授权、旧回调及退出清理。重试仍收到 401 时应报告授权失败，不提示网络不可达。第三方服务、真实账号与浏览器登录、跨网络代理故障仍需另验。

## 范围（契约侧）

| 层             | 文件                                                                                                                       | 说明                                                                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| shared schema  | `packages/shared/src/mcp-apps/`（15 文件，含 `CONTRACT.md`）                                                               | MCP App 实例、app-provided 工具、sampling、资源 MIME 白名单等运行时校验 schema                                                                   |
| shared schema  | `packages/shared/src/zcode-protocol/trace.ts`                                                                              | 协议 trace 摘要 schema（channel 回复 host 请求与采样共用）                                                                                       |
| shared 导出    | `packages/shared/src/zcode-protocol/index.ts`（增量）                                                                      | `zcodeMcpUi*`（open/close instance、callTool/cancel、readResource、list/subscribe、sampling、app tools 注册/接纳/结算）、`zcodePluginUiSurface*` |
| bootstrap 契约 | `apps/zcode-cli/packages/bootstrap/src/zcode-protocol/mcp-ui/`（19 文件）                                                  | agent 侧处理器契约与实现：instances 凭证 owner、callRaces、samplingCalls 账本、notifications 路由、sessionAccess 收窄视图                        |
| bootstrap 契约 | `zcode-protocol/plugin-ui-surfaces.ts`、`fork-model-selection.ts`、`saved-workflows-run.ts`、`workflow-settings-answer.ts` | mcp-ui 依赖的相邻端口契约                                                                                                                        |
| 宿主类型       | `packages/client/src/globals.d.ts`（增量）                                                                                 | 插件页面 window 侧类型声明                                                                                                                       |

## 不在本契约范围（消费侧）

`@zcode/contracts` 的 `mcp.port.ts` 增量、`@zcode/core` 的 `mcp/app-tools.ts`、`bootstrap/src/app` 的 `ZCodeApp` 方法、`bootstrap/src/zcode-protocol-v4` 与 tui 的接线。契约侧自绿（`packages/shared` typecheck 通过）即解锁消费侧；`bootstrap` 包的整体 typecheck 在消费侧落地前会带 mcp-ui 相关缺失，须如实报告。

## 状态所有者与关键不变量（搬 `CONTRACT.md` 的约定）

- `McpUiInstances` 是运行凭证唯一 owner：`runtimeId`、单调 `generation`、不可猜 token、稳定 `appIdentity`；同逻辑页面同连接的并发 open 幂等；close 先撤凭证再 abort。
- 页面只能选工具名与参数，不能选连接/会话/实例；`callTool` 检查 app visibility；原始 MCP 结果直接返回，不产生对话或 transcript row。
- 采样账本：每实例/任务/Agent 并发上限 1/4/8，60 秒绝对期限，单实例账本 ≤4096 项；先 pin 后执行，同代 `operationId` 不重放。
- `resources/read` 面向 UI 的结果去 `_meta`；总大小 8 MiB、MIME 白名单、blob MIME 必填，违例返回 -32001 明确错误而非截断。
- 页面生命周期不新增 SQLite 表、不持久化 `widgetState`、不改 `CommandInbox` / Host owner/lease / continuous / replayable。

## 验收

- `packages/shared` typecheck 通过；mcp-ui 契约文件逐字节等于上游（除本仓注释去 markdown 强调）。
- 搬运清单（文件 + 上游路径 `aac47556:<path>`）登记进 `third-party/copied-components.json`。
- 上游 schema 与三端类型的同构性由上游 `contract.test` 断言；CE 不跑 vitest，以 `packages/shared` 单测（mcp-apps schema，node:test）覆盖关键形状。
