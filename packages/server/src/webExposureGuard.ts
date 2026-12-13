import type { MiddlewareHandler } from "hono";

// 浏览器会自动附带凭据，写操作和 WebSocket 握手都需检查来源，不能只依赖 Cookie。
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** 默认端口：用于把 `https://a` 与 `https://a:443` 视为同一来源（标准端口等价）。 */
const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

/** 把 `host[:port]` 归一成 `host:port`（缺端口时按协议补默认端口）。 */
function normalizeEndpoint(value: string, protocol: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  // 拒绝把路径/查询塞进 host 的畸形值，避免 "``a/b``" 这类输入被当作同源。
  if (trimmed.includes("/") || trimmed.includes("?") || trimmed.includes("#")) {
    return null;
  }
  const bracket = trimmed.startsWith("[") ? trimmed.indexOf("]") : -1;
  const hostPart = bracket >= 0 ? trimmed.slice(1, bracket) : (trimmed.split(":")[0] ?? "");
  if (!hostPart) {
    return null;
  }
  const portPart = bracket >= 0 ? trimmed.slice(bracket + 1) : trimmed.slice(hostPart.length);
  if (portPart && !portPart.startsWith(":")) {
    return null;
  }
  const port = portPart ? portPart.slice(1) : (DEFAULT_PORTS[protocol] ?? "");
  if (portPart && !/^\d+$/.test(port)) {
    return null;
  }
  const hostname = hostPart.toLowerCase();
  // 把默认端口归一掉：`https://a` 与 `https://a:443` 是同一个来源，白名单登记两种写法
  // 也必须都能命中（否则运维登记 `https://a:443` 时同源请求反而被拒）。
  return port === DEFAULT_PORTS[protocol] ? hostname : hostname + ":" + port;
}

/** 由协议 + 归一化后的 endpoint 生成来源串（缺省端口不写出来）。 */
function toOrigin(protocol: string, endpoint: string): string {
  const defaultPort = DEFAULT_PORTS[protocol] ?? "";
  return (
    protocol +
    "//" +
    (endpoint.endsWith(":" + defaultPort) ? endpoint.slice(0, -(defaultPort.length + 1)) : endpoint)
  );
}

/** 读取逗号分隔的来源列表，忽略无法解析的条目。 */
export function parseTrustedOrigins(raw: string | undefined): string[] {
  if (!raw?.trim()) {
    return [];
  }
  const parsed: string[] = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const url = new URL(trimmed);
      const endpoint = normalizeEndpoint(url.host, url.protocol);
      if (endpoint) {
        parsed.push(toOrigin(url.protocol, endpoint));
      }
    } catch {
      // 无法解析的项不参与匹配，启动日志只列出生效来源。
    }
  }
  return parsed;
}

interface RequestOrigin {
  originHeader?: string;
  hostHeader?: string;
  /** 服务实际收到的请求协议，不是代理转发头。 */
  protocol?: string;
}

export interface CrossSiteDecision {
  allowed: boolean;
  /** 拒绝原因（写入 403 响应体，不含内部地址）。 */
  reason?: string;
}

/**
 * 保护面判定：`/ws` 与 `/ws/**`（WebSocket 升级）恒在保护面内；HTTP 只在写方法时保护。
 * 静态资产、SPA 壳与 GET 读接口**不在**保护面内（跨站读会被浏览器同源策略挡住，我们也不发 CORS 头）。
 */
export function shouldGuardRequest(method: string, pathname: string): boolean {
  if (pathname === "/ws" || pathname.startsWith("/ws/")) {
    return true;
  }
  return STATE_CHANGING_METHODS.has(method.toUpperCase());
}

