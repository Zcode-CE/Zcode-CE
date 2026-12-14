# 模型列表：删除内置模型与从 Provider 拉取

> 状态：已实现
>
> 本文面向在本仓库上工作的开发者，说明「模型列表」的两个用户可见行为：
> **删除内置模型** 与 **从 Provider 拉取模型**。两者都作用于设置页「模型供应商」分区。

## 1. 背景与产品规则

内置供应商配置（`config/provider/zcode-builtin.json`）会为每个 Provider 声明一组
`builtinModelIds`。这些模型随应用版本更新，用户可以：

- 单独启用/禁用某个模型
- 编辑模型的能力参数（上下文窗口、输入输出模态等）

但不能把它们从列表里去掉 —— 过去删除操作对内置模型直接抛错。这带来两个问题：

1. 用户用不到的内置模型永远占着列表和模型选择器。
2. 内置模型没有对应的 API Key 或权益时，它会以「配置不完整」的形态长期报错。

同时，添加模型的唯一路径是**手工输入模型 ID**，逐个填写能力参数。对自建网关、
OpenRouter、本地 Ollama 这类暴露了 `GET {base}/models` 的 Provider 而言，这属于重复劳动。

### 产品规则

| #   | 规则                                                                              |
| --- | --------------------------------------------------------------------------------- |
| R1  | 用户可以「删除」**任意**模型，包括内置模型；删除对用户而言不可区分来源            |
| R2  | 内置模型的删除是**隐藏**（记入个人配置的 `hiddenModelIds`），不是从内置模板中移除 |
| R3  | 被隐藏的模型同时从**设置页列表**和**模型选择器**中消失，即真正的删除语义          |
| R4  | 隐藏状态持久化在个人配置中，**应用升级 / 内置模板 revision 变化后仍然保留**       |
| R5  | 设置页提供「已隐藏的模型」入口，可以**恢复**任意被隐藏的模型                      |
| R6  | 内置模型的**重命名**仍然被拒绝（改名会让内置推荐配置的匹配规则失效）              |
| R7  | 「拉取模型」列出 Provider `models` 端点的返回结果，用户**勾选**后批量添加         |
| R8  | 拉取失败（网络 / 鉴权 / 响应格式）必须给出可读错误，且**不修改现有配置**          |
| R9  | 拉取只读取列表，不写入任何配置；写入仍然走既有的「添加模型」边界                  |

## 2. 状态所有者

隐藏集是**个人配置层**的字段，与 `personalModelIds`、`modelOrder` 同级：

```
config/provider/zcode-builtin.json          ← 内置层（只读模板，随版本更新）
        │  builtinModelIds
        ▼
<数据根目录>/.zcode/v2/provider_config.json  ← 个人层（用户覆盖，升级不重置）
        │  hiddenModelIds / personalModelIds / modelOrder
        ▼
ProviderConfigResolver                      ← 唯一投影点
        │  过滤 hiddenModelIds
        ▼
ProviderSettingsView / ProviderRegistryView  ← 设置页与模型选择器消费的只读视图
```

**为什么放在个人层**：内置层由模板提供，任何写在内置层的删除都会在下一次模板加载时被重新注入。
个人层是用户自己的覆盖层，模板 `revision` 变化不会触碰它，因此隐藏集天然跨版本保留。

**唯一写入路径**：`ProviderConfigService.deletePersonalModel`（隐藏）与
`ProviderConfigService.restoreHiddenModel`（恢复）。两者都在同一个 Repository 事务内提交，
不通过「保存 Provider 草稿」这类通用入口，避免整份草稿覆盖其他编辑。

**唯一过滤点**：`ProviderConfigResolver.resolve`。resolver 是设置视图与执行 Registry 的
共同上游，在这一层过滤可以保证隐藏模型不会「从设置里消失但仍在模型选择器里可选」。

## 3. 接口

### 3.1 配置字段

`ProviderConfig` 新增一个稀疏字段：

| 字段             | 类型             | 层           | 语义                              |
| ---------------- | ---------------- | ------------ | --------------------------------- |
| `hiddenModelIds` | `string[]`，可空 | **仅个人层** | 该 Provider 下被用户隐藏的模型 ID |

内置层的 schema 明确排除该字段 —— 隐藏是用户状态，不是模板内容。

### 3.2 领域操作

