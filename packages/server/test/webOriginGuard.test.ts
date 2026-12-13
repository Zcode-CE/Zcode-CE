import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { ServiceCollection } from "@zcode/services";
import { ZCODE_RPC_HOST_CAPABILITY_HEADER } from "@zcode/shared";
import { createHttpServer, type HttpServerOptions } from "../src/http.js";
import {
  buildSecurityHeaders,
  evaluateRequestOrigin,
  evaluateUpgradeOrigin,
  parseTrustedOrigins,
  shouldGuardRequest,
} from "../src/webExposureGuard.js";

const TOKEN = "s3cret";
const OTHER_PORT = 3799; // 只用于构造「同 host 不同端口」的跨源 Origin
const SELF_ORIGIN = "http://127.0.0.1:3030";
const CROSS_SITE_ORIGIN = "https://attacker.example";
/** 反代部署常见的「同站但不同端口」：不同于 CROSS_SITE_ORIGIN 的另一类跨源（same-site, cross-origin）。 */
const SAME_SITE_DIFFERENT_PORT = "http://127.0.0.1:" + OTHER_PORT;

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "zcode-origin-guard-"));
  const staticRoot = join(root, "web");
  await mkdir(join(staticRoot, "assets"), { recursive: true });
  await writeFile(join(staticRoot, "index.html"), "<!doctype html><title>shell-fixture</title>");
  await writeFile(join(staticRoot, "assets/app.js"), "console.log('shell-asset');");
  return { root, staticRoot };
}

async function withServer(
  options: HttpServerOptions,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createHttpServer(new ServiceCollection(), 0, options);
  try {
    if (!server.listening) {
      await new Promise<void>((resolve) => {
        server.once("listening", () => resolve());
      });
    }
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await run("http://127.0.0.1:" + port);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

/** 拿到一个合法 cookie（走 `?token=` 落地链路，与手机首次打开一致）。 */
async function authorizedCookie(baseUrl: string): Promise<string> {
  const response = await fetch(baseUrl + "/api/server-info?token=" + TOKEN);
  assert.equal(response.status, 200, "带 ?token= 的落地请求必须 200");
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  assert.match(cookie, /zcode_lite_token=/);
  return cookie;
}

/** 探测一次 WS 升级结果："OPEN" / "HTTP <code>" / "ERROR ..." / "TIMEOUT"。 */
function probeWebSocket(
  wsBaseUrl: string,
  path: string,
  headers?: Record<string, string>,
): Promise<string> {
  return new Promise<string>((resolve) => {
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const socket = new WebSocket(wsBaseUrl + path, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      socket.terminate();
      finish("TIMEOUT");
    }, 5000);
    socket.on("open", () => {
      socket.close();
      finish("OPEN");
    });
    socket.on("unexpected-response", (_request, response) => {
      finish("HTTP " + response.statusCode);
    });
    socket.on("error", (error) => {
      // 被拒绝时 ws 客户端可能只发 error 事件，错误消息里带状态码，从中提取以便断言。
      const match = /Unexpected server response: (\d+)/.exec(error.message);
      finish(match ? "HTTP " + match[1] : "ERROR " + error.message);
    });
  });
}

/** 与 probeWebSocket 同形，但把被拒的 HTTP 响应对象交回来（用于断言拒绝响应也带安全头）。 */
function probeWebSocketResponse(url: string, headers: Record<string, string>): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const socket = new WebSocket(url, { headers, handshakeTimeout: 5000 });
    socket.on("unexpected-response", (_request, response) => {
      // ws 的 IncomingMessage 是流：必须把 body 读出来再包成 Response，
      // 否则断言响应体只会看到空串（「HTTP 层拒绝」的价值恰恰在于客户端能拿到原因）。
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        resolve(
          new Response(Buffer.concat(chunks), {
            status: response.statusCode ?? 0,
            headers: Object.entries(response.headers).flatMap(([name, value]) =>
              value === undefined
                ? []
                : Array.isArray(value)
                  ? value.map((v): [string, string] => [name, v])
                  : [[name, String(value)] as [string, string]],
            ),
          }),
        );
      });
    });
    socket.on("open", () => {
      socket.close();
      reject(new Error("意外：跨站 WS 竟然升级成功"));
    });
    socket.on("error", (error) => reject(error));
  });
}

