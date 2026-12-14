# Credential security（凭据 v2）

后端共享的异步加密适配层。Desktop Host、桌面内置 agent、独立 CLI 与独立 Server 使用同一格式与
同一套密钥解析；公开面是 `module.ts`，系统密钥不进入前端或通用 RPC。

## 格式

```text
enc:v2:<source>:<fingerprint>:<iv_b64url>.<tag_b64url>.<ct_b64url>
  source      ∈ {"os", "env"}   // os = 系统凭据库；env = 显式配置 / 显式文件 / 私有 credential-secret
  fingerprint = sha256(key) 的前 24 位 hex，仅用于区分「密钥不对」与「密文损坏」
```

写侧恒写 `enc:v2:`。读侧永久容忍明文与 `enc:v1:`（三个历史候选密钥：原字符串、trim 后、历史默认派生）；
未知 `enc:` 前缀一律明确报错 —— 按明文返回会把「密钥不对」伪装成「值就是这个字符串」。

## 密钥来源优先级

1. `ZCODE_CREDENTIAL_SECRET`（原字节，不 trim）
2. `ZCODE_CREDENTIAL_SECRET_FILE`（32–4096 字节，原字节）
3. 同目录私有 `credential-secret`（0600，已存在才用）
4. 系统凭据库条目（service `ZCode Credential Encryption`，account = sha256(规范化凭据文件绝对路径)）

凭据文件路径的唯一解析在 `../credentialPaths.ts`（`@zcode/shared/credential-paths`，浏览器安全）：
CLI 用 `resolveCredentialsFilePath(env)`，服务端用 `resolveCredentialsFilePathIn(getDataBaseDir())`。
系统条目名 = sha256(该绝对路径)，两侧一旦分叉就会给同一个文件造两把密钥。

① 与 ② 同时存在按 `config` 阶段拒绝。私有文件先于系统库，是为了「一次回退后永久稳定」——
否则同一目录会在「库恢复可用」与「文件已存在」之间来回切换来源，而已有密文离不开生成它的密钥。

系统库成功初始化时，在同一把密钥锁内原子写 `credential-source`（内容仅 `os`，不含密钥）固定来源。
Linux 固定 `secret-service`，不回退到重启即失的 kernel keyutils。

## 允许创建 vs 拒绝创建

| 形态                              | 入口                                                        | 未绑定目录且无密钥                                                                                 |
| --------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 桌面 Host / 内置 agent / 独立 CLI | `createSystemCredentialCipher`                              | 系统库可用则生成 32B 随机密钥；不可用则发布 0600 `credential-secret`                               |
| 独立 Server / 无头 npm / Docker   | `createServerCredentialCipher`（`allowKeyCreation: false`） | **拒绝就绪**并给出可操作错误（文件名、目录、字节范围、如何重连）。容器重建会静默丢密钥，不自动生成 |

「生成」与「读取」是两条路径：解密缺密钥的 v2 文件时禁止创建，否则会把「密钥丢失」误判成「首次使用」。

## 失败矩阵（P1）

| 情形                                              | 行为                                                          |
| ------------------------------------------------- | ------------------------------------------------------------- |
| 系统库不可用 + 目录未绑定 + 允许创建              | 回退私有文件（`onFallback` 回调一次，无密钥/路径载荷）        |
| 系统库不可用 + 目录已有 v2 密文                   | `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`，**不清库、不换来源** |
| 系统库不可用 + 来源标记为 os 但文件无任何 v2 密文 | 只删来源标记 → 改用私有文件（「只解除绑定、不清库」）         |
| 显式配置冲突/不可读/越界                          | `stage=config`                                                |
| 私有文件权限放宽、非文件、越界                    | `stage=managed`                                               |
| 加密后写盘前代次变化                              | `ZCODE_CREDENTIAL_STORE_CHANGED`，不写盘，调用方重试一次      |
| 新产生 `enc:v2:os:` 但无来源标记                  | 拒绝写盘（`stage=source`），磁盘字节不变                      |

错误码必须互相区分（存储不可用 ≠ 密文解不开 ≠ 登录失效），否则既有 OAuth 恢复逻辑会误删登录。

## 不变式

- I1 不静默降级：任何路径都不得回落到 v1 派生密钥去解 v2 密文。
- I2 不生成替代密钥：已有来源标记或 v2 密文时条目缺失即拒绝，不清库、不换来源。
- I3 存储错误 ≠ 登录失效：三个错误码互不冒充。
- I4 同一进程同一路径只加载一次（含失败）；未取得密钥锁的失败不缓存。
- I5 缓存属于加载时代次；代次变化即丢弃缓存后重载。

