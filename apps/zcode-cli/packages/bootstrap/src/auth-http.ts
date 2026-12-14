import { createConfig } from "@zcode/adapters/config";
import { createNodeHttpClientAdapter } from "@zcode/adapters/http";
import type { EnvRecord } from "@zcode/adapters/model";
import type { HttpClientPort } from "@zcode/contracts";

/** 登录和独立 CLI 模型换证共用用户的代理、证书与网络设置。 */
export function createCliAuthHttpClient(env: EnvRecord): HttpClientPort {
  const { network } = createConfig({ env }).config;
  return createNodeHttpClientAdapter({
    env,
    proxyUrl: network.httpProxy,
    noProxy: network.noProxy,
    caCertFile: network.caCertFile,
    timeoutMs: network.timeout,
  });
}
