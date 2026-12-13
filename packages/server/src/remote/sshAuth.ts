import type { AuthenticationType, ConnectConfig, KeyboardInteractiveCallback, Prompt } from "ssh2";

export const SSH_READY_TIMEOUT_MS = 60_000;
export const SSH_KEEPALIVE_INTERVAL_MS = 15_000;
export const SSH_KEEPALIVE_COUNT_MAX = 3;

export class SSHAuthenticationError extends Error {
  override name = "SSHAuthenticationError";
}

interface SSHConnectConfigInput {
  host: string;
  port?: number;
  username: string;
  privateKey?: string | Buffer;
  passphrase?: string;
  password?: string;
  agent?: string;
}

function isMissingPrivateKeyPassphraseMessage(message: string): boolean {
  return /encrypted .*private .*key detected, but no passphrase given/i.test(message);
}

function isInvalidPrivateKeyPassphraseMessage(message: string): boolean {
  return /(bad passphrase|key integrity check failed|unable to authenticate data)/i.test(message);
}

export function buildSSHConnectConfig(input: SSHConnectConfigInput): ConnectConfig {
  const hasPassword = typeof input.password === "string" && input.password.length > 0;

  // 密码模式下不隐式尝试 agent，避免公钥尝试耗尽服务端的 MaxAuthTries。
  const resolvedAgent = input.agent ?? (hasPassword ? undefined : process.env["SSH_AUTH_SOCK"]);

  return {
    host: input.host,
    port: input.port ?? 22,
    username: input.username,
    privateKey: input.privateKey,
    passphrase: input.passphrase,
    password: hasPassword ? input.password : undefined,
    agent: resolvedAgent,
    // ssh2 默认 readyTimeout 是 20s，公网弱网或服务端抖动时容易误判超时。
    // 这里显式放宽连接握手超时，既给真实慢连接机会，也让错误归一化能和实际配置保持一致。
    readyTimeout: SSH_READY_TIMEOUT_MS,
    // SSH 项目空闲后如果被 NAT、防火墙或服务端静默断开，stdio channel 不一定会立刻 close。
    // 启用 SSH-level keepalive，让 ssh2 在连续无响应后主动触发 error/close，避免 UI 任务长期卡在 loading。
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    // 一些 SSH 服务端只开启 keyboard-interactive（challenge-response）而关闭 plain password。
    // 开启 tryKeyboard + 交互回调后，同一份密码可以覆盖这类主机，避免“命令行可登录、应用里认证失败”。
    tryKeyboard: hasPassword,
  };
}

// ssh2 的默认顺序不看服务端允许的方法，也不区分密码被拒和已通过第一步。
// 每轮连接独立选择凭据；保留显式私钥和 agent，不把同一个密码当作第二个因素。
export function createPasswordAuthHandler(config: ConnectConfig) {
  const remaining = new Set<AuthenticationType>(["password"]);
  if (config.privateKey) remaining.add("publickey");
  if (config.agent) remaining.add("agent");
  remaining.add("keyboard-interactive");

  let previous: AuthenticationType = "none";
  return (
    allowed: AuthenticationType[] | null,
    partial: boolean | null,
  ): AuthenticationType | false => {
    if (!allowed) return "none";
    if (partial && (previous === "password" || previous === "keyboard-interactive")) {
      remaining.delete("password");
      remaining.delete("keyboard-interactive");
    }
    for (const method of remaining) {
      if (!allowed.includes(method === "agent" ? "publickey" : method)) continue;
      remaining.delete(method);
      previous = method;
      return method;
    }
    return false;
  };
}

export function createKeyboardInteractiveResponder(
  password: string,
  reject: (error: Error) => void,
) {
  let answered = false;
  return (
    name: string,
    instructions: string,
    _lang: string,
    prompts: Prompt[],
    finish: KeyboardInteractiveCallback,
  ) => {
    if (prompts.length === 0) return finish([]);

    // 不回显不等于密码：OTP、PIN 也会隐藏。整轮提示必须明确且只有一项，
    // 否则直接中止认证，不能先发部分答案、用空串替代第二因素或等待握手超时。
    const [field] = prompts;
    if (
      answered ||
      prompts.length !== 1 ||
      field?.echo !== false ||
      !/^(?:password|密码)\s*[:：]?$/iu.test(field.prompt.trim()) ||
      !/^(?:ssh|login|password|密码)?$/iu.test(name.trim()) ||
      instructions.trim()
    ) {
      reject(
        new SSHAuthenticationError("SSH 认证失败：当前交互认证需要手动验证，无法自动填写登录密码"),
      );
      return;
    }
    answered = true;
    finish([password]);
  };
}

export function normalizeSSHConnectError(error: unknown): Error {
  const detail = typeof error === "object" && error !== null ? error : {};
  const level = "level" in detail ? detail.level : undefined;
  if (level === "client-authentication") {
    return new SSHAuthenticationError("SSH 认证失败：请检查用户名、凭据和服务器要求的认证方式");
  }

  if (level === "client-timeout") {
    // ssh2 对握手和保活使用同一个 level；第 countMax + 1 个周期才触发断线。
    if ("message" in detail && detail.message === "Keepalive timeout") {
      const seconds = (SSH_KEEPALIVE_INTERVAL_MS * (SSH_KEEPALIVE_COUNT_MAX + 1)) / 1000;
      return new Error(
        `SSH 保活超时：已建立的连接约 ${seconds} 秒未收到响应，请检查网络和远端 SSH 服务`,
      );
    }
    return new Error(
      `SSH 连接握手超时：未能在 ${SSH_READY_TIMEOUT_MS / 1000} 秒内建立 SSH 会话，请检查网络、服务器 SSH 服务或终端 SSH 配置差异`,
    );
  }

  if (error instanceof Error) {
    // ssh2 对不同私钥格式（OpenSSH 旧/新格式、PPK）会返回不同文案。
    // 之前仅匹配单一字符串，导致部分“缺少口令/口令错误”场景泄露底层错误文本，用户难以判断应输入哪种凭据。
    // 这里改为模式化归一化，把同类错误稳定映射成产品语义提示，便于用户直接修正输入。
    if (isMissingPrivateKeyPassphraseMessage(error.message)) {
      return new SSHAuthenticationError("SSH 私钥需要口令：检测到加密私钥，但当前未提供私钥口令");
    }
    if (isInvalidPrivateKeyPassphraseMessage(error.message)) {
      return new SSHAuthenticationError("SSH 私钥口令错误：无法解密私钥，请检查私钥口令是否正确");
    }
    if (
      error.message.startsWith("Cannot parse privateKey:") ||
      error.message === "privateKey value does not contain a (valid) private key"
    ) {
      return new SSHAuthenticationError("SSH 私钥格式无效，请检查私钥文件及口令");
    }
  }

  // ssh2 的错误可包含远端自定义断开原因、地址和本地路径；只展示已知类别。
  const code = "code" in detail ? detail.code : undefined;
  if (level === "client-dns" || code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new Error("SSH 主机名解析失败，请检查主机名和网络");
  }
  if (code === "ECONNREFUSED") return new Error("SSH 连接被拒绝，请检查端口和远端 SSH 服务");
  if (code === "ECONNRESET") return new Error("SSH 连接被对端重置");
  if (code === "ETIMEDOUT") return new Error("SSH 网络连接超时");
  if (level === "handshake") return new Error("SSH 握手失败，请检查客户端与远端的协议兼容性");
  return new Error("SSH 连接失败，请检查网络、主机和远端 SSH 服务");
}
