## 中文

ZCode-CE 4.2.0-ce.1 是基于上游 4.2 的社区正式版，重点改进历史会话恢复、机器人审批和多端协作。

### 升级前

- **首次启动前请退出桌面端、CLI 和后台服务，完整备份数据。** 不同版本默认共用数据。除了 `~/.zcode/`，请备份自定义数据目录、另行指定的会话库，并保留原凭据密钥或重新登录方式。
- 启动时会话库升级到 `0027`。新会话记录所属项目，旧会话不自动归入项目。只支持 `0026` 的版本无法打开新库，3.17.x 也无法读取新加密的凭据。**回退需恢复升级前的完整备份**，备份后的改动不会自动合并。
- npm 通过 `next` 分发，`latest` 可能指向旧版。用 `npm view zcode-ce dist-tags` 核对版本；需要固定本版时指定 `zcode-ce@4.2.0-ce.1`。无头部署请保留原密钥，新部署先[配置凭据密钥](https://github.com/Zcode-CE/Zcode-CE/blob/main/docs/operations/headless-server.md#5-凭据与数据目录)。
- 项目技能目录和文件必须在工作树内。要继续使用工作树外的共享技能，请在用户配置的 `skills.roots` 中添加其目录。
- 使用脚本入口的工作区钩子需要重新确认信任。之后脚本内容变化也会要求重新确认。

### 变化与修复

- 导入历史会话后立即重启，任务列表也能补回记录。重启不会把旧会话误报为刚完成的任务。
- 个别无法读取的记录可单独标出。恢复对话时保留文字分段和工具调用顺序，桌面和远控同时查看时不再重复显示同一次工具更新。
- 从列表移除工作区后，连接同一主机的各端都会隐藏它。已打开的标签页和数据保留，重新打开工作区即可恢复显示。
- 网页远控只列出当前连接。轮换令牌不会断开已连接的浏览器；要停止访问，请同时断开连接。
- 机器人绑定码只能兑换一次，旧码不能恢复已撤回的工作区权限。用按钮、`/approve` 或 `/deny` 处理过的请求不会重复生效。
- 定时任务和「立即运行」的结果只在工作台查看，不转发到已绑定的聊天。派发期间暂停任务，迟到的回执不会再让任务自动启用。

### 数据与工具

- 桌面端优先把凭据密钥放在系统凭据库；首次设置时若系统库不可用，可使用本机私有密钥文件。
- 退出共用数据目录的应用后，可用 `zcode credentials inspect` 检查登录凭据。`recover` 和 `clear-accounts` 需要在终端单独确认，写入前会备份原件。请先尝试找回原密钥。
- 切换桌面数据目录前，请先停止 Web 服务并退出共用目录的其他实例。确认后应用会关闭窗口、复制数据并验证凭据，再重启。原件保留，已有数据的目标不会被覆盖。取消清除数据也不会退出套餐页。
- MCP 连接默认按会话隔离。可以在表单或 JSON 中指定同一工作区共享；切换后需重新确认信任。
- 已启用目录中的技能发生变化后，下一轮输入或调用就能读取新内容。MCP 服务断开后不再展示已失效的工具。
- 桌面启动后会重新检查更新，不会把遗留的版本说明当成可安装的更新。Linux 下正式版和预览版使用各自的桌面条目和图标。
- 读取凭据失败时保留原数据。导出的诊断包会跳过二进制和无法解码的日志，并列出跳过原因及数量。
- 一个输入框最多可添加 10 个附件。预览 SVG 时可下载原文件或添加到聊天。模型能否处理附件仍取决于供应商。
- Git 自动读取不运行仓库配置的外部转换。修复了 `uniq` 写出文件被误判为只读、中文链接末尾标点进入预览地址及截断文字导致部分模型拒绝请求的问题。
- 前台写入记忆文件与其他文件遵循同一权限规则。按平台扩展名识别的可执行文件打开前需要确认，默认取消；无扩展名的可执行文件不触发该提示。工作流脚本、窗口导航、自定义 CA 校验及日志脱敏也有改进。
- 过长的技能描述会截短并告警，正文和源文件不变。SSH 上传中断会返回错误，取消重连后不会再接入旧连接。
- 修复 Windows 建锁时偶发的权限错误和搜索工具解包失败。修复 macOS 内置终端无法启动的问题，安装包只保留目标平台的凭据库。

### 已知限制与反馈

- Linux x64 已验证本地会话导入、重启和重新打开。Windows 和 macOS 的安装、升级和系统凭据库恢复，跨版本回退、手机与电脑同时操作及在线模型仍需实机验证。
- 首次连接 SSH、WSL 或 Docker 工作区需要与客户端版本一致的远端组件。发布根缺少对应清单时无法自动安装。
- 社区版不含官方浏览器扩展和账户加油包，未覆盖上游全部新增模型。
- [提交反馈](https://github.com/Zcode-CE/Zcode-CE/issues/new)时请附版本、系统和架构、出错前的操作、预期与实际结果。升级问题请注明原版本。请勿公开密钥、带令牌的链接、完整日志或会话内容。

## English

ZCode-CE 4.2.0-ce.1 is a stable community release based on upstream 4.2. It improves conversation recovery, bot approvals and collaboration across devices.

### Before upgrading

- **Quit the desktop app, CLI and background services and make a full backup before first launch.** Versions share data by default. Back up `~/.zcode/` and any custom data or session database locations. Keep the original credential key or a way to sign in again.
- Startup upgrades the session database to `0027`. New sessions record their project. Existing sessions are not reassigned. Versions that only support `0026` cannot open the upgraded database, and 3.17.x cannot read newly encrypted credentials. **Rolling back requires your full pre-upgrade backup.** Later changes are not merged automatically.
- We publish to the npm `next` tag. `latest` may point to an older version. Check `npm view zcode-ce dist-tags` or pin `zcode-ce@4.2.0-ce.1` for this release. Keep the original key on headless servers. For new deployments, [configure a credential key](https://github.com/Zcode-CE/Zcode-CE/blob/main/docs/operations/headless-server.md#5-凭据与数据目录) first.
- Project skills must stay within the working tree, including linked folders and files. Add external shared folders to `skills.roots` in your user settings.
- Review workspace hooks with script entry points again. Changes to script contents also require renewed trust.

### Changes and fixes

- Imported conversations reappear in the task list even if you restart immediately after importing. Restarting no longer reports old sessions as newly completed.
- Individual unreadable entries can be flagged separately. Restored sessions preserve text blocks and tool order. Desktop and remote clients no longer show the same live tool update twice.
- Removing a workspace hides it on all clients connected to the same host. Open tabs and data stay intact. Reopen the workspace to show it again.
- Web control lists active connections only. Rotating the token does not close existing connections. Disconnect them separately to end access.
- Bot pairing codes are single-use and cannot restore revoked workspace access. An approval handled by a button, `/approve` or `/deny` cannot take effect twice.
- Scheduled runs and Run now keep results in the workbench, even when a chat is linked. A late acknowledgment no longer re-enables a task paused during dispatch.

### Data and tools

- The desktop app prefers the system credential store for the encryption key. If unavailable at initial setup, a private local key file can be used.
- Quit apps sharing the data folder before running `zcode credentials inspect`. Try restoring the original key first. Both `recover` and `clear-accounts` require separate terminal confirmation and back up the original before writing.
- Stop the web service and quit other instances before changing the desktop data folder. After confirmation, the app closes its windows, copies data, verifies credentials and restarts. It keeps the original and refuses to overwrite an existing data set. Canceling a reset also preserves the plan page sign-in.
- MCP connections are isolated per session by default. You can enable sharing within a workspace in the form or JSON. Changing isolation requires renewed trust.
- Changes to skills in enabled directories are picked up on the next turn or invocation. Disconnected MCP servers no longer advertise stale tools.
- Desktop checks for updates again on startup instead of treating cached release notes as a ready installer. On Linux, production and preview builds have separate desktop entries and icons.
- Failed credential reads leave the original data intact. Diagnostic archives skip binary and undecodable logs and list the counts by reason.
- Attach up to 10 files per message. Download the original SVG or add it to chat from the preview. Supported formats still depend on the model provider.
- Automatic Git reads skip external conversions. Fixed file-writing `uniq` commands being classified as read-only, trailing Chinese punctuation in preview links and requests rejected by some models after text truncation.
- Foreground memory writes follow normal file permissions. Files identified as executable by their platform-specific extension require confirmation, with Cancel as the default. Extensionless executables do not trigger this prompt. Workflow isolation, window navigation, custom CA validation and log redaction have also been tightened.
- Long skill descriptions are shortened with a warning. Source files and skill bodies remain intact. Interrupted SSH uploads now report a failure, and canceled reconnects cannot restore a stale connection.
- Fixed intermittent lock errors and search tool extraction on Windows. The built-in terminal now starts on macOS, and packages include only the credential module for the target platform.

### Known limitations and feedback

- Local session import, restart and reopening were verified on Linux x64. Windows and macOS installation, upgrades and credential recovery still need testing on target systems, as do rollback, simultaneous phone and desktop use, and live model providers.
- First-time setup for SSH, WSL and Docker workspaces needs remote components matching the client version. Automatic installation fails if the distribution server lacks that version's manifest.
- The community edition does not include the official browser extension or account add-ons, and does not support every new upstream model.
- When [reporting an issue](https://github.com/Zcode-CE/Zcode-CE/issues/new), include the version, OS and architecture, steps, expected result and actual result. For upgrades, include the previous version. Omit keys, token-bearing links, full logs and private conversations.
