import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

/**
 * DNS 重绑定时 Origin 与 Host 仍可同源，所有入口（包括回环和升级请求）都要独立检查 Host。
 * 主机名已转小写并去掉尾随点与 IPv6 方括号；省略端口表示任意端口。
 */
export interface TrustedHostEntry {
  host: string;
  port?: number;
  /** 来源标签，仅用于启动日志与排障。 */
  label: string;
}

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.+$/, "");
}

// 与分发启动器的检查一致：只拒绝 C0 和 DEL，Unicode Cc 还包含 C1，不能直接替换。
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * 拆分 `host[:port]`（含 IPv6 的 `[::1]:3030`）。
 *
 * 返回 `null` 表示畸形（空、端口非数字、含路径/空白/非法字符）—— 调用方据此 fail-closed。
 */
export function splitHostPort(raw: string | undefined): { host: string; port?: number } | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\s/?#\\]/.test(trimmed) || hasControlCharacter(trimmed)) {
    return null;
  }
  let hostPart: string;
  let portPart: string | undefined;
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing === -1) {
      return null;
    }
    hostPart = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    if (rest) {
      if (!rest.startsWith(":")) {
        return null;
      }
      portPart = rest.slice(1);
    }
  } else {
    const separator = trimmed.lastIndexOf(":");
    if (separator !== -1 && trimmed.indexOf(":") !== separator) {
      // 兼容裸 IPv6 地址；只有带方括号的写法才从地址中拆分端口。
      if (isIP(trimmed) === 6) {
        return { host: normalizeHostname(trimmed) };
      }
      return null;
    }
    if (separator === -1) {
      hostPart = trimmed;
    } else {
      hostPart = trimmed.slice(0, separator);
      portPart = trimmed.slice(separator + 1);
    }
  }
  const host = normalizeHostname(hostPart);
  if (!host) {
    return null;
  }
  if (portPart === undefined) {
    return { host };
  }
  if (!/^\d{1,5}$/.test(portPart)) {
    return null;
  }
  const port = Number(portPart);
  if (port <= 0 || port > 65535) {
    return null;
  }
  return { host, port };
}

/** 进程内复用本机非内部网卡的地址快照。 */
let cachedInterfaceAddresses: Set<string> | undefined;
function localInterfaceAddresses(): Set<string> {
  if (cachedInterfaceAddresses) {
    return cachedInterfaceAddresses;
  }
  const addresses = new Set<string>();
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.internal) {
          continue;
        }
        const address = normalizeHostname(entry.address);
        // IPv6 的 scope 后缀（fe80::1%eth0）要去掉才能比较。
        const zone = address.indexOf("%");
        addresses.add(zone === -1 ? address : address.slice(0, zone));
      }
    }
  } catch {
    // 取接口失败不该让服务起不来：白名单退化成「回环 + 配置项」。
  }
  cachedInterfaceAddresses = addresses;
  return addresses;
}

/** 按回环、网卡、非通配监听地址、显式配置的顺序合并，同一主机与端口保留首个来源。 */
export function buildTrustedHostEntries(params: {
  configuredEntries?: readonly { host: string; port?: number }[];
  listenHost?: string;
  /** 额外注入的本机地址（测试用；缺省取 os.networkInterfaces()）。 */
  extraLocalAddresses?: readonly string[];
}): TrustedHostEntry[] {
  const entries: TrustedHostEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: TrustedHostEntry): void => {
    const key = entry.host + ":" + (entry.port ?? "*");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push(entry);
  };

  // 1) 回环：精确三种形态 + 整个 127/8（`127.1.2.3` 也解析到本机）。
  for (const host of ["127.0.0.1", "::1", "localhost"]) {
    push({ host, label: "loopback" });
  }

  // 2) 本机网卡地址（默认绑局域网仍要能用）。
  for (const address of localInterfaceAddresses()) {
    push({ host: address, label: "interface" });
  }
  for (const address of params.extraLocalAddresses ?? []) {
    push({ host: normalizeHostname(address), label: "interface" });
  }

  // 3) 服务实际监听的地址（含 `0.0.0.0`/`::` 这种通配形式不加入：它们不是可访问的主机名）。
  const listenHost = params.listenHost ? normalizeHostname(params.listenHost) : undefined;
  if (listenHost && listenHost !== "0.0.0.0" && listenHost !== "::" && listenHost !== "*") {
    push({ host: listenHost, label: "listen" });
  }

  // 4) 运维显式登记。
  for (const entry of params.configuredEntries ?? []) {
    push({ host: entry.host, label: "configured", ...(entry.port ? { port: entry.port } : {}) });
  }
  return entries;
}

/** 解析 `ZCODE_SERVER_TRUSTED_HOSTS`：非法项丢弃（与 TRUSTED_ORIGINS 同口径）。 */
export function parseTrustedHosts(raw: string | undefined): { host: string; port?: number }[] {
  if (!raw?.trim()) {
    return [];
  }
  const parsed: { host: string; port?: number }[] = [];
  for (const entry of raw.split(",")) {
    const split = splitHostPort(entry);
    if (split) parsed.push(split);
  }
  return parsed;
}

export interface HostDecision {
  allowed: boolean;
  reason?: string;
}

/** 显式端口必须精确匹配；与 Origin 不同，Host 不根据协议补默认端口。 */
export function evaluateHost(
  hostHeader: string | undefined,
  entries: readonly TrustedHostEntry[],
): HostDecision {
  const split = splitHostPort(hostHeader);
  if (!split) {
    return {
      allowed: false,
      reason:
        "请求的 Host 头缺失或畸形。本服务校验 Host 以阻断 DNS rebinding（攻击者用自己的域名解析到本机）。" +
        "HTTP/1.1 请带上 Host；curl 默认会带，手工探针请显式带上要访问的主机名。",
    };
  }
  const { host, port } = split;
  // 127/8 必须是完整的 IPv4 地址，不能放行以 127. 开头的域名。
  if (host.startsWith("127.") && isIP(host) === 4) {
    return { allowed: true };
  }
  for (const entry of entries) {
    if (entry.host !== host) {
      continue;
    }
    if (entry.port === undefined || entry.port === port) {
      return { allowed: true };
    }
  }
  return {
    allowed: false,
    reason:
      "请求的 Host（" +
      host +
      (port === undefined ? "" : ":" + String(port)) +
      "）不在允许的主机名单里。" +
      "本服务校验 Host 以阻断 DNS rebinding：攻击者用自己的域名解析到本机时，Host 会是那个域名。" +
      "如果你确实要通过这个域名访问（例如反向代理），请把它登记进 ZCODE_SERVER_TRUSTED_HOSTS（逗号分隔，" +
      "支持 host 或 host:port）。注意它与 ZCODE_SERVER_TRUSTED_ORIGINS 是两道不同防线：Host 挡 DNS rebinding，" +
      "Origin 挡跨站请求，反代换域名时通常两个都要配。",
  };
}