## 锁序与并发

锁序恒为「凭据文件锁 → 密钥锁」（`<credentials.json>.keyring`），任何路径都不得反序。
首次并发生成由密钥锁串行化，后到者读到同一把密钥；私有文件用 `wx` + `link` 排他发布，绝不覆盖。

## 数据根迁移

```text
迁移方停写两端 → 快照复制到最终路径 → verifyCredentialCopy(源、目标 credentials.json 绝对路径)
  → 比对文件和来源标记 → 验证源的每个值 → 密钥 owner 登记并读回目标条目
  → 重读目标文件和标记、按目标路径独立解密 → 迁移方才可提交数据根指针
```

- 两端都无凭据、空记录、明文和 `enc:v1:` 可迁移，不在此时升级、修复或备份源文件。文件必须逐字节相同；损坏的 JSON、记录、来源标记或任一密文都不能当成空库。
- `createSystemCredentialCipher` 的 `verifyCopy` 模式只在停写窗口使用。每次验证独立读取实际密钥，不使用或污染常规进程缓存，不补写来源标记、不生成密钥、不回退。显式配置与私有文件沿用原解析规则，同目录 `credential-secret` 必须随快照一致。
- 系统条目按最终路径命名。由 `shareKeyWithCopiedCredentials` 在目标密钥锁内登记已验证的源密钥，已有同钥则复用，异钥绝不覆盖。仅剩 `os` 标记时仍要保留绑定；未绑定且没有系统密文时不访问系统库。
- 失败不提交指针。目标副本或密钥冲突报 `ZCODE_CREDENTIAL_COPY_CONFLICT`，其余读写、配置或验证失败报 `ZCODE_CREDENTIAL_COPY_FAILED`。不向调用方传递原生异常、路径、键名或内容。中断后可针对同一最终路径重验，已登记的同一密钥不重复写入。

## 批量读写（SPEC §7）

批量语义只有一处实现：`credentialBatchStore.ts`（读多键、整组 CAS、条件删）与
`credentialGenerationScope.ts`（代次作用域）。Host 凭据服务与 CLI store 只做键值校验与变更通知。

| 入口                               | 语义                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `loadManyCredentialValues`         | 一次读多键；`null` 只表示键不存在（空串表示存在且为空）；读取前后复核代次                                    |
| `updateCredentialValuesMany`       | 整组 CAS：`expected` 全部相等才应用 `changes`（`null` = 删除）；不匹配返回 `false` 且不写盘                  |
| `deleteUnreadableCredentialValues` | 只删锁内仍解不开的键，可附带 `removeKeys` 与 `replacements`；返回受影响键集合或 `null`（未提交）             |
| `saveCredentialValueIfAbsent`      | 锁内首次写入者返回 `written: true`，其余调用只读取；所有调用返回同一落盘值。锁外先加密，不保证按调用顺序写入 |
| `deleteCredentialValueIfEquals`    | 只删仍等于期望明文的值；解不开按不等处理（不删）                                                             |
| `recoverUnreadableCredentialValue` | 可读则返回原值、不可读则删除该键；`assertCurrent` 在锁内执行                                                 |
| `captureCredentialGuard`           | 把读-改-写包成一个代次作用域；作用域内写入口用事务起始代次                                                   |

四条不变量：CAS 是整组的（不是逐键删除）；比较在锁内、解密后（密文解不开 = 不等，密钥不可用 = 上抛）；
加密在领取代次之后、文件锁之外完成；变更通知由调用方在锁外发送（锁内通知会让监听器派生的任务沿用本次代次）。

## 认证组部分损坏（P2）

```text
同一记录 → loadMany → 明文、缺失 null、不可读键比较依据
                    ├─ 读所需字段：不可读 ≠ 缺失，不清登录
                    └─ 确认重登、退出或配置账号 → updateMany 整组比较 → 提交后通知
```