test("来源校验覆盖所有 WS 路径与 HTTP 写请求，读请求除外", () => {
  // 保护范围的预期不能从 shouldGuardRequest 的实际结果推导，否则漏掉写方法也能通过。
  const endpoints = [
    ["GET", "/ws", true],
    ["GET", "/ws/host", true],
    ["GET", "/ws/remote/x", true],
    ["POST", "/api/rpc-host-capability", true],
    ["POST", "/api/connect-remote", true],
    ["PUT", "/api/anything", true],
    ["PATCH", "/api/anything", true],
    ["DELETE", "/api/anything", true],
    ["GET", "/api/server-info", false],
    ["HEAD", "/api/server-info", false],
    ["GET", "/", false],
  ] as const;
  for (const [method, pathname, guarded] of endpoints) {
    assert.equal(shouldGuardRequest(method, pathname), guarded, `${method} ${pathname}`);
  }
});

test("同源和无 Origin 放行，跨源、端口不同或 null 拒绝", () => {
  const origins = [
    [undefined, true],
    [CROSS_SITE_ORIGIN, false],
    [SAME_SITE_DIFFERENT_PORT, false],
    ["null", false],
    [SELF_ORIGIN, true],
  ] as const;
  for (const [originHeader, allowed] of origins) {
    const decision = evaluateRequestOrigin({
      originHeader,
      hostHeader: "127.0.0.1:3030",
      protocol: "http:",
    });
    assert.equal(decision.allowed, allowed, `Origin=${originHeader}`);
  }
});

test("升级判定：WS 路径恒在保护面内（不管用什么方法探查），HTTP 读方法不在", () => {
  for (const pathname of ["/ws", "/ws/host", "/ws/remote/xyz"]) {
    assert.equal(
      evaluateUpgradeOrigin(
        { pathname, originHeader: CROSS_SITE_ORIGIN, hostHeader: "127.0.0.1:3030" },
        [],
      ).allowed,
      false,
      pathname + " 的跨源升级必须被拒（HTTP 层 gate 用的就是这个判定）",
    );
    assert.equal(
      evaluateUpgradeOrigin({ pathname, hostHeader: "127.0.0.1:3030" }, []).allowed,
      true,
      pathname + " 无 Origin 时必须放行（非浏览器客户端路径）",
    );
  }
  assert.equal(shouldGuardRequest("GET", "/ws"), true);
  assert.equal(shouldGuardRequest("GET", "/api/server-info"), false, "GET 读接口不在保护面内");
  assert.equal(
    shouldGuardRequest("POST", "/api/server-info"),
    true,
    "同路径一旦是写方法就必须保护",
  );
});

test("同源判定：默认端口等价，拒绝不同协议、非 HTTP(S) 或无法解析的来源", () => {
  const decide = (origin: string, host: string, protocol = "http:") =>
    evaluateRequestOrigin({ originHeader: origin, hostHeader: host, protocol }).allowed;

  assert.equal(
    decide("https://panel.example", "panel.example:443", "https:"),
    true,
    "显式 :443 与缺省端口应等价",
  );
  assert.equal(decide("https://panel.example:443", "panel.example", "https:"), true);
  assert.equal(decide("http://panel.example", "panel.example:8443"), false, "端口不同必须拒绝");
  assert.equal(decide("https://panel.example", "panel.example"), false, "协议不同必须拒绝");
  assert.equal(
    decide("https://panel.example/evil", "panel.example"),
    false,
    "带路径的输入也不能让 HTTPS 与 HTTP 同源",
  );
  assert.equal(decide("file:///etc/passwd", "panel.example"), false, "非 http(s) 协议应拒绝");
  assert.equal(decide("not a url", "panel.example"), false, "不可解析的 Origin 应拒绝");
  assert.equal(decide(CROSS_SITE_ORIGIN, "panel.example", "https:"), false);
});