/** 由调用方先判断路径和方法；这里先匹配同源，再匹配显式登记的来源。 */
export function evaluateRequestOrigin(
  params: RequestOrigin,
  trustedOrigins: readonly string[] = [],
): CrossSiteDecision {
  const origin = params.originHeader?.trim();
  if (!origin) {
    // 兼容不发送 Origin 的 CLI 和桌面客户端，令牌仍由后续中间件校验。
    return { allowed: true };
  }
  // 浏览器在跨站时会把 Origin 设成字面量 "null"（sandbox iframe、data:、部分重定向场景）。
  // 它不是任何合法来源，直接拒绝。
  if (origin === "null") {
    return { allowed: false, reason: "Origin 为 null（跨源隔离上下文），拒绝" };
  }

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return { allowed: false, reason: "Origin 头无法解析" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, reason: "Origin 协议不是 http(s)" };
  }
  const originEndpoint = normalizeEndpoint(parsed.host, parsed.protocol);
  if (!originEndpoint) {
    return { allowed: false, reason: "Origin 主机无效" };
  }
  const exactOrigin = toOrigin(parsed.protocol, originEndpoint);

  if (params.hostHeader) {
    const protocol = params.protocol === "https:" ? "https:" : "http:";
    const endpoint = normalizeEndpoint(params.hostHeader, protocol);
    if (endpoint && exactOrigin === toOrigin(protocol, endpoint)) {
      return { allowed: true };
    }
  }
  if (trustedOrigins.includes(exactOrigin)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason:
      "跨站请求被拒绝：本服务只接受同源请求" +
      (trustedOrigins.length > 0 ? "或 ZCODE_SERVER_TRUSTED_ORIGINS 中登记的来源" : "") +
      "。若你把面板放在反向代理后、前端与后端的域名/端口不同，请把前端的来源登记进 ZCODE_SERVER_TRUSTED_ORIGINS（逗号分隔）。",
  };
}

/** WebSocket 在 Node upgrade 入口校验，拒绝时不进入适配器。 */
export function evaluateUpgradeOrigin(
  params: RequestOrigin & { pathname: string },
  trustedOrigins: readonly string[] = [],
): CrossSiteDecision {
  if (!shouldGuardRequest("GET", params.pathname)) {
    return { allowed: true };
  }
  return evaluateRequestOrigin(params, trustedOrigins);
}

/**
 * 直接给升级请求返回带安全头的 JSON 原因。拒绝后不得再交给 WebSocket 适配器。
 */
export function rejectUpgrade(params: {
  socket: { write(data: string): unknown; destroy?(): unknown; end(data?: string): unknown };
  reason: string;
  extraHeaders: Record<string, string>;
}): void {
  const body = JSON.stringify({ error: params.reason });
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    Connection: "close",
    ...params.extraHeaders,
  };
  const head =
    "HTTP/1.1 403 Forbidden\r\n" +
    Object.entries(headers)
      .map(([name, value]) => name + ": " + value)
      .join("\r\n") +
    "\r\n\r\n";
  try {
    params.socket.write(head + body);
    params.socket.end();
  } catch {
    // 对端已断开时写失败不算异常路径；销毁 socket 收尾即可，不要让它变成未捕获错误。
    params.socket.destroy?.();
  }
}

export interface CrossSiteGuardOptions {
  trustedOrigins: readonly string[];
  warn?: (message: string) => void;
  /** HTTP 拒绝响应的附加头，升级拒绝由 rejectUpgrade 单独处理。 */
  denialHeaders?: () => Record<string, string>;
  /**
   * 拒绝回调（审计埋点，B1）。**只传判定所需的字段**，不透传请求对象 —— 这样审计实现无法
   * "顺手"把 `Origin` / 查询串 / cookie 抄进日志。
   *
   * 本模块**不持有可信代理配置**，所以给出的只是原始信息（socket 对端 + 原始 XFF 头），
   * 由调用方（http.ts）用**它自己的口径**解析出真正的客户端地址，避免审计日志与限流
   * 用两套地址口径（那会让"谁被限流了"和"谁出现在审计里"对不上）。
   */
  onReject?: (params: {
    socketPeer?: string;
    forwardedFor?: string;
    method: string;
    path: string;
    reason: string;
  }) => void;
}