| 方法                                       | 位置                       | 说明                                                                                          |
| ------------------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------- |
| `deletePersonalModel(providerId, modelId)` | `ProviderConfigService`    | 内置模型 → 记入 `hiddenModelIds`；个人模型 → 从 `personalModelIds` 移除。两种来源对调用方透明 |
| `restoreHiddenModel(providerId, modelId)`  | `ProviderConfigService`    | 从 `hiddenModelIds` 移除，模型重新出现在列表与选择器中                                        |
| `fetchProviderModels(providerId)`          | `IProviderSettingsService` | 读取 Provider 的 `models` 端点，返回候选模型列表。只读，不写配置                              |

### 3.3 拉取的端点推导

推导逻辑是纯函数，位于 `packages/shared/src/model-catalog.ts`，
**发请求在 Host 进程**（见下节）。三种 API 格式：

| `api.type`                | 端点                                                                       | 说明                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `openai-chat-completions` | `{baseUrl}/models`                                                         | OpenAI 兼容                                                                                          |
| `anthropic-messages`      | baseUrl 路径以 `/v1` 结尾时 `{baseUrl}/models`，否则 `{baseUrl}/v1/models` | Anthropic 的 models 端点在 `/v1` 下，而兼容网关的 baseUrl 通常不带 `/v1`（SDK 自行追加 `/messages`） |
| `openai-responses`        | `{baseUrl}/models`                                                         | Responses API 与 Chat Completions 共用 `/v1/models`                                                  |

用户可能把**完整请求地址**粘进 baseUrl（`.../v1/messages`、`.../chat/completions`、
`.../responses`）。推导前先剥离这些已知后缀，否则会得到 `.../v1/messages/models`。

鉴权头与 Provider 自身的请求保持同一套约定：

- `anthropic-messages`：`x-api-key` + `anthropic-version: 2023-06-01`，
  并额外带 `Authorization: Bearer`（Anthropic 兼容网关只认后者）
- 其余格式：`Authorization: Bearer`
- 用户配置的 `api.headers` 最后合并，可以覆盖默认头

响应解析兼容四种常见形状，统一归一化为 `{ id, displayName?, createdAt? }`：

```jsonc
{ "data":  [ { "id": "gpt-4o" } ] }                          // OpenAI
{ "data":  [ { "id": "claude-sonnet-4", "display_name": "…" } ] } // Anthropic
{ "models": [ { "name": "llama3:8b" } ] }                    // Ollama 等
[ "plain-id" ]                                               // 裸数组
```

### 3.4 为什么发请求在 Host 进程

UI 运行在 renderer（Electron 或浏览器）里，**不能**直接请求 Provider 的 `models` 端点：

1. **CORS**：浏览器会拦截跨域响应。OpenAI 明确不提供浏览器直连，Anthropic 需要额外的
   `anthropic-dangerous-direct-browser-access` 头。
2. **代理与证书**：Host 进程的出口走设置页配置的 `httpProxy` / `httpProxyNoProxy` /
   `httpProxyCaCertPath`，与模型请求同一条链路；renderer 的 `fetch` 走 Electron
   `defaultSession`，是另一套语义，用户在设置页配的代理不会生效。
3. **远程与移动端**：手机远控、远程 workspace 的浏览器不可能直连用户本机的
   `http://127.0.0.1:11434`。必须由**目标 Environment 的 Host** 代发。

因此 `fetchProviderModels` 是 `IProviderSettingsService` 的一个方法，
在 Host 侧用既有的 `ApiClient` 实现。它是纯读操作：不写配置，不进入 Registry 事务。

### 3.5 模型调用的出站边界

模型列表拉取不经过会话。调用模型时，CLI 的 `AiSdkModelAdapter` 在普通生成与流式生成
（含上下文压缩）的共同入口投影请求，再进行供应商历史适配和 SDK 序列化。一次逻辑请求
只投影一次，物理重试复用结果，不修改会话历史、工具原始数据或配置，无需迁移旧会话。

- 工具输出等外部文本可能截断 UTF-16 代理对，导致严格网关拒绝整份历史。将 `messages`
  （含多部件、推理、工具入参与结果）、工具的 `name`、`description`、`inputSchema` 及
  `responseJsonSchema` 中孤立的高、低代理项替换为 U+FFFD，保留合法 Unicode。
- 只处理数组和普通对象中的字符串值，不改键、二进制、类实例、工具 `outputSchema` 或执行函数。
  只复制有变化的路径。循环引用不展开，原有序列化错误照常上报。替换时仅按请求告警一次，
  记录 `model.request.lone_surrogate_sanitized`、受影响的字符串数和可用的 `querySource`，不记录内容。
