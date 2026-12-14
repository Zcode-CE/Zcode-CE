# 持续集成与发布检查

[CI](../../.github/workflows/ci.yml) 在主分支推送、PR 和手动触发时运行。[Release](../../.github/workflows/release.yml) 对版本标签和手动构建运行相同的工作区检查。Node 版本以 `mise.toml` 为准，pnpm 以根 `package.json` 为准。

## 构建命令

```sh
pnpm install --frozen-lockfile
pnpm verify:pre-push
```

检查覆盖工作区和 CLI 类型、Lint、格式、文档、许可、服务端和 Web 构建、测试与架构边界。先构建 `@zcode/server-cli`、`@zcode/server` 和 `@zcode/web`，使读取 `dist` 的测试实际使用当前产物。

普通 CI 和仅构建的手动任务校验第三方声明与所有登记输入。文件缺失、内容漂移或声明摘要不符都会失败。推送发布标签或手动选择上传远端资源时，Release 工作流还会在构建前运行 `node scripts/licenses.mjs check --strict`。许可标识不合规、待核验清单缺失或仍有未闭合义务时，桌面发布、npm 和远端资源上传都不能继续。处理方法见[许可登记](../../third-party/README.md)。

CI 另在干净的 Agent 输出目录执行 `node scripts/build-desktop-agent-cli.mjs`，检查 `apps/zcode-cli/packages/cli/dist/zcode.cjs` 非空。源码解析和打包解析不完全相同，类型通过不能替代这一步。真实 API 场景单独运行；来自 fork 和 Dependabot 的 PR 不获取凭据。

桌面打包示例：

```sh
pnpm bundle:desktop --os linux --arch x64 --publish never
```

明确传目标系统和架构。`bundle.mjs` 准备一次运行时资源，再构建应用、调用 electron-builder、检查产物。`--skip-prepare` 只适用于已备好同一目标载荷的目录。CI 的独立 `remote-assets` 作业生成并校验远端资源，桌面矩阵不重复生成本地模拟 CDN。

打包检查按目标而非宿主选择二进制：

- 搜索工具先核对归档 SHA-256，解包后检查文件格式和 CPU。Windows ZIP 不依赖 PowerShell 的解压重载；可在 Linux 校验 PE，但不能代替 Windows 执行。
- 桌面包须包含目标架构的 `node-pty`。macOS 在最后一次重打包后、签名前将 `pty.node` 同目录下的 `spawn-helper` 设为 `0755`；缺失或无法设置权限时构建失败。Apple 芯片的原生验收须通过包内终端的输入、输出与退出检查。
- keyring 的裁剪范围由主包声明的可选依赖决定，包括不在桌面目标列表中的 musl 变体。应用和 Agent 只带目标平台变体；发现混入或缺失时打包失败。

## 桌面包验收

在**一次性系统账户**和图形会话中运行。应用启动时会向系统注册 `zcode://`；改主目录不能隔离全部系统设置。Windows x64 和 macOS arm64 分别在本机架构上构建和验收，不用跨平台解包或转译结果代替。

```sh
# 与打包时使用相同的 ZCODE_ENV、ZCODE_PREVIEW_IDENTITY 和输出目录。
# 示例为 Apple 芯片；Windows 用 --os win --arch x64。
export ZCODE_ENV=production
pnpm bundle:desktop --os mac --arch arm64 --publish never
node packages/desktop/scripts/packaged-smoke.mjs --os mac --arch arm64 --isolated-account
```

