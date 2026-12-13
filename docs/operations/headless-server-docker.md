# 无头服务端：本地 Docker 部署

从源码构建，不需要从镜像仓库获取 ZCode。服务在容器里运行，浏览器访问宿主机的 `127.0.0.1:3030`。它不会接管桌面端的会话或远程连接。

## 1. 首次启动（Compose）

下面以 Linux x64、常规 Docker Engine（未启用用户命名空间映射）为例。需要 BuildKit、Docker Compose ≥ 2.17、OpenSSL 和 `setfacl`（`acl` 包）。Node 和 pnpm 版本见 [mise.toml](../../mise.toml)。在仓库根执行：

```bash
pnpm install --frozen-lockfile && pnpm build:zcode --allow-placeholder-base-url
```

这一步生成 `dist/zcode/releases/<版本>/zcode-<版本>.tar.gz`。本地镜像只用包体，不分发 `install.sh`，因此无需配置下载站点。**构建失败就停下，不要用已有分发包继续。**

仅在**全新部署**时创建一个空工作区和两份独立的秘密。已有数据卷须沿用原凭据主密钥，已有访问令牌见 §6。容器以 UID 10001 运行；使用 rootless Docker 或 userns-remap 时，把下方 `host_uid` 改为该 UID 映射到宿主的数字，不能直接照抄。

```bash
(
  set -euC
  umask 077
  host_uid=10001
  mkdir workspace .zcode-docker
  openssl rand -hex 32 > .zcode-docker/tokens.txt
  openssl rand -hex 32 > .zcode-docker/credential-secret
  setfacl -m "u:$host_uid:rwX" workspace
  setfacl -m "u:$host_uid:r" .zcode-docker/tokens.txt .zcode-docker/credential-secret
)
```

`mkdir` 遇到已有目录会报错，`set -C` 禁止覆盖文件。任一步失败先修复，不要清空文件重试。挂载现有项目时，按 §3 授权，不要递归放开家目录的权限。

```bash
docker compose up -d --build --wait
docker compose ps
```

从宿主的 `.zcode-docker/tokens.txt` 安全取得第一条**访问令牌**，在本机浏览器打开 `http://127.0.0.1:3030/?token=<访问令牌>`。首次通过后使用 Cookie。不要粘贴主密钥，也不要分享含令牌的网址、截图或浏览器历史。

## 2. 镜像如何选包

Compose 使用 `dist/zcode` 作为构建上下文，附加上下文 `source` 提供仓库根 `package.json`。镜像按源码版本取唯一对应的归档，并核对包内版本。缺包或版本不一致会失败，不按文件名排序，不回退到旧版。版本相同不代表源码相同；每次更新源码都要重新执行 §1 的分发包构建。

不用 Compose 时也要先完成 §1 的构建和目录准备，再执行：

```bash
docker build -f Dockerfile --build-context source=. -t zcode-headless:local dist/zcode &&
docker run -d --name zcode -p 127.0.0.1:3030:3030 \
  --mount type=volume,src=zcode-data,dst=/data \
  --mount "type=bind,src=$PWD/workspace,dst=/workspace" \
  --mount "type=bind,src=$PWD/.zcode-docker/tokens.txt,dst=/run/zcode-tokens,readonly" \
  --mount "type=bind,src=$PWD/.zcode-docker/credential-secret,dst=/run/zcode-credential-secret,readonly" \
  zcode-headless:local
```

手工命令使用名为 `zcode-data` 的卷；Compose 的卷名默认有项目名前缀。不要以为切换启动方式会自动接上同一份数据。

## 3. 挂载与权限

- `./workspace` → `/workspace`：可读写的工作区，也是进程工作目录。
- Compose 卷 `zcode-data` → `/data`：容器主目录和服务数据根共用该卷。`/data/.zcode/v2` 保存设置、任务索引和加密凭据，默认会话库在 `/data/.zcode/cli/db/db.sqlite`。升级前若已有部署，请先按[数据目录](data-layout.md)核对原容器中的会话库位置，确认已备份再重建。
- `./.zcode-docker/tokens.txt` → `/run/zcode-tokens`：只读，`ZCODE_SERVER_AUTH_TOKENS_FILE`，每行一条访问令牌。
- `./.zcode-docker/credential-secret` → `/run/zcode-credential-secret`：只读，`ZCODE_CREDENTIAL_SECRET_FILE`，32–4096 字节，换行也属于密钥。

三个绑定源都必须事先存在；Compose 不会把缺失的文件创建成目录。`docker compose config -q` 只检查配置，不能判断路径存在、容器用户权限或密钥是否匹配。

绑定挂载会遮住镜像内同名目录。现有项目要让容器用户能遍历目录、读写目标文件，新增文件也要考虑宿主用户的权限。出现 `EACCES` 时检查 UID 映射、ACL 和宿主安全策略；不要改用 root 或 `chmod 777`。用下面的命令检查运行用户的访问权限，不输出秘密：

```bash
docker compose exec zcode sh -ec '
  test -w /workspace && test -x /workspace && test -w /data &&
  test -r "$ZCODE_SERVER_AUTH_TOKENS_FILE" && test -r "$ZCODE_CREDENTIAL_SECRET_FILE"'
```

## 4. 备份与恢复

卷、工作区和秘密是三份独立的资产。**凭据主密钥由部署者保管，服务不会自动生成。** 单独加密备份主密钥，保留原始字节；丢失它无法靠新密钥解开旧凭据。工作区另行备份。`docker compose down -v` 会删除数据卷。