- 有会话 ID 时，只有 `opencode.ai` 及其子域的 `/zen/go/v1`、`/inference/go` 和
  `/inference/go/` 下的路径自动附加 `x-opencode-session`，值与去除内部前缀后的
  `x-session-id` 一致。忽略大小写和末尾斜杠；Zen 的 `/inference/google`、相似前缀、
  其他域名和无效地址均不附加。此规则不改变供应商列表或支持的协议。

### 3.6 工具历史、推理与附件重放

```text
供应商 JSON / SSE → SDK 与适配器 → CLI 运行时（会话历史的唯一所有者）
                                  ↓ 下一轮或压缩
                            请求副本 → SDK → 供应商
```

- 文字、推理与工具调用共用响应内的 `blockIndex`。序号完整时按序重放，旧记录缺序号时
  保持「内容在前、调用在后」。序号不出站。Anthropic 保持块和签名的位置，末尾的
  assistant 预填消息按重放顺序移除尾部思考，不能误删正文之前的思考。兼容端把
  正文放在流式块起点时，正文先于后续增量交付。无签名的非空思考与流式路径一致，
  不能因为缺少签名而丢失正文。Chat Completions 分别拼接文字和推理并保留调用顺序；
  Responses 无状态重放不依赖服务端保存的推理 ID。
- 工具结果按调用 ID 关联，不按名称或返回顺序猜测，显式 `null` 仍是结果。
  Anthropic 原生工具搜索的引用保留在对应结果内。Chat Completions 的工具结果只发文本，
  媒体在连续工具结果之后补发，标明工具名和调用 ID；Anthropic 的视频工具结果也走这条
  路径（包括以文件形式记录的视频）。其余支持内嵌的图片、PDF 保留在原工具结果中。
- 模型能力校验只针对实际发送的媒体。PDF 已提取出非空文本时只发送文本，文件引用
  不等于二进制附件。发送文件数据时使用不带参数的规范 MIME 类型。运行时已按模型能力
  省略的媒体不重新读取；直接传入模型不支持的媒体时在请求前明确报错，不修改原附件。
  视频依赖兼容端支持 `video`（Anthropic）或 `video_url`（Chat Completions）。
  当前 Responses SDK 不接受视频文件，即便设置中勾选视频能力也不会发出该请求。
- 模型服务端执行的工具以 `providerExecuted` 标记。流式与非流式结果在本次响应内按调用 ID
  配对，保留成功、失败、显式 `null` 和块顺序。预览、孤立结果或重复结果不产生新调用。
  结束时仍缺结果的调用不能显示为成功，也不能补交本地执行。
- Core 只调度本地工具。服务端工具不占本地工具轮次，不触发本地权限请求；调用和终态作为同一
  assistant 的工具块存储，不增加数据库版本。下一次请求只重放有确切结果的服务端调用，
  不把它变成本地函数调用。旧工具块保持原语义。
- 同一供应商内，Anthropic 仅重放 SDK 支持的原生工具；Responses 仅在允许保存且可引用原项目时发送
  `item_reference`。Chat Completions、跨供应商或不支持该工具的目标跳过服务端块，保留正文和本地工具。
  桌面和 Web 对服务端工具只展示输入和结果，不提供本地执行、文件或计划操作。

```mermaid
flowchart LR
  A[模型响应] --> B[Core 按调用 ID 关联]
  B --> C[工具事件]
  B --> D[assistant 工具块]
  D --> E[历史重建与下一次请求]
  C --> F[桌面连续投影]
  D --> G[冷恢复与 Web 快照]
  G --> H[按序补齐增量]
```

验收覆盖同名工具逆序完成、服务端和本地工具混用、缺失及失败结果、正文穿插、重启和重连。
同一次调用只显示一行，快照恢复不执行工具。

## 4. UI

设置页「模型供应商 → 某个 Provider → 模型」区域：

| 元素                 | 行为                                               |
| -------------------- | -------------------------------------------------- |
| 模型行的删除按钮     | 对**所有**模型可见（此前内置模型没有按钮）         |
| 「拉取模型」按钮     | 打开对话框，拉取候选列表，可多选，确认后逐个添加   |
| 「已隐藏的模型 (n)」 | 仅当 `hiddenModelIds` 非空时出现；展开后可逐个恢复 |