/**
 * 中间件：所有路径生效，只对 WebSocket 升级与写方法请求做来源判定。
 *
 * 必须注册在令牌中间件**之前**，且不依赖 cookie —— 这样「未授权且跨站」的请求会走到
 * 来源拒绝（403），而不是先被令牌层拦成 401。
 */
export function createCrossSiteGuard(options: CrossSiteGuardOptions): MiddlewareHandler {
  const once = new Set<string>();
  return async (c, next) => {
    const { pathname: requestPath, protocol } = new URL(c.req.url);
    // 读接口不检查来源；WebSocket 升级在 Node 的 upgrade 入口处理。
    if (
      !shouldGuardRequest(c.req.method, requestPath) ||
      c.req.header("upgrade")?.toLowerCase() === "websocket"
    ) {
      await next();
      return;
    }
    const decision = evaluateRequestOrigin(
      {
        originHeader: c.req.header("origin"),
        hostHeader: c.req.header("host"),
        protocol,
      },
      options.trustedOrigins,
    );
    if (decision.allowed) {
      await next();
      return;
    }
    // 审计埋点：**先记事件、再做"只告警一次"的降噪** —— 审计与告警是两条流，
    // 告警（warn）要防刷屏，审计要能计数（由 auditLog 的合并策略负责，不在这里丢）。
    options.onReject?.({
      socketPeer: (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
        ?.incoming?.socket?.remoteAddress,
      forwardedFor: c.req.header("x-forwarded-for"),
      method: c.req.method,
      path: requestPath,
      reason: decision.reason ?? "Cross-site request rejected",
    });
    // 每个「路径 + 方法」只告警一次：跨站探测会持续打，不能让日志被淹掉（可观测但不噪音）。
    const key = c.req.method + " " + requestPath;
    if (!once.has(key)) {
      once.add(key);
      options.warn?.(
        "[cross-site] 已拒绝跨站 " +
          c.req.method +
          " " +
          requestPath +
          "（Origin=" +
          (c.req.header("origin") ?? "") +
          "，对端=" +
          (c.req.header("x-forwarded-for") ?? "socket") +
          "）",
      );
    }
    return c.json(
      { error: decision.reason ?? "Cross-site request rejected" },
      403,
      options.denialHeaders?.() as Record<string, string> | undefined,
    );
  };
}

export interface SecurityHeadersOptions {
  /** HSTS 要求 secure 同时为真，不按代理转发头推断。 */
  hsts?: boolean;
  hstsMaxAgeSeconds?: number;
  /** 控制 frame-ancestors；off 不影响 X-Frame-Options。 */
  cspMode?: "report-only" | "enforce" | "off";
  secure: boolean;
}

export function buildSecurityHeaders(options: SecurityHeadersOptions): Record<string, string> {
  const headers: Record<string, string> = {
    // 同源内容嗅探会让「工作区里产出的文件」有机会被当作脚本执行，而同源脚本能直接继承
    // 令牌 cookie（HttpOnly 拦不住同源脚本发请求）。
    "X-Content-Type-Options": "nosniff",
    // 首次落地页可能带 ?token=，不要把它经 Referer 泄给第三方。
    "Referrer-Policy": "no-referrer",
    // 双保险：老浏览器认 X-Frame-Options，新浏览器认 frame-ancestors。
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  const cspMode = options.cspMode ?? "report-only";
  if (cspMode !== "off") {
    const policy = "frame-ancestors 'none'";
    headers[
      cspMode === "enforce" ? "Content-Security-Policy" : "Content-Security-Policy-Report-Only"
    ] = policy;
  }
  if (options.hsts && options.secure) {
    headers["Strict-Transport-Security"] =
      "max-age=" + (options.hstsMaxAgeSeconds ?? 31_536_000) + "; includeSubDomains";
  }
  return headers;
}

/** 中间件：给所有响应加安全响应头。 */
export function createSecurityHeaders(options: SecurityHeadersOptions): MiddlewareHandler {
  return async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(buildSecurityHeaders(options))) {
      c.header(name, value);
    }
  };
}