停止写入后再备份整个卷，避免复制到不一致的 SQLite 数据。下面的归档包含敏感数据，存放在工作区以外：

```bash
docker compose stop zcode &&
(umask 077; set -C; docker compose run --rm --no-deps -T --entrypoint tar zcode -czf - -C /data . > "$HOME/zcode-data.tgz") &&
tar -tzf "$HOME/zcode-data.tgz" >/dev/null &&
docker compose start zcode
```

恢复时保持原实例停止，先还原工作区和匹配的秘密。选一个**从未使用过**的项目名，在新卷中恢复，保留旧卷以便核对：

```bash
docker compose -p zcode-restore run --rm --no-deps -T --entrypoint tar zcode -xzf - -C /data . < "$HOME/zcode-data.tgz" &&
docker compose -p zcode-restore up -d --build --wait
```

后续管理恢复实例也要带 `-p zcode-restore`。一个卷只供一个实例写入。记录使用容器内绝对路径；跨机恢复要让相同路径仍指向同一项目。数据库升级可能不可逆，不要用旧版打开升级后的卷。详见[数据与配置](data-layout.md)。

## 5. 从其他机器访问

容器内监听 `0.0.0.0:3030`，宿主只发布回环端口。跨机优先使用 SSH 隧道，在客户端执行 `ssh -N -L 3030:127.0.0.1:3030 <服务器>`，然后仍访问本机地址。

若代理终结 TLS 再转发到容器的 HTTP 端口，在 Compose 服务的 `environment` 中同时登记外部主机和浏览器来源：

```yaml
ZCODE_SERVER_TRUSTED_HOSTS: panel.example.com
ZCODE_SERVER_TRUSTED_ORIGINS: https://panel.example.com
```

使用非默认端口时在来源中写明端口。按容器看到的直连代理地址设置 `ZCODE_SERVER_TRUSTED_PROXIES`，不要照搬宿主机的回环地址。见[反向代理部署](headless-server-reverse-proxy.md)。

直接发布到局域网时也要登记浏览器使用的宿主地址，它不一定是容器网卡地址。不要把明文 HTTP 暴露给不可信网络。

## 6. 访问令牌与轮换

镜像默认只使用令牌文件。`--no-token` 在这里禁止启动器额外生成并打印随机令牌，**不关闭文件鉴权**。非回环监听时文件缺失、不可读、为空或只有注释都会拒绝启动。无需在 `.env`、构建参数或命令行中传入令牌。

已有部署可将仍要保留的令牌逐行放进 `.zcode-docker/tokens.txt`，包括需要沿用的显式令牌。每行可用空格追加设备标签；标签会进日志。不要把令牌文件当作主密钥。

轮换时在宿主准备完整的新令牌列表，设好 §1 的读取权限后原子替换文件，再执行：

```bash
docker compose up -d --force-recreate --wait
```

只读单文件挂载不能由面板改写，宿主通过重命名替换文件后，已有挂载仍可能指向旧文件。重建容器会重新绑定并断开旧连接；仅向容器 PID 1（启动器）发送 `SIGHUP` 不会通知 HTTP 子进程。**不要同时更换凭据主密钥。**

## 7. 健康检查、排错与升级

```bash
docker compose ps
docker compose logs --tail 100 zcode
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3030/
```

健康检查只要求容器内 `GET /` 返回 `200`，表示 Web 面板入口可用，不代表登录、凭据解密或模型调用成功。不要循环匿名请求 `/api/server-info` 探活：该接口受保护，连续 `401` 会触发鉴权限流。

升级前按 §4 备份，更新源码后重跑 §1 的依赖安装、分发包构建和 `docker compose up -d --build --wait`，**跳过秘密初始化**。需要停机用 `docker compose stop`。

## 8. 安全边界

容器内的 Agent 可以执行命令、出网、修改工作区和数据卷，也能读取只读挂载中的秘密。只读防改写，不防泄露。只挂载愿意交给 Agent 的项目，别挂整个家目录、宿主 `~/.zcode`、根文件系统或 Docker 套接字。不要把秘密放在项目工作区内。

## 9. 平台限制

基础镜像使用 Debian 的 `node:24-slim`。分发包里的 `node-pty` 依赖 glibc，Alpine/musl 不能提供同样的终端能力。平台范围见[无头服务器发行包](headless-server.md) §10。

## 10. 部署验收

在目标机器逐项核对，不能用配置解析代替运行验证：

1. `GET /` 和面板静态资源返回 `200`。
2. 新浏览器会话不带令牌请求 `/api/server-info` 得 `401`；用 §1 的链接登录后得 `200`。
3. 无令牌的 WebSocket 升级请求被拒绝。
4. 在面板终端执行 `id -u` 和 `pwd`，核对 UID 10001 与 `/workspace`。
5. 重建后原会话可见，凭据仍可解密，项目文件未丢失。
6. `docker compose stop` 能正常结束进程。
7. 轮换后新令牌可用，被移除的令牌失效。
8. `docker compose up -d --build --wait` 成功，端口仅发布到宿主回环。
9. 持续运行后仍为 `healthy`，日志没有周期性探活引起的鉴权失败。

2026-09-24 的 Linux x64、Docker 29.8.0 rootless 实测覆盖面板与 API、WebSocket 拒绝、容器内 pty、卷持久化、正常停止、向 HTTP 子进程发送 HUP、Compose 生命周期和健康状态。该记录不覆盖当前镜像的构建选包、密钥挂载、面板终端全链路、arm64 或 WSL。
