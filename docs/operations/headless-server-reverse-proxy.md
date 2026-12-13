# 反向代理与 TLS 部署

服务与代理同机时，让 `zcode --web` 只监听 `127.0.0.1`，由代理提供 HTTPS。**回环监听只限制连接入口，不证明访问者来自本机。** 通过代理、隧道或容器映射对外提供工作台时，必须启用访问令牌。持有访问权限的人能以服务进程的身份执行命令、读写文件。

仅供自己使用时，也可以在客户端运行 `ssh -N -L 3030:127.0.0.1:3030 <服务器>`，通过本机 `http://127.0.0.1:3030/` 访问已启用令牌的服务。需要额外准入控制时，可在代理或网络层配置认证、客户端证书或 VPN。

## 配置服务

先按[无头服务器指南](headless-server.md)准备凭据主密钥。另建一份访问令牌文件，每行一个随机令牌（例如 32 个随机字节的十六进制编码），可在空格后追加非敏感标签。令牌文件只允许服务账户读取。以下示例假定域名是 `panel.example.com`，代理通过 `127.0.0.1` 访问本机 HTTP 服务。请替换域名和文件路径。

```bash
export ZCODE_SERVER_AUTH_TOKENS_FILE=/etc/zcode/tokens
export ZCODE_SERVER_TRUSTED_HOSTS=panel.example.com
export ZCODE_SERVER_TRUSTED_ORIGINS=https://panel.example.com
export ZCODE_SERVER_TRUSTED_PROXIES=127.0.0.1
zcode --web --no-open --host 127.0.0.1 --port 3030 --no-token
```

