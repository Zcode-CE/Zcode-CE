# Start Plan 验证码与队列恢复

## 1. 用户会看到什么

Start Plan 模型请求可能需要验证码。桌面在可见的验证窗口中完成，Web 和手机远控在浏览器内完成。首次验证后供应商仍返回 `3007` 时，Agent 最多重新验证并重试一次。再次收到 `3007`，会话横幅显示「验证码校验失败，请重试。」；当前会话允许重试时可选择「重试验证码」。

## 2. 范围

- 只认结构化业务码 `3007`，不根据提示文本猜测验证类型。其他挑战形式需要可复现的上游响应再接入。
- 个人和团队账号的常规模型请求由 Host 解析账号材料，不显示验证窗口。自建供应商不通过此账号流程。
- 套餐领取与模型请求的验证入口独立。领取失败使用 `MANUAL_CLAIM_FAILURE_MESSAGE_KEYS`，不触发模型请求重试。

## 3. 所有者与顺序

```text
界面订阅会话 → 声明可验证 → Host 记录当前会话的声明者
Agent 请求运行时请求头 → Host 登记待应答项 → 检查账号模式、订阅者与能力
  普通账号 → Host 直接取账号材料
  Start Plan → 界面验证并应答 → Host 合并允许的字段
Host 移除待应答项 → 回应原请求 → Agent 发起模型请求
  首次返回 3007 → 重新申请请求头 → 重试一次
  验证失败或取消 → 结束本次请求；迟到结果无效
```

Host 用工作区身份、`sessionId`、`requestId` 关联应答。验证材料只用于当前请求，不进存储、日志或后续会话。桌面持续订阅，Web 重连按可重放通道恢复；界面卸载时撤销自己的能力声明，不能撤销另一订阅者的声明。

## 4. 接口与契约

### 4.1 Agent 请求

共享协议 `interactionRequestProviderRuntimeHeaders` 的 `reason` 区分 `model-request` 和 `captcha-retry`。请求取消通过 `providerRuntimeHeadersCancelled` 清理。验证器的结果不作为会话正文或聊天输入。

### 4.2 Host 转发

`zcodeAgentRuntimeHeadersLifecycle` 登记请求。非 Start Plan 账号由 Host 直接解析账号材料。Start Plan 只有在当前会话同时具备事件订阅者和可验证客户端时，才广播 `providerRuntimeHeaders.request`。仅有事件对象或后台订阅不够。缺失账号解析器时直接失败。

### 4.3 界面应答

`ProviderRuntimeHeadersCaptchaAttachment` 声明能力并通过 `respondProviderRuntimeHeaders` 回传。Host 只合并白名单中的验证参数与区域头，头名不区分大小写。其他头不能覆盖账号凭据。查找账号材料后再次确认请求仍有效，取消、重复应答或换代后不再写入。

### 4.4 无法验证的客户端

缺少订阅者时返回 `ZCODE_PROVIDER_RUNTIME_HEADERS_UNAVAILABLE`；有订阅者但无人声明能力时返回 `ZCODE_PROVIDER_RUNTIME_HEADERS_CAPABILITY_MISSING`。两者都以 `headersApplied:false` 和带码的 `errorMessage` 快速失败。纯 Bot 会话不等待用户完成验证。

同一工作区、同一会话只要还有验证客户端，退订其中一个不影响待应答请求。最后一个声明者离开时，Host 立即结束该会话仍在等待界面验证的请求。已完成或已取消的请求不再应答，迟到的结果不能恢复请求。其他会话及无需界面验证的账号请求不受影响。

### 4.5 单次重试

`CaptchaRequestRetry` 仅在 Start Plan 的模型请求内生效。请求级重试先于通用失败分类；下一次尝试消费 `captcha-retry` 并重新取头。额度用尽后沿用业务码分类，不给整个工作流添加重试。抵达界面时，明确的外层 `3007` 优先；其他包装码可由 `detail` 的 `provider_code` 还原。

### 4.6 切换模型后恢复队列

`resetHeldQueueAfterModelSelectionChange` 在选型成功生效后比较新旧选型。旧协议 `session/setModel`、v4 `switchModelConfig` 和提交携带的 `modelSelection` 共用此规则。仅在草稿里选中模型不会修改队列。

| 条件                                                     | 结果                                               |
| -------------------------------------------------------- | -------------------------------------------------- |
| 选型改变、`autoDrain: false`，原因是 `error` 或 `manual` | 调用 `setQueueAutoDrain(true)`，允许队列继续执行。 |
| 选型未变、修改失败、投影不可读或已允许执行               | 不写队列，不增加修订号。                           |
| 主动停止 `stopped`、缺失或未知原因                       | 保持暂停，由用户决定是否恢复。                     |

## 5. 验证时序与失败分类

桌面用 `webview` 的 `src` 加载验证页，等待挂载和方法就绪后再访问 SDK。挂载不等于页面已就绪；不能在此之前调用 `loadURL`。Web 按当前文档加载 SDK，失败后可重新加载。

| 现象                                                  | 分类和恢复                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| 桌面宿主页方法、SDK 入口或 Web 脚本加载等待超过 30 秒 | `initialization`，原因带 `initialization_timeout`。重启桌面应用或刷新页面再试。 |
| Web 脚本请求直接失败，或加载后缺入口                  | `sdk_load`，保留原因供排查网络和资源。                                          |
| SDK 启动后没有回调                                    | 验证等待上限 180 秒，按 `timeout` 处理。                                        |
| 用户取消或验证失败                                    | `headersApplied:false` 并说明原因，不带失效材料请求模型。                       |

## 6. 验收

- `packages/services/test/providerRuntimeHeadersForwarding.test.ts`：普通账号不打扰界面，Start Plan 转发，未订阅或撤销能力快速失败，白名单、取消、重复应答与账号解析失败。
- `packages/ui/test/providerRuntime*.test.ts`、`manualClaimCaptcha.test.ts`：桌面与浏览器正常流程、挂载时序、初始化超时和快速失败。`chatErrorBannerSessionDeleting.test.ts` 与 `i18nKeyCoverage.test.ts` 覆盖业务码优先级、双语横幅和领取失败文案。
- `apps/zcode-cli/packages/adapters/test/captchaRetry.test.ts` 及 `bootstrap/test/queueHeldReset*.test.ts`：重试额度和各条选型路径，保留用户主动停止的队列。
- 真实供应商挑战、原生窗口与手机重连仍需用目标环境验收；离线夹具不证明上游接受验证结果。
