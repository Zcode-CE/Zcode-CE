# 本地开发

## 环境与初始化

使用 `mise.toml` 指定的 Node 和根 `package.json` 指定的 pnpm。在仓库根按需要选择一个入口：

- 只做源码开发和定向测试：`pnpm install --frozen-lockfile`。
- 初始化桌面运行时并构建：`pnpm bootstrap`，已包含依赖安装。
- 同时准备本地模拟 CDN：`pnpm bootstrap:with-remote`。仅更新远端资源用 `pnpm prepare:remote-assets`。发布点和客户端配置见[远程资源](../operations/remote-assets-cdn.md)。

## 常用命令

| 目的           | 命令                                |
| -------------- | ----------------------------------- |
| 桌面开发       | `pnpm dev:desktop`                  |
| Web 开发       | `pnpm dev:web`                      |
| 工作区类型检查 | `pnpm typecheck`                    |
| CLI 类型检查   | `pnpm typecheck:cli`                |
| 风格检查       | `pnpm lint`、`pnpm fmt:check`       |
| 架构边界       | `pnpm architecture:check --changed` |
| 推送前验证     | `pnpm verify:pre-push`              |

工作区检查包含 desktop 的 host、preload、main、renderer 和 scheduler。CLI 子树独立检查。推送前验证的构建和测试顺序见 [CI](../operations/ci.md)。

## 测试

在目标包中用 `node --import tsx --test test/<文件>` 运行单个用例文件。仓库根的 `pnpm test` 由 `scripts/run-tests.mjs` 按包运行，使用各自工作目录。依赖构建输出时先构建对应包，避免使用过期的 `dist`。

CLI 子包通过源码解析器加载工作区依赖。例如从仓库根运行：

```sh
(cd apps/zcode-cli/packages/adapters && node --import tsx --import ../../../../packages/services/test/support/zcodeSourceResolver.mjs --test test/sharedCredentialsBatch.test.ts)
```

## Web 工作台的监听与对外访问

开发服务限本机使用。要给其他设备访问，使用[无头服务](../operations/headless-server.md)或[桌面远控](web-remote-control.md)，设置访问令牌，并按[反代指南](../operations/headless-server-reverse-proxy.md)配置 TLS 和 Host 白名单。明文 HTTP 会暴露访问凭据；不要将令牌写入共享日志或截图。

共享机器上先确认端口和进程归属。服务退出使用原终端或自己启动的 PID，不要按进程名批量终止其他会话。