拉取对话框的交互状态：

- 加载中：显示进度
- 成功：列出候选，**已存在的模型默认不勾选并标注「已存在」**
- 失败：显示可读错误 + 「重试」；不关闭对话框，不写任何配置
- 全部已存在：提示「没有可添加的模型」

界面文案通过 i18n key 提供（`settings.modelProvider.modelCatalog.*`、
`settings.modelProvider.hiddenModels.*`），支持中英文；布局在窄屏下纵向堆叠。

## 5. 验收场景

| #   | 场景                                 | 期望                                         |
| --- | ------------------------------------ | -------------------------------------------- |
| A1  | 删除一个内置模型                     | 该模型从设置列表消失；重启后仍不出现         |
| A2  | 删除一个内置模型后查看模型选择器     | 该模型不可选                                 |
| A3  | 在「已隐藏的模型」中恢复             | 模型重新出现在列表与选择器，且仍可编辑       |
| A4  | 应用升级后（内置模板 revision 变化） | 隐藏集保留，被隐藏的模型仍不出现             |
| A5  | 删除一个个人添加的模型               | 从 `personalModelIds` 移除；不出现在隐藏集中 |
| A6  | 重命名内置模型                       | 仍然被拒绝（R6）                             |
| A7  | 拉取成功                             | 列出模型；勾选后添加成功，列表出现新模型     |
| A8  | 拉取时网络不可达                     | 显示可读错误；现有配置不变                   |
| A9  | 拉取时鉴权失败（401/403）            | 显示可读错误；现有配置不变                   |
| A10 | 拉取返回非预期格式                   | 显示「未返回模型」；现有配置不变             |
| A11 | 拉取结果全部已存在                   | 提示没有可添加的模型；不产生重复条目         |

### 5.1 BigModel / Z.AI 账户套餐

登录成功不代表套餐可用。Host 用当前业务登录凭据和稳定账号身份解析个人项目或选定团队的专用 Key ID。创建时标明编程套餐用途，团队还须匹配组织、项目和 Key 类型。用 ID 签发短期项目令牌，不复制 Secret，不使用裸 ID、旧派生 Key 或手填 Key 作为失败回退。Start Plan 继续使用自己的 JWT，手动配置的供应商不参与换证。

```text
OAuth 登录 → Host 账户服务 / 独立 CLI 各自的 ProjectAccessTokenClient
              → 按账号和项目合并签发 → 订阅、用量、模型请求按需取有效令牌
退出或换号 → 原登录代次失效 → 不接纳迟到结果
```

- 令牌只在内存中按业务来源、家族、账号、项目、登录代次隔离；不写入配置、凭据文件、日志、会话或展示状态。可复用的定位数据不包含令牌。远端只同步允许的登录材料，按自身环境换证。桌面连续流和手机恢复流复用同一 Host 的鉴权，不重放已输出的模型流。
- 凭据不可用不能证明未订阅；只有明确的订阅结果才能判定未开通。首次登录无旧 Key 也能查询权益。旧数据中的手工 Key 与 OAuth 登录分开处理，切换账号不得沿用旧权益。
- 独立 CLI 用登录来源区分手填 Key 和 OAuth。已有 OAuth 登录可重新签发项目令牌。旧账号连接只剩来源不明的 Key 时，不会自动拿它发请求；请重新登录或明确选择手工密钥方式连接。退出 OAuth 不会清除已明确标为手填的连接。
- 验收覆盖个人及团队、已有和新建专用 Key、三段式令牌完整传递、并发、到期与重新登录、签发拒绝及响应异常。核对设置页的权益、用量与实际模型请求；本地 HTTP 验证和真实平台联调分别记录。

## 6. 验证

```bash
pnpm typecheck
pnpm lint
pnpm test
```

回归测试覆盖：

- 端点推导：三种 API 格式 × 内置模板的真实 baseUrl × 完整请求地址后缀 × 非法输入
- 响应解析：四种形状 × 去重 × 空/异常输入
- 隐藏语义：删除内置模型写入隐藏集、恢复、模板更新后保留、个人模型走原路径
- 模型调用：用本地 HTTP 和 SSE 验证三种协议的混合附件、同名工具、思考签名和块顺序；
  正常轮次与压缩重放都检查 SDK 出站正文和原始历史。不连接外部模型，不能据此推断供应商的格式和大小限制。