Intel Mac 可在本机将上述命令的 `--arch arm64` 改为 `--arch x64` 尝试源码构建和验收。该目标不在[发行范围](release.md#发布一个版本需要哪些产物)内，不由 CI 验证。

GitHub 托管 runner 使用其临时账户。macOS 托管任务为凭据探测创建并解锁一次性用户钥匙串，测试结束后删除。其他环境须明确指定 `--isolated-account`，使用已解锁系统凭据库的一次性账户，不在日常账户执行。按下列顺序验收 electron-builder 的解包目录：

1. 对照目标系统、CPU、包内版本、构建提交和产品身份。使用临时主目录、服务数据、CLI 会话库和 Electron 用户数据，从包内可执行文件启动，检查窗口就绪日志、预加载桥和页面挂载。
2. 从 `resources/tools`（macOS 为 `Contents/Resources/tools`）执行 `rg`、`ugrep`，Unix 还要执行 `bfs`，核对实际匹配结果。用同一包的 Electron 从 `app.asar` 加载 `node-pty`，检查终端输入、输出和退出状态。
3. 在独立的测试服务名下确认随机账户为空，由包内 Host 侧的 `@napi-rs/keyring` 写入随机值，另起进程从 `glm/zcode.cjs` 的依赖目录读回。写入或读回失败也要尝试删除并确认条目消失，最后清掉临时目录。测试值不进入命令行、日志或生产密钥条目。

系统密钥库须已解锁。模块解析到包外、密钥库不可用、超时、读回不一致或清理失败都判失败，不用文件密钥替代。检查证明随包原生能力可用，不代表安装、升级、真实登录、历史凭据解密或终端界面交互已通过。

Linux 发布任务只执行启动门 `node scripts/desktop-startup-smoke.mjs --app-dir packages/desktop/dist/linux-unpacked`，`--data-dir` 仅用于专用测试目录。完整检查可用 `--os linux --arch x64 --isolated-account`，另需独立 D-Bus 会话及已解锁的 Secret Service。

### Linux 安装与升级

1. 在干净的 Debian 和 Fedora 系统上分别用 `apt install ./包名.deb` 和 `dnf install ./包名.rpm` 安装同一身份的公开稳定版，再用相同命令升级候选包。记录安装版本、启动入口和缺库情况。沿用系统签名策略，签名被拒时停止。能安装本地包不代表已验证发布者身份。
2. 检查安装后的可执行文件。正式版用 `ldd /opt/ZCode-CE/zcode-ce` 检查是否有 `not found`，缺库即不通过。
3. 在最小系统用 `apt install --no-install-recommends ./包名.deb` 验证全新安装。Electron 需要的 `libasound.so.2` 和 `libgbm.so.1` 应由 deb 的 `Depends` 拉取。

## 发布两段式

1. 各平台只构建，使用 `--publish never`，把安装包和更新文件上传为 Actions artifact。失败时保留构建日志。
2. 仅推送与根版本一致的 CE 标签才进入 `publish-release`。所有桌面目标成功后合并同一运行的产物，统一创建或更新 Release，再执行说明和无头包任务。预览版本标为 prerelease。

手动运行默认只验证和构建，即使选中标签也不发 GitHub Release 或 npm 包。只有显式选择 `upload_remote_assets` 才上传[远端资源](remote-assets-cdn.md)，上传使用本次已校验的产物，不重新构建。

## 发布状态

分别查看标签、[工作流记录](https://github.com/Zcode-CE/Zcode-CE/actions/workflows/release.yml)、[公开资产](https://github.com/Zcode-CE/Zcode-CE/releases) 和 `npm view zcode-ce dist-tags`。某一步成功不能证明其他渠道已更新。上传、认证、校验和启动失败都应使对应作业失败。

## 重跑已发布超过 2 小时的 tag

先判断缺的是安装包、说明还是 npm 发布。仅重跑失败的作业；桌面上传由 `gh release upload --clobber` 处理，不依赖 electron-builder 的发布时间窗口。已发布的 npm 版本不能覆盖，先查精确版本和摘要。需要修改代码时按[发布流程](release.md)用新版本。

## cross-platform.yml — 跨平台实测

[跨平台工作流](../../.github/workflows/cross-platform.yml) 每日 03:23 UTC 或手动触发。Windows、macOS、Linux 分别构建无头 tarball，从解包后的真实入口执行 smoke。占位基址只适用于本地验证和不带安装站点的包。范围和限制见[无头服务](headless-server.md)。

手动运行还会在 `windows-latest` 和 `macos-15` 分别构建并验收 Windows x64 和 macOS arm64 桌面包。按同一提交逐项核对结果，定时任务的成功不能证明桌面版通过。此工作流不发布。
