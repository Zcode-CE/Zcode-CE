# 无头服务器与 Web 面板

## 1. 这是什么

在服务器上运行 Agent，用浏览器访问工作区。也可以从桌面端启动[网页远控](../development/web-remote-control.md)。两种方式都提供自托管 Web 工作台，不接管桌面窗口，也不继承窗口中的 SSH 或 Docker 连接。

分发包的 `bin/zcode.mjs` 默认启动 TUI。`--web` 使用 `server/entry-http.js`、`web/` 和 `agent/` 启动 Web 工作台。无头归档和 npm 包不带桌面远控与远端工作区专用的 `server/remote/` 载荷，复用构建产物时也一样。

运行需要 Node 24 或更新版本。首次部署先准备[凭据密钥](#5-凭据与数据目录)。仅使用已发布版本可直接看 §6，容器部署见 [Docker 指南](headless-server-docker.md)。

## 2. 构建

安装工作区依赖后，在仓库根执行：

```bash
# 本地验证、Docker 或 npm：不发布安装站点
pnpm build:zcode --allow-placeholder-base-url

# 自托管：使用实际的发布根
pnpm build:zcode --base-url https://cdn.example.com/zcode/
```

版本默认取根 `package.json`。输出包括 `dist/zcode/install.sh`、`latest.json`、`releases/<版本>/zcode-<版本>.tar.gz` 和同目录 `sha256.txt`。仅重新打包已有构建时可加 `--skip-build`，它不会刷新 Web、服务端或 Agent 代码。

自托管站点用 `--base-url` 或 `ZCODE_DIST_BASE_URL` 指定长期可访问的根路径。占位基址只用于非站点构建，它不进入 tarball。无头站点与远程工作区运行时是两套资源，发布目录与保留策略见[远程资源 §14](remote-assets-cdn.md)。

## 3. 运行

在解包后的 `zcode/` 中执行：

```bash
node bin/zcode.mjs --web --no-open --workspace "$PWD"
```

默认监听 `127.0.0.1:3030`，端口占用时以启动日志为准。`--host` 和 `--port` 指定监听地址和端口；`--workspace` 指定工作区；`--open` 和 `--no-open` 控制是否打开本机浏览器。

`zcode --web` 进程直接持有 HTTP 和 WebSocket 监听端口。前台按 Ctrl+C 停止；强制终止该进程也会释放监听端口，不应留下独立的 HTTP 服务。强制终止不保证未完成的任务已保存。启动配置、工作区、鉴权与令牌重载规则不变。

使用访问令牌时，首次访问 `http://<host>:<port>/?token=<令牌>`，服务端校验后设置 Cookie。不要在截图、日志或共享命令中暴露链接。

## 4. 安全边界

持有访问权限的人能以服务进程的身份读写文件和执行命令。只给受信任的使用者开放访问。

1. 仅本机使用时保留回环监听。不通过云端中继；跨机使用可选择 SSH 隧道或 [TLS 反代](headless-server-reverse-proxy.md)。
2. 非回环监听必须有可用的令牌。`--no-token` 禁用启动器的单个令牌，不会禁用 `ZCODE_SERVER_AUTH_TOKENS_FILE` 中的有效令牌。没有可用令牌时，服务拒绝对外监听。
3. 回环服务登记了生效的 `ZCODE_SERVER_TRUSTED_PROXIES` 或 `ZCODE_SERVER_TRUSTED_HOSTS` 时也必须鉴权。仅设置可信来源会告警，不等于启用鉴权。端口映射、隧道或代理可能让回环端口对外可达，不能仅凭监听地址判断安全。
4. 公开访问应使用 HTTPS。明文 HTTP 会暴露访问令牌和 Cookie；服务启动及收到外部明文请求时会提示风险。令牌泄露后立即轮换。
5. `/bot/**` 使用独立的机器人密钥与限流计数。API 令牌限流不代表该来源的机器人回调也被封禁，反之亦然。回调域名仍需登记在 Host 白名单。见[机器人与远控](../development/web-remote-control.md)。

## 5. 凭据与数据目录

访问令牌保护 Web 入口，凭据主密钥保护存储的登录信息，两者不能互相代替。默认数据目录 `~/.zcode/v2` 与桌面端共用，不要并发迁移同一份数据。备份与回退见[数据目录](data-layout.md)。

无头部署不会自动生成主密钥。首次部署时创建并妥善保留一个仅服务账户可读的 32–4096 字节文件，设置 `ZCODE_CREDENTIAL_SECRET_FILE` 指向它。也可以由部署环境注入 `ZCODE_CREDENTIAL_SECRET`，两者不能同时设置。未显式配置时会查找已有的私有 `credential-secret` 和系统凭据库；没有可用密钥时拒绝就绪。不要把密钥放进命令行、镜像或日志。

主密钥按原始字节读取，不裁剪换行。更换或遗失密钥会影响已有凭据的解密，3.17.x 及更早版本也不能读取 v2 密文。端点配置与登录凭据分开管理，参见根 `.env.example`。

### 5.1 访问控制与反代配置

`zcode --web` 在非回环监听时默认启用单令牌：按 `--token`、`ZCODE_SERVER_AUTH_TOKEN`、配置文件 `token` 的顺序取值，没有值时自动生成。**回环监听默认不开启单令牌**，仅提供环境变量或配置文件中的令牌值不会启用它。需要鉴权时优先使用令牌文件；`--token` 也能显式启用，但会让令牌出现在命令行中。

只想使用文件中的令牌时，设置 `ZCODE_SERVER_AUTH_TOKENS_FILE` 并传入 `--no-token`。它只关闭单令牌，避免在非回环监听时另外生成并打印随机令牌。

- `ZCODE_SERVER_AUTH_TOKEN`：HTTP 服务进程的单令牌，与文件令牌取并集。启动器关闭单令牌时会清空传给子进程的值。
- `ZCODE_SERVER_AUTH_TOKENS_FILE`：每行一条令牌，可在空格后追加非敏感标签。指定文件不可读或没有令牌时拒绝启动。向 HTTP 服务进程发送 `SIGHUP` 只重载文件部分，不断开已有连接。
- `ZCODE_SERVER_TRUSTED_HOSTS`：追加允许的 Host，如 `panel.example.com` 或 `panel.example.com:8443`。不带端口时匹配该主机的任意端口。
- `ZCODE_SERVER_TRUSTED_ORIGINS`：允许额外的网页来源。HTTPS 反代转发到 HTTP 时，登记浏览器使用的完整来源，如 `https://panel.example.com`。
- `ZCODE_SERVER_TRUSTED_PROXIES`：可信代理的 IP 或 CIDR；默认按直连地址限流和审计。只有直连代理受信时才解析 `X-Forwarded-For`。
- `ZCODE_SERVER_CSP`：`frame-ancestors 'none'` 默认 `report-only`，可设 `enforce` 或 `off`。未知环境变量值会告警并回退到默认模式。
- `ZCODE_SERVER_HSTS`：默认关闭。HTTP 后端不会因 `X-Forwarded-Proto: https` 下发 HSTS；请在 TLS 终结处配置。

三种信任列表均用逗号分隔，启动后请核对实际生效项。代理与服务同机时，保留回环监听即可。**登记可信代理或 Host 后仍需同时启用令牌**。部署示例见[反向代理指南](headless-server-reverse-proxy.md)，请求检查顺序、限流与轮换规则见[网页远控](../development/web-remote-control.md)。

---

## 6. 交付渠道

- 直接运行：使用 `npx -y zcode-ce@next --web`。用 `npm view zcode-ce dist-tags` 查看 `next` 和 `latest` 分别指向哪个版本。
- 自托管：按 §2 设置分发基址，使用生成的 `install.sh`、`latest.json` 和对应版本的 tarball。
- 容器：按 [Docker 部署](headless-server-docker.md) 本地构建。仓库不发布预构建镜像。

## 7. 渠道发布清单

### 7.1 npm

[发布工作流](../../.github/workflows/release.yml) 的 `headless-server-package` 在桌面发布成功后运行。发布包名是 `zcode-ce`，不是私有工作区包 `@zcode/server-cli`。

1. 通过 `actions/setup-node` 配置 npm registry，使用仅限目标包的发布凭据。先执行 `npm whoami`，确认无人值守认证可用。
2. 构建一次分发包，解包执行 smoke。`ZCODE_DIST_BASE_URL` 只影响站点和安装脚本；未配置时，用 `--allow-placeholder-base-url` 构建 npm 所需的包，不公开占位站点。
3. `scripts/stage-npm-package.mjs` 从 tarball 内的 `zcode/` 生成 npm 包，不从发布站点根 `dist/zcode/` 发布。入口为 `bin/zcode.mjs`。用 `bundleDependencies` 携带运行时依赖，不能只将 `node_modules` 列入 `files`。
4. 以 `--tag next` 发布。查询精确版本的 `dist.shasum`，等待 registry 可见后，在干净目录执行 `npx -y zcode-ce@<版本> --web --no-open --port 3030`。进程需存活且根路径返回 200；启动横幅不能证明依赖齐全。

安装包、npm 和站点各自验证。任一发布或验证步骤失败都应使作业失败。先核对远端是否已经出现精确版本，再决定补发或发布修复版本。

### 7.2 Docker

先构建分发目录，再按 [Docker 指南 §1](headless-server-docker.md) 准备独立的访问令牌和凭据密钥。通过 Compose 启动，验证根路径和未授权 API 响应。密钥不进入镜像层、版本库或日志。

## 8. 验证方式（仓库内可复现）

```bash
pnpm build:zcode --allow-placeholder-base-url
VERSION="$(node -p "require('./package.json').version")"
node scripts/zcode-distribution-smoke.mjs "dist/zcode/releases/$VERSION/zcode-$VERSION.tar.gz"
```

指定精确版本，不用可能选中旧包的通配符。冒烟测试在临时主目录中启动，不继承宿主的 ZCode 配置、凭据和会话库。检查入口版本、技能文件和六个目标的终端载荷。独立进程加载随包终端，验证 TUI 首帧、临时会话库和 SIGTERM 退出。父进程等它释放原生模块后才能清理解包目录。

Web 验收覆盖页面、工作区、HTTP 和 WebSocket 鉴权及拒绝无令牌对外监听。分别终止服务、在原端口重启并强制结束，验证原端口可重新绑定。进程未退出、端口仍被占用或临时目录未清理都算失败。全部检查和清理完成后才报告成功。

部署后另从实际地址验证：`GET /` 返回 200；不带令牌的 `/api/server-info` 返回 401，带有效令牌时返回 200。确认浏览器能建立 WebSocket、执行终端操作并在重启后读回配置。发布到 CDN 见[上传与缓存](remote-assets-cdn.md)。

## 9. 已知限制与未验证项

- 令牌可轮换，当前连接断开不等于永久吊销设备权限。令牌文件的重载有平台差异，见 §10。
- 桌面与手机同时操作同一任务时，要区分实时广播和断线恢复。协议用例不能替代多端实机验证，见[网页远控](../development/web-remote-control.md)。
- 打包不提供桌面原生功能。容器的挂载、身份和健康检查见 [Docker 指南](headless-server-docker.md)。

## 10. 平台支持矩阵（未实测的不要当已验证）

| 环境                        | 可用范围与限制                                                                                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux glibc x64             | 无头服务、Web 面板和终端的主要验证环境。                                                                                                                   |
| Linux musl / Alpine         | 使用本机 musl 版 Node 24 或更新版本可运行服务和面板。终端在加载 glibc 原生模块前拒绝启动。远程工作区另有[连接前检查](../development/remote-workspace.md)。 |
| Docker                      | 使用 glibc 基础镜像，按 [Compose 说明](headless-server-docker.md) 构建。                                                                                   |
| macOS、Windows、Linux arm64 | 按具体系统与架构查看构建记录。归档包含平台文件不代表对应真机已验证。                                                                                       |

### 10.1 跨平台验证

[三系统工作流](../../.github/workflows/cross-platform.yml) 每日或手动构建并解包无头包。手动运行还会在 Windows x64 和 macOS arm64 上执行[桌面包验收](ci.md#桌面包验收)。Windows 没有 POSIX 执行位或相同的信号退出码，仍须通过进程退出、端口复用和目录清理检查。浏览器内终端、远程设备和安装升级需要单独验证。

### 10.2 终端原生载荷

无头包在组装时排除 `node-pty/build`。该目录优先于 `prebuilds`，保留它会让目标机误加载构建主机的二进制。Linux、macOS 从对应 `@lydell/node-pty-*` 包补齐，Windows 使用 `node-pty` 自带预编译文件。六种目标的 `pty.node` 均与来源比对；缺少目标或来源不符时构建失败。解包冒烟另从包内实际加载终端。

### 10.3 Windows 令牌轮换

Windows 不用 `kill -HUP` 刷新令牌。修改令牌文件后重启服务。支持 `SIGHUP` 的系统可按 §5.1 重载。

## 11. 配置文件（把 `--web` 参数持久化）

不想每次敲一长串参数时，把常用值写进一个 JSON 文件（**不引入新依赖**，只在启动服务时读一次）。

| 项       | 值                                                                                                                                                                                            |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 路径     | `~/.zcode/cli/server.json`（可用 `ZCODE_CLI_CONFIG` 指定别的路径）                                                                                                                            |
| 格式     | JSON（顶层必须是对象）                                                                                                                                                                        |
| 读取时机 | **只在真正启动服务时**读一次；`--help` / `--version` 不读（配置文件坏了也能拿到帮助）                                                                                                         |
| 优先级   | **命令行 flag > 环境变量 > 配置文件 > 内置默认**                                                                                                                                              |
| 键       | `host` `port` `workspace` `token` `noToken` `open` `authTokensFile` `trustedHosts` `trustedOrigins` `trustedProxies` `csp` `hsts`（与 §5.1 的旋钮表同口径；列表类键可用数组或逗号分隔字符串） |

**错误行为（fail-closed）**：文件不存在 ⇒ 用默认（不是错误）；`ZCODE_CLI_CONFIG` 指定的路径读不到 ⇒ **拒绝启动**；JSON 非法 / 键类型错 / 取值非法（如端口越界、`csp` 枚举错）⇒ **拒绝启动并指出哪个键、期望什么**；**未知键 ⇒ 告警但不拒绝启动**（取舍：配置文件跨版本共享，多一个键就拒绝启动会逼用户改文件才能升级；未知键只被忽略，不参与任何映射）。

```jsonc
{
  "host": "127.0.0.1",
  "port": 3030,
  "workspace": "/srv/work",
  "trustedHosts": ["panel.example.com", "10.0.0.5:8443"],
  "csp": "report-only",
}
```

**排障**：启动日志里的端口与预期不符 ⇒ 先看是不是被 flag/env 覆盖（优先级链），再确认配置文件路径（`ZCODE_CLI_CONFIG`）就是你编辑的那个。