- 普通调用仍严格抛 `ZCODE_CREDENTIAL_DECRYPT_FAILED`。Host 和 CLI 的组快照可显式传 `unreadable` 收集器，坏键不进入明文结果。仅解密失败可被收集；密钥不可用、代次变化和容器错误原样上抛，不归类为缺失、登录过期或可修复损坏。
- `UnreadableCredential` 只以私有字段持有密文摘要，不能与明文或 `null` 互换。锁内对 `expectedUnreadable` 中**每个键**复核仍不可解且原密文摘要未变，普通 `expected` 仍按明文比较；任一修复、替换、删除或版本变化导致整组 CAS 失败，无写入或通知。比较依据、摘要和密文不得进入 RPC、日志、UI 或业务配置。
- OAuth 展示只依赖当前 provider 的 profile 与 JWT，不读取其他账号的身份替代坏值。refresh 损坏不阻断可用 access/JWT。CLI 不因另一个账号的坏值拒绝健康连接；重新登录成功或主动退出前不删坏值，旧响应和旧退出不能覆盖新会话。自动失效不替换损坏键。
- 账户套餐换取项目令牌时，Z.AI 只读本平台 access。BigModel 旧记录可能把共享 JWT 保存在 access 键，必须同快照比对；不能把相同值发给业务端，或在无法解密 JWT 时跳过该限制。
- `ProjectAccessTokenClient` 由 Host 或独立 CLI 的鉴权服务持有。例如 `resolve({ origin, family, accountId, loginToken })` 返回当前个人项目的请求材料；团队另传 `team: { organizationId, projectId }`。只允许在本地存储项目定位元数据，不落盘短期令牌，不向远端分发定位缓存或旧派生 Key。切换登录或调用 `clear()` 后，在途旧结果失效。
- 独立 CLI 用 `account-provider:<providerId>:auth-source` 区分手填与 OAuth。明确手填的连接不随 OAuth 退出；旧记录无法判明来源时不使用其 Key。用户单独确认 `clear-accounts` 才清理账号连接、来源和 `project-key-location:v1:` 定位缓存。
- 远端分发 v2 只包含 OAuth 白名单，旧接收端在写入前拒绝不支持的版本。v1 信封的旧动态 Key 校验后忽略。接收端替换 OAuth 组时以本机快照为前提，一次提交并轮换本机代次；回滚也只能替换刚提交的那一代，不能覆盖并发登录。
- 不自动重置存储或替换密钥；整库备份恢复、不可定位的账号凭据清理等动作需要单独确认。

## 变更通知载荷

`onDidMutate` 的载荷是 `{ operation: "save" | "delete" | "batch" | "recover", keys: readonly string[] }`：
批量提交只发一个事件且键已去重，单键操作恒为长度 1。`recover` 表示在线单键恢复（`recoverUnreadable`）。
离线恢复必须先停写，不发送进程内事件；其他进程重启后重新读取。

## 离线凭据维护

```mermaid
sequenceDiagram
    participant C as 独立 CLI
    participant S as 共享凭据层
    participant F as 凭据目录
    C->>S: 只读检查（不迁移、不建钥、不复用缓存）
    S-->>C: 状态和受影响条目数，不返回键名或内容
    C->>C: 显示目标和后果，终端确认，默认取消
    C->>S: 仅本次操作
    S->>F: 依次取凭据锁和密钥锁，复核原件、来源、代次和处置范围
    S->>F: 私有备份和读回，推进代次，原子写入
    S->>F: 仅在系统条目确实缺失且不再有依赖时解除标记
```

- `credentials inspect` 不落盘。`recover` 保留每个可读值的原始密文；仅移除坏值，容器无法解析时才整库重建。密钥缺失或容器损坏要求单独的 `RESET` 确认。密钥不匹配、库锁定、无权限、未知版本、异常来源和并发变更均拒绝提交。
- `credentials clear-accounts` 是独立动作。身份损坏时无法判断哪一把动态密钥属于当前账号。明确确认后清除所有已知账号连接的身份、认证来源、项目定位缓存和 API key，包括可读项；不猜单个归属，不清 OAuth 与其他凭据。
- 三个命令都不修改系统条目、私有密钥和外部密钥。备份包含原始凭据字节及已有来源标记，不能替代原密钥。拒绝管道确认，不从工作区载入 `.env`，不暴露为 RPC。

## 本期未做（P2 / P3）

自动重置、失败诊断全集与进程级观察者、Main 私有桥、
`prepareServerCredentialStorage`（Desktop 远程启动准备）。

原生 `@napi-rs/keyring`（2.1.2，精确版本）已随桌面内置 agent 分发：`asarUnpack` 只解目标平台变体的 `.node`，
`desktop-native-package-policy.mjs` prune 非目标变体并在产物校验里报「非目标变体 / 缺目标变体 / 缺 .node / 缺主包」四类违规。
无头分发包**不带**该模块（无头本就 `allowKeyCreation:false`，只接受显式配置密钥）⇒ 运行时 `stage=load` 并按上表回退或报错。