test("跨源合法部署：只有登记在 trustedOrigins 里的来源才放行", () => {
  const trusted = parseTrustedOrigins(
    "https://panel.example, http://gateway.internal:8443 , ,nonsense",
  );
  assert.deepEqual(
    trusted,
    ["https://panel.example", "http://gateway.internal:8443"],
    "缺省端口应被归一化，空项与不可解析项应被丢弃",
  );
  const decide = (origin: string) =>
    evaluateRequestOrigin(
      {
        originHeader: origin,
        hostHeader: "127.0.0.1:3030",
        protocol: "http:",
      },
      trusted,
    ).allowed;
  assert.equal(decide("https://panel.example"), true, "显式登记的来源应放行");
  assert.equal(decide("http://gateway.internal:8443"), true, "带端口登记的来源应放行");
  assert.equal(decide("https://other.example"), false, "未登记来源仍拒绝");
});

test("安全响应头：nosniff 和 DENY 不依赖 CSP；HSTS 仅在显式开启且连接安全时下发", () => {
  const defaults = buildSecurityHeaders({ secure: false });
  assert.equal(defaults["X-Content-Type-Options"], "nosniff");
  assert.equal(defaults["X-Frame-Options"], "DENY");
  assert.equal(defaults["Referrer-Policy"], "no-referrer");
  assert.equal(defaults["Content-Security-Policy-Report-Only"], "frame-ancestors 'none'");
  assert.equal(defaults["Content-Security-Policy"], undefined, "默认不得 enforce（先观察期）");
  assert.equal(defaults["Strict-Transport-Security"], undefined, "默认不得下发 HSTS");

  assert.equal(
    buildSecurityHeaders({ secure: false, hsts: true })["Strict-Transport-Security"],
    undefined,
    "明文 http 下不得下发 HSTS（否则把用户锁出明文入口）",
  );
  assert.match(
    buildSecurityHeaders({ secure: true, hsts: true })["Strict-Transport-Security"] ?? "",
    /^max-age=31536000; includeSubDomains$/,
  );
  assert.equal(
    buildSecurityHeaders({ secure: true, cspMode: "enforce" })["Content-Security-Policy"],
    "frame-ancestors 'none'",
  );
  assert.equal(
    buildSecurityHeaders({ secure: true, cspMode: "off" })["Content-Security-Policy-Report-Only"],
    undefined,
  );
  assert.equal(
    buildSecurityHeaders({ secure: true, cspMode: "off" })["X-Frame-Options"],
    "DENY",
    "点击劫持防护与 CSP 模式无关，不得被 off 一并关掉",
  );
});

// ---------------------------------------------------------------------------
// 二、打到最终消费点：真实服务端 + 真实 WS 客户端 + 真实 HTTP 请求
// ---------------------------------------------------------------------------

