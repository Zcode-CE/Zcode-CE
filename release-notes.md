## 中文

ZCode-CE `4.2.0-ce.1.fix.1` 修复了登录后识别不到 Coding Plan、用过官方版的用户升级后无法启动，以及无头服务停止后端口仍被占用的问题。

### 修复内容

- **登录后 BigModel 仍显示「未连接」**：BigModel 和 Z.AI 账号套餐改用短期项目令牌查询订阅、读取额度和发送模型请求。切换账号后不会沿用上一账号的令牌。手填 API Key 的连接独立保留。
- **升级后提示数据库由更新版本写入**：现在能识别官方 `3.17.1` 写入的任务分组记录，包括后来又用过 CE `3.17.2-ce.1` 的数据目录。保留任务分组、排序和置顶状态。遇到未知格式或校验失败仍会停止启动，以免写坏数据。
- **无头 Web 服务**：结束 `zcode --web` 进程后可以在同一端口重新启动，Windows 强制结束进程也不会留下独立的 HTTP 服务。

**macOS 下载变化**：从本版起，桌面安装包只提供 Apple 芯片版（`darwin-arm64`）。Intel Mac 可获取[上一版 `darwin-x64` 安装包](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1)，其中不含本次修复。连接到 Intel Mac 的远程工作区不受影响。

### 如何升级

1. **退出桌面端、CLI 和后台服务，完整备份 `~/.zcode/`、自定义数据目录和另行指定的会话库，保留原凭据密钥。** 如果打不开应用，请从本页下载对应平台的安装包，直接覆盖安装。不要删除 `tasks-index.sqlite` 或修改迁移记录。
2. 从 `3.17.x` 升级时，会话库会升级到 `0027`。旧版无法读取升级后的会话库和新加密的凭据；回退需要[恢复升级前的完整备份](https://github.com/Zcode-CE/Zcode-CE/blob/main/docs/operations/data-layout.md)。从 `4.2.0-ce.1` 升级不增加会话库迁移。
3. 如果套餐仍未连接，请重新登录对应账号。独立 CLI 若只保留了来源不明的旧密钥，请重新登录或明确选择手填密钥。使用 SSH、WSL 或 Docker 工作区时，请同步更新远端服务；旧服务可能拒绝同步模型配置。

### 验证范围与反馈

Linux x64 已用历史版本的迁移程序验证升级和重复启动，并用本地测试服务验证套餐状态、额度和模型请求。尚未用真实付费账号验证线上服务，也未实测 Windows 或 macOS 安装升级。

如仍无法启动，请复制诊断信息并[提交反馈](https://github.com/Zcode-CE/Zcode-CE/issues/new)，注明系统、升级前的版本和是否用过官方版。请勿上传数据库、密钥或完整日志。

## English

ZCode-CE `4.2.0-ce.1.fix.1` fixes Coding Plan detection after sign-in, startup failures with data previously used by the official app, and ports left in use after stopping the headless Web server.

### Fixes

- **BigModel still showed “Disconnected” after sign-in.** BigModel and Z.AI Coding Plans now use short-lived project tokens for subscriptions, quota checks and model requests. Switching accounts invalidates the previous account’s token. Manually entered API keys remain separate.
- **Startup reported that a newer version had written the database.** The app now recognizes task grouping records written by the official `3.17.1` release, including in data directories later used by CE `3.17.2-ce.1`. Task groups, ordering and pins are preserved. Startup still stops on unknown formats or failed integrity checks to protect your data.
- **Headless Web server.** You can restart `zcode --web` on the same port after stopping it. Even forcibly ending the process on Windows no longer leaves a separate HTTP server running.

**macOS downloads:** Starting with this release, desktop packages are available only for Apple silicon (`darwin-arm64`). The [last Intel Mac build](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1) does not include these fixes. Remote workspaces on Intel Macs are unaffected.

### How to upgrade

1. **Quit the desktop app, CLI and background services. Back up `~/.zcode/`, any custom data directories and any separate session databases. Keep the original credential key.** If the app will not open, download the installer for your platform from this page and install it over the existing version. Do not delete `tasks-index.sqlite` or edit migration records.
2. Upgrading from `3.17.x` migrates the session database to `0027`. Older versions cannot read the upgraded database or newly encrypted credentials. To roll back, [restore your full pre-upgrade backup](https://github.com/Zcode-CE/Zcode-CE/blob/main/docs/operations/data-layout.md). There is no additional session database migration from `4.2.0-ce.1`.
3. If your plan still appears disconnected, sign in again. If the standalone CLI has only an old key of unknown origin, sign in again or explicitly select manual key entry. For SSH, WSL or Docker workspaces, update the remote service too. Older services may reject model configuration sync.

### Verification and feedback

On Linux x64, we verified upgrades and repeated startups using migration code from earlier releases. We tested plan status, quota and model requests against a local test service. Live paid accounts and Windows and macOS installer upgrades have not been verified.

If startup still fails, copy the diagnostics and [report the issue](https://github.com/Zcode-CE/Zcode-CE/issues/new). Include your OS, previous version and whether you used the official app. Do not upload databases, keys or full logs.
