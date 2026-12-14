<img align="right" src="public/logo/icons/128x128.png" width="72" height="72" alt="" />

# ZCode-CE

简体中文 · [English](README.en.md) · [问题反馈](https://github.com/Zcode-CE/Zcode-CE/issues) · [讨论区](https://github.com/Zcode-CE/Zcode-CE/discussions)

ZCode-CE 是 [ZCode](https://github.com/zai-org/ZCode) 的开源社区版。你可以在桌面、终端或浏览器里打开项目，让 AI 读代码、修改文件、运行命令和测试。

[安装桌面版](#安装) · [使用终端或浏览器](#无头服务器cli--docker) · [从源码运行](#开发与运行) · [已知限制](#已知限制)

## 安装

### 桌面应用

打开[最新稳定版](https://github.com/Zcode-CE/Zcode-CE/releases/latest)，在 Assets 中按系统和处理器选择安装包。无需安装 Node.js 或下载源码。试用预览版请在[全部版本](https://github.com/Zcode-CE/Zcode-CE/releases)中查找标有 **Pre-release** 的版本，先读升级说明。

- Windows x64：运行 `.exe` 安装程序。安装包[未签名](docs/operations/code-signing-policy.md)；遇到 SmartScreen 提示时，先核实下载来源，再选「更多信息」→「仍要运行」。
- macOS（Apple 芯片）：下载 `darwin-arm64` 的 `.dmg` 或 `.zip`。应用采用临时签名，未经公证。首次打开若被 Gatekeeper 拦截，请核实来源后在「系统设置 → 隐私与安全性」中允许打开。更新需手动下载。
  - Intel Mac：自 `4.2.0-ce.1.fix.1` 起不再提供新桌面包。可下载[最后一个 Intel 版本](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1)或尝试[从源码构建](docs/operations/ci.md#桌面包验收)，新版本不保证兼容。
- Linux x64：选择 `.deb`、`.rpm` 或 `.pkg.tar.zst`，也可以给 `.AppImage` 添加执行权限（`chmod +x`）后直接运行。Arch 用户可从 AUR 安装 [zcode-ce-bin](https://aur.archlinux.org/packages/zcode-ce-bin)。

社区稳定版、预览版和官方 ZCode 默认共用会话、凭据和设置。**不要让多个客户端同时写入同一份数据。** 首次启动新版本前先[完整备份](docs/operations/data-layout.md#备份)。升级数据库后，仅重装旧版可能无法回退。

### 第一次对话

1. 选择「打开项目」，打开一个你信任的项目目录。
2. 在「模型设置」中登录已有账号，或选择「添加供应商」，按供应商要求填写 API 地址和密钥。添加并启用模型后，可用「测试模型」检查连接。
3. 回到对话，选择模型，试着问：「这个项目从哪里启动？请列出入口文件和测试命令，先不要改文件。」

Agent 以运行它的系统账号权限操作文件和进程，工作区不是系统沙箱。批准工具调用前，请核对执行位置、命令和影响范围。

### 无头服务器（CLI / Docker）

不装桌面应用也能使用工作台。Agent 在启动服务的机器上运行，浏览器可以在本机、另一台电脑或手机上。网页端不接管桌面会话，不共享桌面端的 SSH 或 Docker 连接，也不提供桌面自动化和内嵌浏览器。

#### npm

推荐使用 Linux x64（glibc）和 Node.js 24 或更高版本。首次部署先[配置凭据密钥](docs/operations/headless-server.md#5-凭据与数据目录)，升级时沿用原密钥。

`next` 可能指向预览版，`latest` 也不一定对应 GitHub 稳定版。用 `npm view zcode-ce dist-tags` 核对版本。要保持当前版本，请把下方 `@next` 换成 `@` 加上确切版本号。在项目目录中运行：

```bash
npx zcode-ce@next --web --no-open
```

打开终端打印的 `Local` 地址，通常是 `http://127.0.0.1:3030/`。端口被占用时会自动换一个。工作区默认为当前目录，可用 `--workspace` 指定其他目录。按 `Ctrl+C` 停止服务。

只用终端时，运行 `npx zcode-ce@next`。首次运行会下载并解包原生依赖。

#### 从其他设备访问

默认只监听本机回环地址，不启用令牌。要让同一可信局域网内的手机访问，在启动命令后加 `--host` 和服务器的局域网 IP。非回环监听必须启用令牌，CLI 默认自动生成，也可用 `--token` 指定。

**带令牌的链接能让持有者读写文件、执行命令。** 只在自己的设备上打开，不要分享链接或含令牌的日志。明文 HTTP 仅适合本机或可信局域网；跨网络访问请使用加密隧道或 [TLS 反向代理](docs/operations/headless-server-reverse-proxy.md)，并为转发的服务启用令牌。

#### Docker

在 Linux x64（glibc）上安装[开发工具](#开发与运行)、Docker BuildKit 和 Compose 2.17 或更高版本。镜像在本地构建，先在仓库根目录准备发行包：

```bash
pnpm install --frozen-lockfile
pnpm build:zcode --allow-placeholder-base-url
```

按 [Docker 部署指南](docs/operations/headless-server-docker.md)第一节准备可写的 `./workspace` 和只读的令牌、凭据密钥文件。首次部署时分别生成访问令牌和凭据密钥，升级时保留它们。只挂载需要的项目目录，不要挂载整个主目录。

```bash
docker compose up -d --build --wait
```

默认只向宿主机回环地址发布端口。用 `./.zcode-docker/tokens.txt` 中的访问令牌替换 `<访问令牌>`，在本机浏览器打开 `http://127.0.0.1:3030/?token=<访问令牌>`。不要把凭据密钥填入网址。

## 关于本项目

ZCode-CE 由社区独立维护，不是 Z.ai 或智谱的官方发行版。社区版不代理或转售模型服务。客户端支持查看套餐额度和领取可用权益；账号、额度和计费由 [Z.ai / 智谱](https://z.ai/) 或你选择的供应商管理。

已发布的功能以 [Releases](https://github.com/Zcode-CE/Zcode-CE/releases) 为准。根目录 [package.json](package.json) 记录源码版本，可能领先于安装包。[上游同步台账](docs/development/upstream-sync.md) 区分已移植、部分移植和仅核对过的功能。

### 与官方发行版的差异

- [隐私](docs/development/telemetry.md)：移除官方遥测、性能监控和远程崩溃上报。登录、模型调用和计费仍会联系相应服务，官方计费请求使用设备标识。
- [反馈与诊断](docs/community/feedback.md)：默认在浏览器打开预填的 GitHub Issue，由你检查后提交。也可改用自定义地址或关闭反馈入口。
- [网页远控](docs/development/web-remote-control.md)：浏览器直连自托管服务，不经过云中继。另有默认关闭的 [IM 机器人](docs/development/bot-management-ui.md)，可在桌面端绑定渠道、授权工作区和设置命令白名单。
- [工具与权限](docs/development/tool-policy.md)：审批时显示授权范围。危险命令即使允许记住，也只匹配该条命令。[自主模式](docs/development/guarded-mode.md)会在执行命中危险规则的命令前请求确认。MCP 的 `disabledTools` 可停用单个工具，插件则按整包启停。
- [Office 插件](docs/development/office-plugins.md)：内置工具可生成 `.docx`、`.pptx`、`.xlsx` 并检查文件结构。核对版式、重算公式或转为 PDF 时，可使用已有办公软件或 LibreOffice。
- [PDF 插件](docs/development/pdf-plugins.md)：可从头生成带中文、表格和页码的 PDF，嵌入系统字体并检查文本和字体。缺字或校验失败时不输出文件。暂不支持 LaTeX 和数学公式排版。

## 已知限制

- 桌面平台：Windows 和 macOS 安装包尚未在真机上完成全面回归。签名和更新方式见[安装](#安装)。
- [桌面自动化](docs/development/computer-use.md)：Computer Use 默认关闭，使用开源驱动。Windows 正式支持；macOS 需授予辅助功能和屏幕录制权限。Linux 为实验性，已在 X11、Sway 和 KDE Wayland 上验证。Wayland 无法按窗口截图，但仍可操作界面元素。GNOME 未完整验证。
- [手机浏览器](docs/development/web-remote-control.md)：窄屏下发送和停止按钮偏小，输入区可能错位，软键盘避让未在真机验证。手机和电脑可以分别连接，但同时操作同一会话的结果未经验证，建议一次只在一端输入。
- CLI 和网页服务：正式支持 Linux x64（glibc）。Alpine / musl 上可启动服务和面板，但内置终端不可用。其他系统的验证范围及 Windows 令牌轮换限制见[平台说明](docs/operations/headless-server.md)。
- [远程工作区](docs/development/remote-workspace.md)：SSH、Docker 和 WSL 目标需要 POSIX shell 和对应版本的运行时，支持 x64、arm64 的 Linux（glibc）和 macOS，不支持 Windows 或 Alpine 远端。Docker 工作区已实测；WSL 需要 Windows 客户端，尚未实测。常驻会话只在 SSH 上验证过。

远程运行时不随安装包分发。发布的桌面版默认从社区 CDN（`https://cdn.wsdaxl.tech`）下载。若缺少对应版本，或要自建发布点，可在桌面设置中填写「自定义远程资产 CDN 地址」，也可设置 `ZCODE_REMOTE_ASSET_CDN_BASE_URL`。Web 和 CLI 使用环境变量。

## 开发与运行

准备 Git，按 [mise.toml](mise.toml) 安装指定版本的 Node.js 和 pnpm。[Agent CLI 和运行时](apps/zcode-cli/) 随仓库提供。以下命令在仓库根目录执行。

### 初始化

```bash
pnpm bootstrap
```

这会安装依赖、准备本地桌面运行资源并构建相关包。仅安装依赖用 `pnpm install`。需要远程资源时，改用 `pnpm bootstrap:with-remote`（跳过桌面应用打包），或单独运行 `pnpm prepare:remote-assets`。

### 运行

- 桌面：`pnpm dev:desktop` 启动 Electron，默认连接生产服务；`pnpm dev:desktop:test` 连接测试服务。
- Web：`pnpm dev:web` 同时启动后端和前端，打开 Vite 打印的地址。
- Agent CLI：首次运行先用 `pnpm --filter "@zcode/cli..." build` 构建依赖，再用 `pnpm --filter @zcode/cli dev` 启动。
- 构建：`pnpm build` 构建各工作区包。生成[独立 CLI 和 Web 发行包](docs/operations/headless-server.md)时，先设置 `ZCODE_DIST_BASE_URL` 再运行 `pnpm build:zcode`。仅本地打包可改用上面的 Docker 构建参数。

### 数据与配置

默认会话库是 `~/.zcode/cli/db/db.sqlite`，凭据、任务索引和设置保存在 `~/.zcode/v2/`。`ZCODE_DATA_BASE_DIR` 只更改服务数据根，不会移动默认会话库。试用源码建议使用独立系统账户，参见[数据目录与回退](docs/operations/data-layout.md)。

### 验证

依次运行 `pnpm typecheck` 和 `pnpm typecheck:cli` 检查类型。其他检查包括 `pnpm lint`、`pnpm fmt:check`、`pnpm test` 和 `pnpm architecture:check --changed`。推送前可用 `pnpm verify:pre-push` 运行组合检查。

## 文档

- [文档索引](docs/README.md) · [本地开发](docs/development/local-setup.md) · [架构与模块边界](docs/development/architecture.md)
- [与开源上游的差异](docs/development/upstream-diff.md) · [官方发行版对照](docs/development/official-diff.md) · [后续计划](docs/development/backlog.md)
- [贡献指南](docs/community/contributing.md) · [发布流程](docs/operations/release.md)

## 致谢

- 界面和图标：[AI Elements](https://github.com/vercel/ai-elements)（Apache-2.0）、[shadcn/ui](https://github.com/shadcn-ui/ui) 和 [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme)（MIT）。
- 通信和命令补全：[VS Code](https://github.com/microsoft/vscode) 和 [Fig](https://github.com/withfig/autocomplete)（MIT）。
- 开发技能与描述：[agent-browser](https://github.com/vercel-labs/agent-browser)（Apache-2.0）、[agent-skills](https://github.com/vercel-labs/agent-skills) 和 [Superpowers](https://github.com/obra/superpowers)（MIT）。
- 文档与桌面自动化：[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）提供 Office 实现和自动化架构参考；[Cua](https://github.com/trycua/cua) 提供桌面驱动（MIT，含 MPL-2.0 组件）和安全设计参考。
- 接口和权限设计参考：[zcode-api](https://github.com/LX2000WASD/zcode-api) 的服务协议分析和 [Codex](https://github.com/openai/codex) 的应用级访问控制。

## 许可

本项目基于 [zai-org/ZCode](https://github.com/zai-org/ZCode)，采用 [Apache-2.0](LICENSE) 许可。参阅[第三方声明](THIRD-PARTY-NOTICES.md)、[复用组件清单](third-party/copied-components.json)和[功能说明与风险提示](NOTICE.md)。
