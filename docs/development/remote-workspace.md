# 远程工作区（SSH / Docker / WSL）

本机作为客户端连接远端的 `zcode-server`。Agent、文件操作、命令和 Git 都在远端运行。本文介绍连接条件和自托管方式。

> 维护者/运维视角（桶、缓存策略、上传脚本、CI 自动发布）见 [remote-assets-cdn.md](../operations/remote-assets-cdn.md)。

---

## 1. 这个能力是什么、什么时候需要它

- **不需要它**：只在本机开发就用本地工作区，什么都不用配。
- **需要它**：代码/依赖/构建都在另一台机器（开发机、跳板机后的内网机器、云主机、容器）上，
  你希望 Agent 的工具调用（读写文件、跑命令、Git）发生在那里，而界面留在本机。
- **支持三种目标**：SSH、WSL、Docker。本地必须有 SSH 客户端能力（SSH 目标）或对应的 `wsl`/`docker` 命令。
- **远端要求**：必须是 **POSIX shell** 环境；Windows 作为远端主机**不支持**（会被明确拒绝）。

远端需要 Node、`zcode-server`、Agent 和搜索工具。这些资产按平台和架构分发，不在桌面安装包内。可以使用社区 CDN 或自托管。

---

## 2. 默认行为

- 本项目的 GitHub Releases 安装包通过 `ZCODE_CDN_BASE_URL` 指向社区 CDN `https://cdn.wsdaxl.tech`。安装包不含远端运行时，首次连接需要发布根提供与客户端**完全同版本**的清单和组件。
- 从源码构建且没有配置发布根时，客户端使用官方 CDN `https://cdn-zcode.z.ai`。CE 版本请按 §3 指向提供对应资产的发布根。