`--no-token` 只关闭单令牌，**不关闭文件鉴权**。启动器不会从文件中提取令牌打印链接。首次在浏览器打开 `https://panel.example.com/?token=<令牌>`，之后直接访问 `/`。带令牌的链接和二维码都是凭据；限制启动输出的访问权限，代理和上游日志不要记录查询串、Cookie 或认证头。令牌重载与撤权见[网页远控：令牌来源与重载](../development/web-remote-control.md#53-令牌来源与重载)。

- **允许的 Host**：防止 DNS 重绑定。域名需登记在 `ZCODE_SERVER_TRUSTED_HOSTS`，否则即使持有令牌也会被拒。登记 `host:port` 时，转发的 Host 必须明确包含相同端口；仅登记主机名则允许该主机的任意端口。
- **允许的 Origin**：防止跨站写请求与 WebSocket 握手。代理终结 TLS 后，浏览器来源是 HTTPS，后端按 HTTP 比较，**即使域名相同也要登记浏览器来源**。非默认端口要写入来源，如 `https://panel.example.com:8443`。不要登记不受控的来源。
- **可信代理**：限流和审计默认取直连地址。只登记实际受控的代理 IP 或 CIDR。多个客户端经同一未登记代理访问时会共用计数，一个客户端连续失败可能导致其他用户也被临时拒绝。容器内看到的直连地址未必是回环地址。

回环监听时，生效的 Host 登记或可信代理配置会触发启动鉴权要求，缺少令牌即拒绝启动。仅登记来源时，缺少令牌只会告警。服务不会自动发现未声明的代理；如果代理改写 Host，又没配令牌，后端可能在未鉴权的情况下接受请求。启动后核对 `bind`、`token-auth=enabled`、`trusted hosts`、`cross-site allowlist` 和 `trusted proxies`，不能只看启动横幅。

## 配置代理

确认服务正在监听代理目标端口。显式指定的 `--port 3030` 若被占用，请同时调整启动参数和代理目标；只有未指定端口时启动器才会自动选择可用端口。

网页、静态资源、`/api` 和 `/ws` 必须从**同一站点的根路径**提供。不能挂在 `/zcode/` 等子路径下。保留外部 Host 和端口，转发 `/ws`、`/ws/host`、`/ws/remote/*` 的升级请求，保留浏览器实际发送的 Origin，不要统一改写成可信来源。

- `X-Forwarded-Proto`：由代理覆盖为实际外部协议。首项为 `https` 时令牌 Cookie 带 `Secure`，服务也据此判断是否提示明文访问。它不改变后端的同源比较，不受可信代理列表控制。
- `X-Forwarded-For`：单层代理覆盖为真实直连用户地址。多层代理须逐跳配置，后端由右向左取第一个不可信地址，遇到非法地址回退到直连地址。不要用客户端自报的值授权。
- HSTS：在 TLS 终结处配置并检查外部响应。`ZCODE_SERVER_HSTS` 不会让 HTTP 后端因转发头而发送 HSTS。启用 `includeSubDomains` 前确认所有相关子域都支持 HTTPS。
- CSP：服务默认以 `Content-Security-Policy-Report-Only` 发送 `frame-ancestors 'none'`。`ZCODE_SERVER_CSP=enforce` 强制执行这条策略；`off` 不发送 CSP，仍有 `X-Frame-Options: DENY`。

### Caddy

```caddyfile
panel.example.com {
    reverse_proxy 127.0.0.1:3030
}
```

Caddy 可自动管理证书和 WebSocket 升级。启用访问日志前先配置凭据脱敏。

### nginx

将以下配置放进 `http` 块，替换域名和证书路径。多层代理不要照抄单层的地址覆盖规则。

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name panel.example.com;
    ssl_certificate /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    access_log off;

    location / {
        proxy_pass http://127.0.0.1:3030;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

如需访问日志，先在 `http` 块定义只含 `$uri` 等必要字段的 `log_format`，再为此站点选用该格式。默认的 `$request` 和 `$request_uri` 都可能包含首次登录令牌。

## 验证与排障

先在服务机检查本机入口，再从目标设备检查外部站点。下列请求不带令牌，预期结果假设没有额外的代理认证或封禁。不要在命令行、截图或共享日志中暴露实际令牌。

```bash
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3030/api/server-info  # 401
B=https://panel.example.com
curl -sSI "$B/"                                                             # 200，检查安全头
curl -sS -o /dev/null -w '%{http_code}\n' "$B/api/server-info"               # 401
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Origin: $B" \
  "$B/api/rpc-host-capability"                                              # 401，来源通过但没有令牌
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H 'Origin: https://other.example' \
  "$B/api/rpc-host-capability"                                              # 403，来源被拒
```

普通 `GET /api/server-info` 不检查 Origin，不能用它验证跨站防护。验证完成后用带令牌的链接登录，确认 Cookie 带 `Secure`，`/api/server-info` 返回 `200`，浏览器能建立并保持 `wss` 连接。不要将未授权探测配置成连续健康检查；鉴权失败会计数。

- **无令牌的 API 返回 `200`**：停止对外转发，确认后端启用了令牌，代理没有缓存受保护响应或代为附加凭据。
- **`403`，`X-ZCode-Host-Rejected: 1`**：检查转发的 Host、端口与生效白名单是否一致。
- **写入或升级被拒，审计出现 `audit:origin-rejected`**：检查 `ZCODE_SERVER_TRUSTED_ORIGINS` 是否包含真实的外部协议、主机和端口。升级拒绝还带 `X-ZCode-Cross-Site-Rejected: 1`。
- **多人同时收到 `Too many failed authentication attempts`**：停止重复登录，核对直连代理和转发链，等待封禁到期。默认 5 分钟内失败 10 次后封禁 15 分钟。
- **页面可打开，连接立即断开**：检查 WebSocket 升级转发、来源和 Cookie；出现 `X-ZCode-Connection-Limit: 1` 时先释放多余连接。

完整检查顺序见[网页远控：请求检查顺序](../development/web-remote-control.md#41-请求检查顺序)。这些配置示例需要用目标域名、证书、代理和客户端实际验收；本机 HTTP 与 WebSocket 回归不覆盖真实公网 TLS 链路。
