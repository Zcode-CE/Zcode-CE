# 社区版发布

安装请看 [README](../../README.md)。发布结果以 [GitHub Releases](https://github.com/Zcode-CE/Zcode-CE/releases) 中可下载的文件为准。源码版本、Git 标签、Actions 构建和已公开的包是四种不同的状态。

## 版本号

根 `package.json` 是桌面版和无头分发包的版本来源。与[上游基线](../development/upstream-sync.md)对齐时按意图选版本，不能据版本号推断功能齐全。

- `X.Y.Z-ce.N`：该上游基线上的社区版。
- `X.Y.Z-ce.N.fix.M`：修复已发布版本的缺陷，不扩展能力范围。
- `X.Y.Z-alpha.ce.N`：预览版，不能替代稳定下载。

标签是 `v` 加完整版本号。上游标签不在 CE 仓库发布，已推送的版本标签不重指。仓库内独立工具包按各自的发布周期管理。

## 发布一个版本需要哪些产物

- 桌面安装包：[release.yml](../../.github/workflows/release.yml) 负责 Windows x64、Linux x64 和 macOS Apple 芯片（arm64）的构建和验收，包含对应平台的更新清单、校验文件和必要的增量更新文件。任一目标失败都不能用残缺的矩阵发布。macOS 的 `.dmg`、`.zip` 和 `latest-mac.yml` 必须对应 `darwin-arm64`。
- [发布说明](../../release-notes.md)：中文在前、英文在后。写变化、升级条件和已知限制，不列内部任务号或提交清单。说明对用户可用的能力，标明没有实际验证的平台。
- [无头分发包](headless-server.md)：npm 包名 `zcode-ce`，发布到 `next`。仅配置 `ZCODE_DIST_BASE_URL` 时才分发含安装站点地址的产物。Docker 镜像由用户本地构建。
- [远端资源](remote-assets-cdn.md)：校验过的资源作为工作流产物保存；发布到对象存储需单独选择。客户端的 `ZCODE_REMOTE_ASSET_CDN_BASE_URL` 和 `ZCODE_CDN_BASE_URL` 都指向可直接读取资源的发布根。

从 `4.2.0-ce.1.fix.1` 起不再发布 Intel Mac 桌面安装包，也不安排 Intel Mac 原生 CI 验收。保留[历史安装包](https://github.com/Zcode-CE/Zcode-CE/releases/tag/v4.2.0-ce.1)和[本地源码构建入口](ci.md#桌面包验收)，不保证新版本能在 Intel Mac 上运行。此策略不改变 macOS x64 远端资源和无头包的终端载荷。

## 发布一个版本

1. 更新根版本和发布说明，执行 `pnpm licenses:notices`，检查第三方声明及[许可证登记](../../third-party/copied-components.json)。本地运行 `node scripts/licenses.mjs check --strict`，解决列出的材料缺口后再打标签或上传远端资源。仅构建排障包不代表允许分发。
2. 执行 `pnpm verify:pre-push`，按 [CI](ci.md) 做安装与升级验证。先推代码，确认同一提交的 CI 通过。需要默认支持远程工作区时，从该提交单独[发布并核验同版本远端组件](remote-assets-cdn.md#12-用-github-actions-手动发布)。推送标签不会上传这些组件。
3. 发布者确认 `origin` 指向 `Zcode-CE/Zcode-CE`，核对候选标签和 npm 精确版本均未占用。预览标签会生成 GitHub Pre-release，安装包仍用正式应用身份，npm 发布成功后 `next` 也会指向预览版。确认这些影响后，只推送本次标签。

   ```sh
   version=$(node -p "require('./package.json').version")
   git tag "v$version" <已通过-CI-的提交>
   git push origin "refs/tags/v$version"
   ```

4. 查看 [Release 运行记录](https://github.com/Zcode-CE/Zcode-CE/actions/workflows/release.yml)。核对 GitHub 版本、预览标记、各架构下载及更新清单，验证 npm 精确版本能启动。不以打出标签、生成草稿或上传 Actions artifact 代替交付。
5. 稳定包公开后，按 [AUR 维护说明](../../aur/README.md) 从实际 pacman 文件计算摘要并生成 `.SRCINFO`。核对发行页和安装入口后再更新渠道。

同一版本的失败重跑见 [CI 故障处理](ci.md)。若修复必须改源码，使用新版本，保留失败记录。

## 应用身份与更新

| 身份 | 应用 ID                    | 显示名           | Linux 可执行文件   |
| ---- | -------------------------- | ---------------- | ------------------ |
| 正式 | `dev.zcode.app.ce`         | ZCode-CE         | `zcode-ce`         |
| 预览 | `dev.zcode.app.ce.preview` | ZCode-CE Preview | `zcode-ce-preview` |

由 `desktop-product-identity.mjs` 解析身份。`ZCODE_ENV=test` 使用预览身份并为产物加 `_TEST`；生产构建可用 `ZCODE_PREVIEW_IDENTITY=1` 切换身份。版本后缀本身不切换身份。两种身份共用[用户数据目录](data-layout.md)，验证升级时用隔离目录，不要让两个实例同时迁移同一份数据。

Linux 的 deb、rpm 用 CE 维护者确认的公开邮箱，发布时检查实际包的 `Maintainer` / `Packager` 字段；Arch 使用社区问题入口。联系方式在 `packages/desktop/electron-builder.config.js` 维护。

在目标发行版上按默认依赖和签名策略安装稳定版，再升级候选包。记录安装工具和实际校验策略：RPM 6 的 `_pkgverify_level=all` 会拒绝未签名包，DNF 允许安装本地包不证明包有可信签名。不要修改用户的系统验证策略。验收范围见[桌面包验收](ci.md#桌面包验收)。

Linux 桌面条目和图标用同一身份名。AppImage 只写本身份的用户条目和图标；已有系统安装时优先使用系统项，不接管用户自定义条目或符号链接。两种身份共用 `zcode://`，登录前确认系统默认打开的是当前应用。

默认更新源是社区版 GitHub Releases；自托管更新通过 `ZCODE_UPDATE_FEED_URL` 或 `--zcode-update-feed-url` 指定 HTTPS 地址。Windows 未签名，macOS 使用临时签名、未经公证，默认手动更新。分发前核对[签名策略](code-signing-policy.md)。