**社区 CDN 核对（2026-12-15，UTC+8）**：[稳定版 `4.2.0-ce.1.fix.1`](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1.fix.1) 的[发布清单](https://cdn.wsdaxl.tech/4.2.0-ce.1.fix.1/publish.json)覆盖 Linux 和 macOS 的 x64、arm64。Intel Mac 可作为远端目标，不依赖 Intel 桌面安装包。四份平台清单的版本、架构和挂载位置匹配。Linux 每个架构 7 个组件，macOS 每个架构 5 个；24 个文件下载后的大小和 SHA-256 均与清单一致。发布客户端前仍需[单独发布同版本组件](../operations/remote-assets-cdn.md#12-用-github-actions-手动发布)。

社区 CDN 是本项目自建的对象存储 + 自定义域名：**不中继请求**（客户端直连该域名，我们不转发你的流量），
**不采集遥测**；资产请求只带 HTTP 客户端默认头，不带设备标识、账号或 Cookie。

---

### 2.1 常驻会话（远端已安装 `zcode-server` 时）

SSH 工作区优先连接远端的 `zcode-server` 常驻进程。网络中断不会结束仍在该进程中的终端；关闭窗口会取消本窗口的重连，重新打开时要重新连接。未安装时通过 stdio 启动，断开连接会结束远端会话。浏览器使用的[无头 Web 面板](../operations/headless-server.md)是另一个入口。

| 项       | 事实                                                                                                                                                                                                     |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 检测顺序 | `ZCODE_SERVER_BIN` → `~/.zcode/server/bin/zcode-server` → `PATH` 上的 `zcode-server`                                                                                                                     |
| 判据     | 远端执行 `zcode-server status --json`：`installed:false` 未安装 / `installed:true + state:stopped` 已安装未运行 / `state:ready` 运行中                                                                   |
| 现场拉起 | 已安装未运行时用 `ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1 zcode-server serve --daemon`（**不假设** systemd/launchd/schtasks 可用：裸 SSH 常缺用户 D-Bus 会话，注销后存活还需 `loginctl enable-linger`） |
| 端口     | **每次(重)连都重新查**（端口随 Core 启动变化）；桌面经 SSH `direct-tcpip` 通道连 `127.0.0.1:<port>`，鉴权用一次性 ticket（TTL 30s，不复用）                                                              |
| 首次连接 | 常驻服务未安装、启动失败、协议不兼容或握手失败时可回退 stdio。连接日志说明原因；协议不一致时会列出双方协议版本，需升级到兼容版本后再连。取消不是故障，不触发回退。                                       |
| 断线恢复 | 不启动新 daemon，不切到 stdio，不新建逻辑会话。仅当安装身份 `serverId` 一致且可核对的 `generation`、`pid` 均未变化时才换连接。任一变化或无法核对进程身份时需重新加载工作区。                             |
| 诊断     | Core 日志在 `<serverRoot>/run/core.log`（4 MiB × 2 轮转）；崩溃时 `status --json` 的 `lastExitReason` 会带该路径                                                                                         |

```text
SSH 断线 → 窗口 Host 按原连接重查状态和端口 → 校验协议 → 取新票 → 升级 /ws/host
        → 核对身份 → 注册表替换连接 → Main 为仍在用的会话换端口 → 渲染端确认 → 已恢复
```

- 窗口 Host 的连接注册表持有连接和逻辑会话。共享同一 SSH 连接的工作区各自沿用 `remoteSessionId` 与工作区身份；关闭其中一个不应中断其余工作区。
- 只有当前轮次可以换连接或报告结果。关闭、取消或重试后，旧连接与迟到回执不能把新会话改回离线或误报恢复。换端口失败需要重新加载；重试耗尽时保留最后的错误原因。
- SSH 通过 `direct-tcpip` 接入常驻服务。WSL 和 Docker 使用 stdio，不探测常驻服务。三种后端执行部署命令时，因信号中断或未收到退出状态都不是成功。
- 这里恢复的是桌面 `desktop-continuous` 的实时连接，不重放已提交的命令。手机自托管 Web 的 `web-remote-replayable` 恢复不通过本流程建立第二个会话。

### 2.2 SSH 登录与取消

- 选密码登录时，客户端按服务器允许的方式尝试。SSH 键盘交互只自动回答一次明确的、不回显的登录密码提示（如 `Password:`、`密码：`）。不把密码填入验证码、动态口令、可见输入框或多项问卷，也不把已通过的密码再用作第二个因素。
- 需要额外验证、修改密码或无法识别提示时，连接会失败。请在支持该验证流程的 SSH 客户端中完成所需操作，或使用管理员允许的其他认证方式；不要关闭多因子认证。客户端不改写 `~/.ssh/config`，密码登录时不自动启用环境中的 SSH Agent。
- 同一轮连接的请求共用一次认证。取消或对端在认证中断开时，所有等待者立即结束；认证失败不会被当成已连接会话掉线。连接报错不展示远端发来的提示原文。
- SSH 认证失败不代表远端服务未安装。首次连接会释放本次连接，直接报告认证错误，不再尝试其他服务路径或回退 stdio。请核对认证方式和凭据后重新发起连接。认证成功后确实找不到服务时，仍按 §2.1 回退。

```text
窗口 Host 请求 → SSH 后端创建本轮连接 → 认证成功 → 启用连接保活
                         ├─ 取消 → 关闭连接，不再使用该后端
                         ├─ 认证被拒 → 返回认证错误，等待用户重新发起连接
                         └─ 网络故障 / 对端关闭 → 结束本轮等待，迟到事件不影响下一轮
```

握手超时为 60 秒。已登录的连接每 15 秒探测保活，连续 3 次探测没有响应，在下一个周期（约 60 秒）报告断线。常驻会话由窗口 Host 按 §2.1 恢复，SSH 后端不重放命令。

## 3. 把客户端指向你的发布点

三种方式，**优先级从高到低**：

| 方式                                             | 生效范围           | 用法                                                                                       |
| ------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------ |
| **环境变量 `ZCODE_REMOTE_ASSET_CDN_BASE_URL`**   | 本次启动（最高）   | `ZCODE_REMOTE_ASSET_CDN_BASE_URL=https://your-host/assets pnpm dev:desktop`                |
| **设置页「远程资产 → 自定义远程资产 CDN 地址」** | 当前安装           | 图形界面填写**发布根**；适合不想动环境变量的用户。**只在桌面端生效**（见下）               |
| **构建期 `ZCODE_CDN_BASE_URL`**                  | 你构建出来的安装包 | `ZCODE_CDN_BASE_URL=https://your-host/assets pnpm dev:desktop`；打包发行版时设它作为默认值 |

> `ZCODE_CDN_BASE_URL` **也能作为运行期环境变量**使用，优先级在 `ZCODE_REMOTE_ASSET_CDN_BASE_URL` **之下**、
> 在内置默认值**之上**（`packages/desktop/src/main/remoteCdn.ts:47` 读 `process.env.ZCODE_CDN_BASE_URL`，
> 随后才回落到内置官方默认）。只想临时覆盖时用 `ZCODE_REMOTE_ASSET_CDN_BASE_URL`。

> 顺序是**实现级事实**，不要凭直觉换：`desktopRuntimeEnv.ts` 把环境变量的值放进
> `remoteCdn.ts` 的 `override` 槽位，而那是**最先**判定的分支 ⇒ 环境变量永远压过设置页。
> 「运维/调试时能临时覆盖用户设置」正是这条顺序要保证的契约。

**设置页这一项只在桌面端出现**：消费链是 desktop main
（`desktopRuntimeEnv.ts` → `remoteCdn.ts` 的 `overrideBaseUrl` 槽位）。Web 端的设置页**不显示**它
（`createSettingsPageConfig` 按 `isDesktop` 过滤），因为 Web / CLI 侧的资产解析走另一条链、
不读 AppSettings —— 显示一个点了没用的开关就是 UI 说谎。
**Web / CLI 用户请用运行期环境变量**（本表第一行）。

**生效时机**：改设置后**新建**的远程连接用新基址，已建立的会话沿用旧基址。

**语义（重要）**：三个方式的值都是**发布根**——即包含 `<版本>/` 与 `components/` 的那一层，
**按字面值使用**，不要带版本号。唯一的例外是**内置的官方默认值**，它自带
`/zcode/electron/releases/<版本>` 前缀（官方 CDN 的资源确实挂在那个前缀下）。

> **构建期旋钮同样按字面值使用**：不能再把值当**父目录**并追加 `/zcode/electron/releases/<版本>` ——
> 那与「值就是发布根」的契约矛盾，自建发布点会 404。这条契约由
> `packages/desktop/test/remoteCdnBaseUrl.test.ts` 钉住，把实现改回父目录语义会红。

---

## 4. 自建发布点：最小步骤

需要一处能提供**静态文件**的托管点（对象存储 + 自定义域名、内网 nginx、任意静态服务器均可）。
命令都在仓库根目录执行。

```bash
# 1) 生成（只有 Node 运行时需要一次外网；其余都本地构建或随仓库分发）
pnpm prepare:remote-assets

# 2) 装配成客户端真正会请求的布局（含自检：appVersion / artifactPath / sha256）
node scripts/assemble-remote-assets.mjs --out ./publish-root

# 3) 托管：把 ./publish-root 原样发布（保留目录层级）

# 4) 指向它（三选一：环境变量 / 设置页 / 构建期，优先级见 §3）
ZCODE_REMOTE_ASSET_CDN_BASE_URL=https://your-host/assets pnpm dev:desktop

# 5) 验收
version=$(node -p "require('./package.json').version")
pnpm exec tsx scripts/verify-remote-assets.mjs --root ./publish-root --version "$version"
```

发布根必须长这样（`<平台架构>` ∈ `linux-x64 | linux-arm64 | darwin-x64 | darwin-arm64`）：

```
publish-root/
  <版本>/manifest-<平台架构>.json      # 4 个平台各一份
  <版本>/publish.json                  # 发布记录（客户端不读，排障用）
  components/<平台架构>/<组件>/<组件版本>.tar.gz
```

两个必须记住的点：

1. **`components/` 要在发布根，不能塞进版本目录** —— 客户端按「发布根 → 版本化路径」的顺序探测，
   放错位置会让每次连接先白打一轮 404（实测）。
2. **清单里的 `appVersion` 必须等于客户端版本**（`3.14.3-ce.2` 这种）。每发一个 CE 版本就要生成并托管
   对应版本的一份资产；跨版本复用清单会被客户端直接拒绝。

### 升级/换版本

资产是**按版本**托管的，多个版本可以并存（`components/` 共用，组件名内含内容寻址 sha，不会冲突）。
升级客户端后，先确认新版本的资产已发布，再连。

账号套餐使用项目令牌时，请同时更新远端服务。模型配置同步 v2 只在账号凭据中传递 OAuth 登录材料，项目令牌由远端按需签发。仅支持 v1 的服务会在写入前拒绝 v2；新服务仍能读取 v1，但忽略其中的旧账号 Key，不覆盖本机手填连接。独立配置的供应商仍随个人配置同步。

---

## 5. 验收与排障

### 5.1 不上真实远端也能验（推荐先做这一步）

```bash
version=$(node -p "require('./package.json').version")
pnpm exec tsx scripts/verify-remote-assets.mjs --root ./publish-root --version "$version"
```

验收当前构建时请显式指定版本并确认 `RESULT: PASS` 和退出码 0。省略 `--version` 时，如果找不到当前版本且发布根仅有一个版本匹配本机平台，脚本会改验那个版本。

脚本用本地静态服务和临时 HOME 模拟发布根与 POSIX 远端，执行下载、摘要校验和部署。它分别验证客户端连接后立即关闭、首条 RPC 读取二进制文件，以及服务端收到 ACK 后立即遇到 EOF。每次都须观察到进程退出码 0；超时或强制终止均失败。这不代替真实 SSH、WSL 和 Docker 验收。

`connectRemote` 的 stdio 连接在收到 RPC `Initialize` 后才交给调用方。Hello 和 RPC 就绪共用一次握手时限。就绪前进程退出、传输中断、取消或超时，连接请求失败并释放资源，不向上层报告已建立连接断开。SSH 登录提示只按行解析，Hello 行后的字节按二进制原样交给 RPC。

```mermaid
sequenceDiagram
    participant H as Host
    participant C as connectRemote
    participant S as 远端 stdio
    S->>C: Hello
    C->>S: ACK
    S->>C: RPC Initialize
    C->>H: 返回连接
    H->>C: disposeAndWait
    C->>S: stdin EOF
    S->>C: 退出码
    C->>H: 关闭通知
```

**旧版兼容性（2026-12-13，Linux x64）**：当前客户端在 OpenSSH 回环连接 `3.17.2-ce.1` 组件，首帧读取和连接后立即关闭均以 0 退出。绕过客户端、在 ACK 后直接关闭输入，旧服务端会错过初始化期间的 EOF，5 秒内收不到退出通知。`4.2.0-ce.1` 公开组件通过上述三项检查。

### 5.2 真实远端

1. 启动桌面端并带上 §3 的方式之一（或先在设置页填自定义 CDN 地址）。
2. 新建任务 → 远程连接对话框 → 选 SSH → 填主机/端口/用户名 → 选认证方式（密码或私钥；
   私钥可从 `~/.ssh/config` 别名自动带出）→ 选「资源下载方式」。
3. 连接日志期望看到：`deploy complete` → `handshake done, server version: …`。
4. 远端 `~/.zcode/server/` 下会出现 `node`、`zcode-server.cjs`、`agents/`、`tools/` 和 `build/`。连接后打开远端文件核对内容，再关闭连接。仅看到握手日志不能证明文件读取和退出正常。

两种「资源下载方式」（**当前只有 SSH 目标能选**：Docker / WSL 恒用默认的「本地下载后上传」）：

| 模式                   | 谁去下载资产                                | 前置条件                                                                                                                 |
| ---------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 本地下载后上传（默认） | 你的电脑下载，再通过 SSH 上传到远端         | 远端只要能跑 POSIX shell，**且必须是 glibc 发行版**（musl/Alpine 会被拦断，见 §7.8）                                     |
| 远端服务器下载         | 远端自己用 `curl`/`wget` 下载（省上传时间） | 远端必须能访问发布根，且有 `curl` 或 `wget` + `tar` + `sha256sum`/`shasum`/`openssl`；缺失时会明确报错并提示切回默认模式 |

Docker 和 WSL 使用本地下载后上传，远端不需要访问发布根。

下载缓存与安装目录分别校验。以 `glm` 为例，Agent 入口和 `packages/` 来自同一个组件。安装目录缺少插件文件时，用同一摘要的完整缓存恢复，不重新下载；缓存内也缺文件才重新下载。检查时以归档内的 `packages/` 为插件根，不能把组件根下的同名文件当作有效插件。强制刷新不复用旧缓存。

**后端实测（2026-12-13，Linux x64，`4.2.0-ce.1`）**：从社区 CDN 下载并核验文件后，在隔离网络内按原路径提供 HTTP 镜像。各场景使用独立空缓存和临时 HOME，通过 `createRemoteBackend` → `connectRemote` 连接。首次部署请求均返回 HTTP 200。目录大小用 `du -sb ~/.zcode/server` 计算，含远端下载模式保留的 `asset-cache/`，不含安装临时空间。

| 目标与下载方式                        | 客户端请求                  | 远端操作                   | 远端目录大小 |
| ------------------------------------- | --------------------------- | -------------------------- | ------------ |
| OpenSSH 10.6p2 回环，本地下载后上传   | 1 份清单、7 个组件 GET      | SFTP 上传                  | 169.0 MiB    |
| OpenSSH 10.6p2 回环，远端服务器下载   | 1 份清单 GET、7 个组件 HEAD | `curl` 下载 7 个组件并校验 | 362.6 MiB    |
| Docker Engine 29.10.1，本地下载后上传 | 1 份清单、7 个组件 GET      | `docker exec -i` 写入容器  | 169.0 MiB    |

三条链路都在远端用 Node `v22.16.0` 启动了 `zcode-server`，握手版本为 `4.2.0-ce.1`。`node`、`zcode-server.cjs` 和 `agents/glm/zcode.cjs` 的 SHA-256 均与公开归档内的对应文件一致。

每条链路连接两次：首次握手后立即调用 `fileService.readFileRange`，从 `首帧.bin` 读回 `00 ff 0a 80` 后关闭；复用部署再连一次，握手后立即关闭。两次 `disposeAndWait()` 均收到退出码 0。这里验证的是 stdio 链路，不含 SSH 常驻会话、桌面交互或 WSL。

缺件恢复可在隔离的远端目录验证：首次部署后原样重连，再仅移走安装目录的 `agents/glm/packages/browser-use-plugin/docs/api.json` 并重连，核对文件内容和下载日志。2026-12-13 在 Linux x64 的 OpenSSH 回环实测，三次部署合计只下载一次 `glm` 归档；开发态对应为首次上传、复用、缺件重传。

### 5.3 常见报错对照

| 现象                                            | 原因                                                                                                                                                                                                                                                           | 处理                                                                                                                                                                                                                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `远端使用 musl libc（证据：…）`                 | 远端是 Alpine 系（musl），本版载荷是 glibc 构建 ⇒ **连接在部署资产之前就被拦断**                                                                                                                                                                               | 见 §7.8：换 glibc 发行版的远端（`ubuntu` / `debian` 默认 tag）；确认命令同 §7.8                                                                                                                                                                                                 |
| `[remote-assets] manifest not found for <平台>` | **两种原因**：(a) 发布根里没有该版本的 `manifest-<平台>.json`（路径不对、版本没发布、或基址带了多余层级）；(b) **该平台不在发布范围内**（当前只发布 darwin 与 linux 上的 x64/arm64；`linux-armv7l`、`linux-ppc64le`、`linux-s390x`、`freebsd-*` 等都没有资产） | 先在**远端**跑 `uname -s -m`：若结果落在 Linux 或 Darwin、且是 x86_64/aarch64 ⇒ 是 (a)，用 `curl -I <发布根>/<版本>/manifest-<平台>.json` 验证、基址要指向**发布根**；若不在这几类里 ⇒ 是 (b)，换一台 x64/arm64 的 Linux/macOS 远端，或自行按该平台构建资产（本项目不发布该类） |
| `manifest appVersion mismatch …`                | 清单的 `appVersion` 与客户端版本不一致（常见于托管的资产是旧版本）                                                                                                                                                                                             | 为当前客户端版本生成并发布资产                                                                                                                                                                                                                                                  |
| 组件 404（下载中途失败）                        | `components/` 不在发布根下（被塞进版本目录），或上传时漏了 `components/**`                                                                                                                                                                                     | 按 §4 的布局重新托管                                                                                                                                                                                                                                                            |
| 每次连接先出现一批 404 再成功                   | 布局只满足"版本化路径"那条候选                                                                                                                                                                                                                                 | 把 `components/` 移到发布根                                                                                                                                                                                                                                                     |
| 失败但日志像网络问题                            | 打不开发布根（DNS/证书/防火墙）                                                                                                                                                                                                                                | 先在本机 `curl` 发布根确认可达                                                                                                                                                                                                                                                  |

---

## 6. 安全与隐私

- **不中继**：客户端直连你配置的发布根；本项目没有中间服务器转发你的连接或数据。
- **下载位置可见**：ZCode 不给资产请求添加设备标识、账号或 Cookie。选择 SSH 远端下载时，本机仍获取清单并用 HEAD 查询组件大小，组件正文由远端的 `curl` 或 `wget` 获取。托管方因此可能同时看到本机和远端的请求。
- **版本号可见**：请求路径含版本号，托管方理论上能从访问日志看出"某 IP 在用哪个 CE 版本"；自托管时这一暴露由你掌握。
- **SSH 主机密钥未校验**：当前实现不读 `known_hosts`、不校验主机指纹。**连接前请自行确认目标主机身份**
  （例如先在终端用 `ssh` 连一次并核对指纹，或用固定 IP / 内网可信链路）。
- **凭据**：密码/私钥口令只存在于连接过程与内存态，不写入日志明文。
- **账号同步**：只连接可信设备。同步模型配置时，目标 Host 会保存登录材料以供该环境使用，不转发项目令牌或项目定位缓存。普通手机 Web 会话没有此同步写入接口。
- **隧道场景要 TLS**：如果你用隧道/自建服务承载资产，请使用 `https`；明文链路可被替换（客户端只接受 http/https，
  但 https 才能防中间人）。
- **`~/.ssh/config`** 只以 `ssh -G`（只解析、不建连）读取别名，用于回填主机/端口/用户名/私钥路径；
  **不解析 `ProxyJump`、`IdentityAgent`**。

---

## 7. 已知限制

1. 远端必须是 POSIX shell 环境（Windows 远端明确拒绝）。
2. 资产必须按客户端版本生成；清单 `appVersion` 与客户端版本不等会被拒绝。
3. `prepare:remote-assets` 的输出目录固定在 `packages/desktop/mock-cdn`（不可重定向）；装配脚本可用 `--out` 指定输出。
4. 生成过程没有事务性：中途失败会留下"半个 release 目录"，重跑会复用已存在文件；怀疑产物陈旧时删掉
   `packages/desktop/mock-cdn/releases/<版本>` 重跑。
5. 远程工作区**不承载浏览器操作 / 电脑控制能力**：浏览器操作依赖桌面宿主注入的
   `browserControlPort`（远端 SSH/Docker 链路不提供），电脑控制还需要 CUA Helper、原生驱动与
   `zcode-cua-plugin` 插件资产（都不随远端资源下发）。远端 glm 组件随包带 browser-use 的
   **插件正文**与 node_repl 宿主（上游布局），但其在远端不可执行；远端插件合同
   （`packages/server/src/remote/zcodeAgentOfficialPluginAssets.ts`）是**下限**语义，
   只钉 browser-use 内容资产，宿主与其余内容插件由预构建侧的完整性清单兜底
   （`scripts/prepare-prebuilds.mjs` 的 `remoteOfficialPluginRequiredPaths`）。
6. **Docker**：§5.2 使用独立的 rootless Docker 守护进程、私有 Unix 套接字、`vfs` 和本地 glibc 镜像，容器禁用网络（`--network none`）。测试环境仅映射一个用户和组，为此单独挂载了私有 `devpts`。这不是默认容器配置，也不是普通 Docker 安装的要求。精简镜像除 POSIX shell 和部署工具外，还需包含 Node 依赖的动态库；缺少 `libdl.so.2` 时即使部署成功，握手前也会以 127 退出。
7. **WSL：未实测**。`packages/server/src/remote/wsl-backend.ts` 与 `wsl-detect.ts` 硬性要求
   `process.platform === "win32"`（要调 `wsl.exe`）⇒ 只能在 **Windows 客户端**上验证，Linux/macOS 主机无法实测。
   验证条件：一台 Windows 客户端，或 CI 的 `windows-latest` runner 并且已启用 WSL2 且有发行版。
   静态核查结论（供参考，不等于验证）：WSL 的 Windows 专属假设（`wsl.exe` 调用、UTF-16LE 输出解码、
   `wsl.exe -- bash -lc` 的参数重组）**全部落在 WSL 后端内部**，不扩散到资产层；WSL 内的远端是 Linux，
   需要的是与客户端版本匹配的 `linux-x64` 或 `linux-arm64` 资产，因此**缺少 win32 平台类不影响 WSL 远端**。
8. **远端必须是 glibc（musl 不可用）**：连接时**在部署资产之前就拦断**，不是「连上再报错」。

   **先确认你的远端**（在远端上跑，任一条即可）：

   ```bash
   cat /etc/os-release          # Alpine 会显示 ID=alpine
   ls /lib/ld-musl-*.so.1       # 有输出 ⇒ 这是 musl（Alpine 系）
   ls -l /lib64/ld-linux-x86-64.so.2   # 有输出 ⇒ 这是 glibc（Debian/Ubuntu/RHEL 系）
   ```

   **为什么整块不可用（2026-09-24 实测，不是预期）**：自托管资产里的 `node` 是 **glibc 动态链接**
   （解释器 `/lib64/ld-linux-x86-64.so.2`），Alpine 没有该解释器 ⇒ 直接
   `cannot execute: required file not found`（退出码 127）。
   即使**换上 musl 版 Node** 能起来、能握手，也仍然不可用：`pty.node` 是 glibc 构建，在 musl 上**能加载**，
   但建终端时原生 `fork()` 会**段错误**（实测 exit 139 / core dumped）—— 该崩溃**不可捕获**，
   会把整个远端 `zcode-server` 进程一起带走；另有 `bfs`/`ugrep` 两个搜索工具是 glibc 二进制、在 musl 上无法执行。
   （详见 `.local/reports/remote/remote-providers/MUSL-COST-VERIFICATION.md` 的组件表与运行时判定。）

   **替代做法**（任选其一）：把远端换成 glibc 发行版的默认 tag（`ubuntu:24.04`、`debian:bookworm`、
   `rockylinux:9` 等），或换一台 glibc 远端机器；不要在 Alpine 上继续排障。

   判定方式（供自建者核对）：连接时按**文件系统标记**判 libc（`detect()` 的同款风格）—— 命中 glibc loader/
   `libc.so.6` 即放行；只有 glibc 未命中**且**命中 musl loader 或 `/etc/alpine-release` 时才拦断；
   判据不足时放行并留日志（fail-open，不误伤未知发行版）。

9. 桌面端以外的客户端（Web）**没有**远程工作区入口。
