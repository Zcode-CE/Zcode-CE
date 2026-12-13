import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { format } from "node:util";
import ssh2, { type AuthContext, type Connection } from "ssh2";
import { connectRemoteAuto } from "../src/remote/connect-auto.js";
import { SSHBackend } from "../src/remote/ssh-backend.js";
import {
  createKeyboardInteractiveResponder,
  normalizeSSHConnectError,
} from "../src/remote/sshAuth.js";

// 只在进程内生成临时身份。服务端在回环接口鉴权并返回退出状态，不执行收到的命令。
const hostKey = ssh2.utils.generateKeyPairSync("ed25519").private;
const password = randomUUID();
const passwordPrompt = { prompt: "Password: ", echo: false };

async function loopback(
  t: TestContext,
  authenticate: (ctx: AuthContext, peer: Connection) => void,
  options: { privateKey?: string; exitStatus?: (command: string) => number } = {},
) {
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (peer) => {
    peer.on("authentication", (ctx) => authenticate(ctx, peer));
    peer.on("session", (accept) => {
      accept().on("exec", (acceptExec, _reject, { command }) => {
        const channel = acceptExec();
        channel.exit(options.exitStatus?.(command) ?? 0);
        channel.end();
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const backend = new SSHBackend({
    host: address.address,
    port: address.port,
    username: "test",
    password,
    privateKey: options.privateKey,
  });
  t.after(async () => {
    backend.dispose();
    const closed = once(server, "close");
    server.close();
    await closed;
  });
  return backend;
}

async function runCommand(backend: SSHBackend) {
  const stream = await backend.exec("true");
  const { promise, resolve } = Promise.withResolvers<number>();
  stream.onClose(resolve);
  return promise;
}

test("只开放键盘登录：不预发普通密码；断开重连后仍能独立完成认证", { timeout: 5000 }, async (t) => {
  const methods: string[] = [];
  const backend = await loopback(t, (ctx) => {
    methods.push(ctx.method);
    if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"]);
    ctx.prompt(passwordPrompt, (answers) => {
      if (answers.length === 1 && answers[0] === password) ctx.accept();
      else ctx.reject();
    });
  });
  const disconnects: string[] = [];
  backend.onDidDisconnect(({ reason, error }) => disconnects.push(error?.message ?? reason));
  assert.equal(await runCommand(backend), 0);
  const old = backend["client"];
  old.emit("error", Object.assign(new Error("Keepalive timeout"), { level: "client-timeout" }));
  const next = runCommand(backend);
  old.emit("error", new Error(password));
  old.emit("close");
  assert.equal(await next, 0);
  assert.deepEqual(methods, ["none", "keyboard-interactive", "none", "keyboard-interactive"]);
  assert.equal(disconnects.length, 1);
  assert.match(disconnects[0]!, /保活.*60 秒/u);
});

test("多轮键盘认证：第一轮可以输入密码，下一轮验证码不能复用它", { timeout: 5000 }, async (t) => {
  const responses: string[][] = [];
  const backend = await loopback(t, (ctx) => {
    if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"]);
    ctx.prompt({ prompt: "密码：", echo: false }, (first) => {
      responses.push(first);
      ctx.prompt({ prompt: `OTP ${password}`, echo: false }, (second) => {
        responses.push(second);
        ctx.reject();
      });
    });
  });
  await assert.rejects(runCommand(backend), (error: Error) => {
    assert.match(error.message, /交互认证/u);
    assert.ok(!error.message.includes(password));
    return true;
  });
  assert.deepEqual(responses, [[password]]);
});

test("密码通过第一步：不能再当第二因素或在探测和回退中反复提交", { timeout: 5000 }, async (t) => {
  const methods: string[] = [];
  const backend = await loopback(t, (ctx) => {
    methods.push(ctx.method);
    if (ctx.method === "none") return ctx.reject(["password"]);
    if (ctx.method === "password") {
      return ctx.reject(["keyboard-interactive"], ctx.password === password);
    }
    if (ctx.method === "keyboard-interactive") ctx.prompt(passwordPrompt, () => ctx.reject());
  });
  const candidate = `/private/${randomUUID()}/zcode-server`;
  const logs: string[] = [];
  for (const method of ["debug", "log", "warn", "error"] as const) {
    t.mock.method(console, method, (...parts: unknown[]) => logs.push(format(...parts)));
  }
  await assert.rejects(
    connectRemoteAuto(backend, { env: { ZCODE_SERVER_BIN: candidate } }),
    (error: Error) => {
      assert.match(error.message, /认证失败/u);
      logs.push(error.message);
      return true;
    },
  );
  assert.ok(logs.every((line) => !line.includes(candidate) && !line.includes(password)));
  await assert.rejects(runCommand(backend), /已释放/u);
  assert.deepEqual(methods, ["none", "password"]);
});

test(
  "SSH 认证成功但缺少 daemon：复用连接回退，并报告 stdio 的实际失败",
  { timeout: 5000 },
  async (t) => {
    let logins = 0;
    const backend = await loopback(
      t,
      (ctx) => {
        if (ctx.method !== "password" || ctx.password !== password) return ctx.reject(["password"]);
        ++logins;
        ctx.accept();
      },
      // 所有 daemon 候选均不存在，stdio 的环境探测再以不同的状态码退出。
      { exitStatus: (command) => (command.includes("status --json") ? 127 : 42) },
    );
    await assert.rejects(connectRemoteAuto(backend, { env: {}, skipDeploy: true }), /code 42/u);
    assert.equal(logins, 1);
  },
);

test("公钥签名通过后仍需密码：保留用户提供的两个独立因素", { timeout: 5000 }, async (t) => {
  const keys = ssh2.utils.generateKeyPairSync("ed25519");
  const key = ssh2.utils.parseKey(keys.public);
  assert.ok(!(key instanceof Error));
  let verified = false;
  const backend = await loopback(
    t,
    (ctx) => {
      if (ctx.method === "none") return ctx.reject(["publickey"]);
      if (ctx.method === "publickey" && ctx.key.data.equals(key.getPublicSSH())) {
        if (!ctx.signature) return ctx.accept();
        verified = !!ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo);
        return ctx.reject(["password"], verified);
      }
      if (verified && ctx.method === "password" && ctx.password === password) ctx.accept();
      else ctx.reject();
    },
    { privateKey: keys.private },
  );
  assert.equal(await runCommand(backend), 0);
});

test("误选公钥文件：在本地报告私钥错误，不把密钥交给远端或尝试 stdio", async (t) => {
  const backend = await loopback(t, () => assert.fail("不应发起认证"), {
    privateKey: ssh2.utils.generateKeyPairSync("ed25519").public,
  });
  await assert.rejects(connectRemoteAuto(backend, { env: {} }), /私钥格式/u);
  await assert.rejects(runCommand(backend), /已释放/u);
});

test(
  "服务器要求改密：不等握手超时，不显示服务端提示或尝试设新密码",
  { timeout: 5000 },
  async (t) => {
    const backend = await loopback(t, (ctx) => {
      if (ctx.method !== "password") return ctx.reject(["password"]);
      ctx.requestChange(password, () => assert.fail("不应自动修改密码"));
    });
    await assert.rejects(runCommand(backend), (error: Error) => {
      assert.match(error.message, /修改密码/u);
      assert.ok(!error.message.includes(password));
      return true;
    });
  },
);

test(
  "握手中对端退出：并发请求一起失败，不误报掉线；迟到结果不能干扰重试",
  { timeout: 5000 },
  async (t) => {
    let attempts = 0;
    const backend = await loopback(t, (ctx, peer) => {
      if (ctx.method === "none" && ++attempts === 1) return peer.end();
      if (ctx.method === "password" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    const old = backend["client"];
    const disconnects: string[] = [];
    backend.onDidDisconnect(({ reason }) => disconnects.push(reason));
    await Promise.all([
      assert.rejects(runCommand(backend), /认证.*关闭/u),
      assert.rejects(runCommand(backend), /认证.*关闭/u),
    ]);
    const next = runCommand(backend);
    old.emit("ready");
    old.emit("error", new Error(password));
    assert.equal(await next, 0);
    assert.equal(attempts, 2);
    assert.deepEqual(disconnects, []);
  },
);

test("认证等待中取消：关闭实际连接，迟到的密码请求不收答复", { timeout: 5000 }, async (t) => {
  const pending = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let requests = 0;
  const backend = await loopback(t, (_ctx, peer) => {
    ++requests;
    peer.once("close", closed.resolve);
    pending.resolve();
  });
  const controller = new AbortController();
  const result = connectRemoteAuto(backend, { signal: controller.signal });
  await pending.promise;
  const client = backend["client"];
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  client.emit("keyboard-interactive", "", "", "", [passwordPrompt], () => {
    assert.fail("取消后不再答复");
  });
  await closed.promise;
  assert.equal(requests, 1);
});

test("回显、混合、模糊或重复的提示不能获取静态密码", () => {
  for (const [title, instructions, prompts] of [
    ["", "", [{ prompt: "Password:", echo: true }]],
    ["", "", [passwordPrompt, { prompt: "OTP:", echo: false }]],
    ["", "", [{ prompt: "One-time password:", echo: false }]],
    ["", "", [{ prompt: "PIN:", echo: false }]],
    ["OTP", "", [passwordPrompt]],
    ["", "Password + OTP", [passwordPrompt]],
  ] as const) {
    let rejected = false;
    const respond = createKeyboardInteractiveResponder(password, () => {
      rejected = true;
    });
    respond(title, instructions, "", [...prompts], () => assert.fail("不应答复"));
    assert.ok(rejected);
  }
  const responses: string[][] = [];
  const respond = createKeyboardInteractiveResponder(password, () => responses.push([]));
  for (let i = 0; i < 2; i++) {
    respond("", "", "", [passwordPrompt], (answers) => responses.push(answers));
  }
  assert.deepEqual(responses, [[password], []]);
});

test("连接错误保留可操作的分类，不传播原始地址、提示或错误对象", () => {
  for (const error of [
    password,
    new Error(password),
    Object.assign(new Error(password), { code: "ECONNREFUSED" }),
  ]) {
    assert.ok(!String(normalizeSSHConnectError(error)).includes(password));
  }
  assert.match(normalizeSSHConnectError({ level: "client-timeout" }).message, /握手超时/u);
  assert.match(
    normalizeSSHConnectError(new Error("Cannot parse privateKey: bad passphrase")).message,
    /私钥口令错误/u,
  );
});
