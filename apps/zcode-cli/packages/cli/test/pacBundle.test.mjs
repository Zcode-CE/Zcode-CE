import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { pacWasmPlugin, resolveBuildAliases } from "../scripts/build.mjs";

test("独立 CJS 按 PAC 选路，不从安装目录查找 QuickJS WASM", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zcode-pac-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = join(dir, "fetch.cjs");
  await build({
    entryPoints: [resolve(import.meta.dirname, "../../adapters/src/network/proxy-fetch.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "node22",
    plugins: [pacWasmPlugin],
    alias: resolveBuildAliases(),
    outfile,
  });
  const { createNetworkProxyFetch } = createRequire(import.meta.url)(outfile);
  const server = createServer((request, response) => {
    if (request.url === "/proxy.pac") {
      response.end(`function FindProxyForURL() { return "PROXY 127.0.0.1:${port}"; }`);
    } else {
      // 直连会收到相对路径，只有真正走代理才会带上完整目标。
      response.end(request.url);
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const fetch = createNetworkProxyFetch({ httpProxy: `pac+${base}/proxy.pac` });
  const response = await fetch(`${base}/target`, { signal: AbortSignal.timeout(5000) });
  assert.equal(await response.text(), `${base}/target`);
});