test("真实服务端：五档 × WS 与危险 HTTP 端点的实测结果", async () => {
  const fixture = await createFixture();
  try {
    await withServer({ authToken: TOKEN, staticRoot: fixture.staticRoot }, async (baseUrl) => {
      const wsBaseUrl = baseUrl.replace("http://", "ws://");
      const cookie = await authorizedCookie(baseUrl);
      const cookieHeader = { Cookie: cookie };

      // ① 无凭据 + 无 Origin ⇒ 401（令牌层）。这条钉住既有语义不被来源层改写。
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws"),
        "HTTP 401",
        "无凭据无 Origin 应仍是 401",
      );

      // ② 带凭据 + 无 Origin ⇒ 允许升级（非浏览器客户端路径，含既有鉴权覆盖测试与 CLI/桌面）。
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws", cookieHeader),
        "OPEN",
        "带 cookie 且无 Origin 应允许",
      );

      // ③ 带凭据 + 错误 Origin ⇒ 403（**核心安全断言**）。
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws", { ...cookieHeader, Origin: CROSS_SITE_ORIGIN }),
        "HTTP 403",
        "带 cookie 的跨站 WS 必须被拒",
      );
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws/host", { ...cookieHeader, Origin: CROSS_SITE_ORIGIN }),
        "HTTP 403",
      );
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws/remote/x", {
          ...cookieHeader,
          Origin: CROSS_SITE_ORIGIN,
        }),
        "HTTP 403",
      );
      // same-site 不同端口同样拒绝。
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws", {
          ...cookieHeader,
          Origin: SAME_SITE_DIFFERENT_PORT,
        }),
        "HTTP 403",
      );

      // ④ 带凭据 + 同源 Origin ⇒ 允许升级（浏览器正常路径）。
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws", { ...cookieHeader, Origin: baseUrl }),
        "OPEN",
        "同源 Browser 客户端必须照旧可用",
      );

      // ⑤ 危险 HTTP 端点：错误 Origin ⇒ 403 且**不签发 capability**。
      const crossSite = await fetch(baseUrl + "/api/rpc-host-capability", {
        method: "POST",
        headers: { ...cookieHeader, Origin: CROSS_SITE_ORIGIN },
      });
      assert.equal(crossSite.status, 403, "跨站 POST 必须 403");
      const body = await crossSite.text();
      assert.doesNotMatch(body, /capability/i, "403 响应体不得包含 capability");
      assert.match(body, /跨站/, "403 必须给出可操作原因");

      // 同源 POST ⇒ 200 且真的签发 capability（证明拒绝是「按来源」而不是「把端点打死了」）。
      const sameOrigin = await fetch(baseUrl + "/api/rpc-host-capability", {
        method: "POST",
        headers: { ...cookieHeader, Origin: baseUrl },
      });
      assert.equal(sameOrigin.status, 200, "同源 POST 必须仍能签发 capability");
      const issued = (await sameOrigin.json()) as { capability?: string };
      assert.ok(issued.capability, "同源应拿到 capability");

      const hostHeaders = {
        ...cookieHeader,
        [ZCODE_RPC_HOST_CAPABILITY_HEADER]: issued.capability,
      };
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws/host", { ...hostHeaders, Origin: CROSS_SITE_ORIGIN }),
        "HTTP 403",
      );
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws/host", hostHeaders),
        "OPEN",
        "跨站拒绝不得消耗 Host 票据",
      );
      assert.equal(
        await probeWebSocket(wsBaseUrl, "/ws/host", hostHeaders),
        "HTTP 401",
        "成功升级后不能重用 Host 票据",
      );

      // 无 Origin + 带凭据（curl/CLI）⇒ 放行，且 capability 可用。
      const noOrigin = await fetch(baseUrl + "/api/rpc-host-capability", {
        method: "POST",
        headers: cookieHeader,
      });
      assert.equal(noOrigin.status, 200, "无 Origin 的 CLI/curl 路径不得被误伤");

      // 写方法的跨站 POST /api/connect-remote 同样拒绝（这条同时挡住服务端替攻击者出网）。
      const connectRemote = await fetch(baseUrl + "/api/connect-remote", {
        method: "POST",
        headers: { ...cookieHeader, Origin: CROSS_SITE_ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ kind: "ssh" }),
      });
      assert.equal(connectRemote.status, 403, "跨站 POST /api/connect-remote 必须 403");
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("真实服务端：安全响应头打到静态壳、API 401 与 WS 拒绝响应上", async () => {
  const fixture = await createFixture();
  try {
    await withServer({ authToken: TOKEN, staticRoot: fixture.staticRoot }, async (baseUrl) => {
      for (const [label, response] of [
        ["SPA 壳", await fetch(baseUrl + "/")],
        ["静态资产", await fetch(baseUrl + "/assets/app.js")],
        ["未授权 API", await fetch(baseUrl + "/api/server-info")],
        [
          // fetch/undici 不允许手工设置 Upgrade 头，这里用真实 WS 客户端拿被拒响应，
          // 顺便证明「拒绝响应」本身也带安全头。
          "跨站 WS 拒绝",
          await (async () => {
            const cookie = await authorizedCookie(baseUrl);
            const rejected = await probeWebSocketResponse(
              baseUrl.replace("http://", "ws://") + "/ws",
              {
                Cookie: cookie,
                Origin: CROSS_SITE_ORIGIN,
              },
            );
            assert.equal(rejected.status, 403, "跨站升级必须在 HTTP 层被拒");
            const rejectionBody = await rejected.text();
            assert.match(
              rejectionBody,
              /跨站/,
              "被拒的升级请求必须拿到可操作原因（而不是空的 403）",
            );
            assert.equal(
              rejected.headers.get("x-zcode-cross-site-rejected"),
              "1",
              "被拒的升级响应必须带来源拒绝标记头",
            );
            return rejected;
          })(),
        ],
      ] as const) {
        assert.equal(
          response.headers.get("x-content-type-options"),
          "nosniff",
          label + " 缺 nosniff",
        );
        assert.equal(
          response.headers.get("x-frame-options"),
          "DENY",
          label + " 缺 X-Frame-Options",
        );
        assert.equal(
          response.headers.get("referrer-policy"),
          "no-referrer",
          label + " 缺 Referrer-Policy",
        );
        assert.equal(
          response.headers.get("content-security-policy-report-only"),
          "frame-ancestors 'none'",
          label + " 缺 report-only CSP",
        );
        assert.equal(
          response.headers.get("strict-transport-security"),
          null,
          label + " 明文下不得有 HSTS",
        );
      }
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("真实服务端：跨源 GET 仍需令牌，跨源 POST 在令牌校验之前拒绝", async () => {
  await withServer({ authToken: TOKEN }, async (baseUrl) => {
    const headers = { Origin: CROSS_SITE_ORIGIN };
    const get = await fetch(baseUrl + "/api/server-info", { headers });
    assert.equal(get.status, 401);
    assert.equal(get.headers.get("access-control-allow-origin"), null);
    const post = await fetch(baseUrl + "/api/rpc-host-capability", { method: "POST", headers });
    assert.equal(post.status, 403);
  });
});

test("真实服务端：TLS 反代标记不能代替 HTTPS 来源白名单", async () => {
  const origin = "https://panel.example";
  const proxy = { "X-Forwarded-Proto": "https", Origin: origin };
  for (const trusted of [false, true]) {
    await withServer(
      {
        authToken: TOKEN,
        trustedHosts: [{ host: "panel.example" }],
        trustedOrigins: trusted ? [origin] : [],
      },
      async (baseUrl) => {
        const cookie = await authorizedCookie(baseUrl);
        const headers = { ...proxy, Host: "panel.example", Cookie: cookie };
        const result = await probeWebSocket(baseUrl.replace("http://", "ws://"), "/ws", headers);
        assert.equal(result, trusted ? "OPEN" : "HTTP 403");
      },
    );
  }
});

test("真实服务端：TLS 转发头影响 Cookie；写请求仍需登记外部来源", async () => {
  const origin = "https://panel.example";
  await withServer({ authToken: TOKEN, trustedOrigins: [origin] }, async (baseUrl) => {
    const proxy = { "X-Forwarded-Proto": "https" };
    const login = await fetch(baseUrl + "/api/server-info?token=" + TOKEN, { headers: proxy });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie");
    assert.ok(setCookie);
    assert.match(setCookie, /;\s*Secure(?:;|$)/i);
    const cookie = setCookie.split(";", 1)[0];
    assert.ok(cookie);
    assert.match(cookie, /^zcode_lite_token=/);
    const post = (originHeader: string) =>
      fetch(baseUrl + "/api/rpc-host-capability", {
        method: "POST",
        headers: { ...proxy, Cookie: cookie, Origin: originHeader },
      });
    assert.equal((await post(origin)).status, 200);
    assert.equal((await post(CROSS_SITE_ORIGIN)).status, 403);
    assert.equal((await post(baseUrl.replace("http:", "https:"))).status, 403);
  });
});
