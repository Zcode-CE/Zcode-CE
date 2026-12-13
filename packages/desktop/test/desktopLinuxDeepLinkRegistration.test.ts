import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ZCODE_PRODUCT_FLAVOR } from "@zcode/shared";
import { resolveLinuxDesktopFileNameForFlavor } from "../scripts/desktop-product-identity.mjs";
import { registerLinuxDeepLinkProtocol } from "../src/main/desktopLinuxDeepLinkRegistration.js";
import { stubApp } from "./support/electronStub.mjs";

/**
 * Linux zcode:// deep link 注册的身份对齐契约。
 *
 * 为什么必须钉住：fork 把产品身份从 zcode 改成 zcode-ce，但注册代码里写死了官方 ZCode 的桌面条目名
 * zcode.desktop。在同时装了官方版的机器上（官方包占用 /usr/share/applications/zcode.desktop），
 * 这段代码会命中"系统级条目已存在"分支：删掉自己的用户级条目、却仍把 xdg-mime default 指向
 * zcode.desktop —— 于是 zcode:// 的默认 handler 归官方版，用户点登录后回调被官方版接管。
 * 这条回归是用户可见且静默的（日志还报"注册成功"），只能靠测试钉住。
 *
 * 运行：cd packages/desktop && node --import tsx --test test/desktopLinuxDeepLinkRegistration.test.ts
 */

const OFFICIAL_DESKTOP_ENTRY = [
  "[Desktop Entry]",
  "Name=ZCode",
  "Exec=zcode %U",
  "Terminal=false",
  "Type=Application",
  "Icon=zcode",
  "StartupWMClass=ZCode",
  "Comment=ZCode Desktop App",
  "MimeType=x-scheme-handler/zcode;",
  "Categories=Development;",
  "",
].join("\n");

interface Harness {
  root: string;
  homeDir: string;
  dataHome: string;
  systemDir: string;
  commands: string[][];
  logs: string[];
  dispose: () => void;
}

function createHarness(prefix: string): Harness {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, "home");
  const dataHome = join(root, "xdgdata");
  const systemDir = join(root, "sysapplications");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(systemDir, { recursive: true });
  return {
    root,
    homeDir,
    dataHome,
    systemDir,
    commands: [],
    logs: [],
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runRegistration(
  harness: Harness,
  options: {
    desktopFileName?: string;
    productName?: string;
    appImage?: string;
    iconSourcePath?: string;
    xdgStatus?: number;
  } = {},
): void {
  registerLinuxDeepLinkProtocol({
    executablePath: "/opt/ZCode-CE/zcode-ce",
    homeDir: harness.homeDir,
    productName: options.productName ?? "ZCode-CE",
    env: { XDG_DATA_HOME: harness.dataHome, APPIMAGE: options.appImage },
    iconSourcePath: options.iconSourcePath,
    argv: ["/opt/ZCode-CE/zcode-ce"],
    logger: {
      info: (...args: unknown[]) => harness.logs.push("INFO " + args.map(String).join(" ")),
      warn: (...args: unknown[]) => harness.logs.push("WARN " + args.map(String).join(" ")),
    },
    registerElectronProtocolClient: () => {
      harness.commands.push(["electron"]);
    },
    runCommand: (command, args) => {
      harness.commands.push([command, ...args]);
      return { status: command === "xdg-mime" ? (options.xdgStatus ?? 0) : 0, stderr: "" };
    },
    systemApplicationDirs: [harness.systemDir],
    ...(options.desktopFileName ? { desktopFileName: options.desktopFileName } : {}),
  });
}

function userDesktopPath(harness: Harness, fileName: string): string {
  return join(harness.dataHome, "applications", fileName);
}

function xdgMimeTarget(harness: Harness): string | undefined {
  const call = harness.commands.find((entry) => entry[0] === "xdg-mime");
  return call?.[2];
}

test("桌面条目名跟随产品身份，不写死官方 ZCode 的名字", () => {
  assert.equal(resolveLinuxDesktopFileNameForFlavor("production"), "zcode-ce.desktop");
  assert.equal(resolveLinuxDesktopFileNameForFlavor("preview"), "zcode-ce-preview.desktop");
  // 缺省值必须是身份名：写死 zcode.desktop 会让 CE 去抢/让官方版的 handler。
  assert.notEqual(
    resolveLinuxDesktopFileNameForFlavor(ZCODE_PRODUCT_FLAVOR),
    "zcode.desktop",
    "CE 的桌面条目名不得与官方 ZCode 相同",
  );
});

test("只有官方 zcode.desktop 时，CE 仍写出自己的用户级条目并指向自己", () => {
  const harness = createHarness("ce-deeplink-official-");
  try {
    writeFileSync(join(harness.systemDir, "zcode.desktop"), OFFICIAL_DESKTOP_ENTRY);
    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    const ownPath = userDesktopPath(harness, "zcode-ce.desktop");
    assert.equal(existsSync(ownPath), true, "官方条目不是同 ID 条目，不得抑制 CE 的用户级注册");
    assert.match(readFileSync(ownPath, "utf8"), /Exec="\/opt\/ZCode-CE\/zcode-ce" %U/);
    assert.equal(xdgMimeTarget(harness), "zcode-ce.desktop", "handler 必须指向 CE 自己");
  } finally {
    harness.dispose();
  }
});

test("官方 zcode.desktop 不被 CE 修改或删除", () => {
  const harness = createHarness("ce-deeplink-untouched-");
  try {
    const officialPath = join(harness.systemDir, "zcode.desktop");
    writeFileSync(officialPath, OFFICIAL_DESKTOP_ENTRY);
    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    assert.equal(existsSync(officialPath), true, "官方包的文件不属于 CE，不许删");
    assert.equal(readFileSync(officialPath, "utf8"), OFFICIAL_DESKTOP_ENTRY, "逐字节不得改动");
    assert.equal(
      harness.commands.some((entry) => entry.includes("zcode.desktop")),
      false,
      "CE 不得再把 handler 指向官方条目",
    );
  } finally {
    harness.dispose();
  }
});

test("存在自己的系统级条目时清理遗留用户级条目，但仍指向自己的条目", () => {
  const harness = createHarness("ce-deeplink-system-own-");
  try {
    writeFileSync(join(harness.systemDir, "zcode-ce.desktop"), OFFICIAL_DESKTOP_ENTRY);
    // 旧 AppImage 写下的遗留用户级条目（带归属标记）应被清理。
    const legacyPath = userDesktopPath(harness, "zcode-ce.desktop");
    mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
    writeFileSync(
      legacyPath,
      [
        "[Desktop Entry]",
        "Name=ZCode-CE",
        "Comment=ZCode-CE Desktop App",
        'Exec="/opt/old/zcode-ce" %U',
        "Type=Application",
        "",
      ].join("\n"),
    );

    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    assert.equal(existsSync(legacyPath), false, "本应用写的遗留用户级条目应被清理");
    assert.equal(xdgMimeTarget(harness), "zcode-ce.desktop");
  } finally {
    harness.dispose();
  }
});

test("用户手写的同名条目（无归属标记）保留不清理", () => {
  const harness = createHarness("ce-deeplink-user-authored-");
  try {
    writeFileSync(join(harness.systemDir, "zcode-ce.desktop"), OFFICIAL_DESKTOP_ENTRY);
    const handWritten = userDesktopPath(harness, "zcode-ce.desktop");
    mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
    writeFileSync(handWritten, "[Desktop Entry]\nName=My Custom\nExec=custom %U\n");

    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    assert.equal(existsSync(handWritten), true, "无归属标记的条目是用户自定义，不许删");
    assert.match(readFileSync(handWritten, "utf8"), /My Custom/);
    assert.deepEqual(harness.commands, [], "用户项遮蔽系统项，不能把它注册为默认处理器");
    assert.ok(!harness.logs.some((line) => line.includes("已指向系统级")));
  } finally {
    harness.dispose();
  }
});

test("没有系统级条目时也保留其他身份的同名用户条目，不请求默认关联", (t) => {
  const harness = createHarness("ce-deeplink-other-owner-");
  t.after(harness.dispose);
  const ownPath = userDesktopPath(harness, "zcode-ce.desktop");
  const otherEntry = "[Desktop Entry]\nComment=ZCode-CE Preview Desktop App\nExec=custom %U\n";
  mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
  writeFileSync(ownPath, otherEntry);

  runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

  assert.equal(readFileSync(ownPath, "utf8"), otherEntry);
  assert.deepEqual(harness.commands, []);
  assert.ok(harness.logs.some((line) => line.startsWith("WARN")));
});

test(
  "用户级条目是符号链接时，即使目标含归属标记也不改写或注册",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const harness = createHarness("ce-deeplink-symlink-");
    t.after(harness.dispose);
    const target = userDesktopPath(harness, "custom.desktop");
    const original = "[Desktop Entry]\nComment=ZCode-CE Desktop App\nExec=custom %U\n";
    mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
    writeFileSync(target, original);
    symlinkSync(target, userDesktopPath(harness, "zcode-ce.desktop"));

    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    assert.equal(readFileSync(target, "utf8"), original);
    assert.deepEqual(harness.commands, []);
  },
);

test(
  "AppImage 桌面条目的图标按身份安装，不覆盖官方图标或跟随用户链接",
  {
    skip: process.platform === "win32",
  },
  (t) => {
    const harness = createHarness("ce-appimage-icons-");
    t.after(harness.dispose);
    const icons = join(harness.dataHome, "icons/hicolor/512x512/apps");
    mkdirSync(icons, { recursive: true });
    const official = join(icons, "zcode.png");
    writeFileSync(official, "official");
    const source = join(harness.root, "icon.png");
    for (const name of ["zcode-ce", "zcode-ce-preview"]) {
      writeFileSync(source, name);
      runRegistration(harness, {
        appImage: `/opt/${name}.AppImage`,
        desktopFileName: `${name}.desktop`,
        iconSourcePath: source,
      });
      const entry = readFileSync(userDesktopPath(harness, `${name}.desktop`), "utf8");
      assert.ok(entry.split("\n").includes(`Icon=${name}`));
      assert.equal(readFileSync(join(icons, `${name}.png`), "utf8"), name);
    }
    assert.equal(readFileSync(join(icons, "zcode-ce.png"), "utf8"), "zcode-ce");
    const linked = join(icons, "zcode-ce-preview.png");
    rmSync(linked);
    symlinkSync(official, linked);
    runRegistration(harness, {
      appImage: "/opt/preview.AppImage",
      desktopFileName: "zcode-ce-preview.desktop",
      iconSourcePath: source,
    });
    assert.equal(readFileSync(official, "utf8"), "official");
  },
);

test("Preview 与正式版并存时只更新自身的旧 AppImage 条目，使用同一个 zcode 协议", (t) => {
  const harness = createHarness("ce-deeplink-preview-");
  t.after(harness.dispose);
  const stablePath = join(harness.systemDir, "zcode-ce.desktop");
  const stableEntry = "[Desktop Entry]\nName=ZCode-CE\nExec=zcode-ce %U\n";
  writeFileSync(stablePath, stableEntry);
  const previewPath = userDesktopPath(harness, "zcode-ce-preview.desktop");
  mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
  writeFileSync(
    previewPath,
    "[Desktop Entry]\r\nComment=ZCode-CE Preview Desktop App\r\nExec=old %U\r\n",
  );

  runRegistration(harness, {
    desktopFileName: "zcode-ce-preview.desktop",
    productName: "ZCode-CE Preview",
    appImage: "/opt/ZCode-CE Preview.AppImage",
  });

  assert.equal(readFileSync(stablePath, "utf8"), stableEntry);
  const entry = readFileSync(previewPath, "utf8");
  assert.match(entry, /^Exec="\/opt\/ZCode-CE Preview\.AppImage" %U$/m);
  assert.match(entry, /^Comment=ZCode-CE Preview Desktop App$/m);
  assert.deepEqual(harness.commands, [
    ["electron"],
    ["update-desktop-database", join(harness.dataHome, "applications")],
    ["xdg-mime", "default", "zcode-ce-preview.desktop", "x-scheme-handler/zcode"],
  ]);
});

test(
  "Linux 打包入口遇到同名用户项时，不能在归属检查前让 Electron 更改关联",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    // 静态导入主进程入口会先加载真实 Electron；必须在注册测试解析器后再加载。
    register(new URL("./support/stubResolver.mjs", import.meta.url));
    const { registerDeepLinkProtocol } = await import("../src/main/desktopOAuthDeepLink.js");
    const harness = createHarness("ce-deeplink-packaged-");
    t.after(harness.dispose);
    const desktopFileName = resolveLinuxDesktopFileNameForFlavor(ZCODE_PRODUCT_FLAVOR);
    const customPath = userDesktopPath(harness, desktopFileName);
    const customEntry = "[Desktop Entry]\nName=Custom\nExec=custom %U\n";
    mkdirSync(join(harness.dataHome, "applications"), { recursive: true });
    writeFileSync(customPath, customEntry);

    const previousEnv = process.env;
    const previousPackaged = stubApp.isPackaged;
    t.after(() => {
      process.env = previousEnv;
      stubApp.isPackaged = previousPackaged;
      Reflect.deleteProperty(stubApp, "name");
      stubApp.resetProtocolClientCalls();
    });
    // 即使归属检查回归，测试进程也找不到系统的 xdg 命令，更不会写入真实用户目录。
    process.env = {
      PATH: harness.root,
      XDG_DATA_HOME: harness.dataHome,
      XDG_DATA_DIRS: harness.systemDir,
    };
    Object.assign(stubApp, {
      isPackaged: true,
      name: ZCODE_PRODUCT_FLAVOR === "preview" ? "ZCode-CE Preview" : "ZCode-CE",
    });
    registerDeepLinkProtocol({
      info: (message) => harness.logs.push(String(message)),
      warn: (message) => harness.logs.push(String(message)),
    });

    assert.deepEqual(stubApp.protocolClientCalls, []);
    assert.equal(readFileSync(customPath, "utf8"), customEntry);
    assert.ok(harness.logs.some((line) => line.includes("跳过协议注册")));
  },
);

test("日志如实说明 handler 由谁提供，不把没写文件说成注册成功", () => {
  const harness = createHarness("ce-deeplink-log-");
  try {
    writeFileSync(join(harness.systemDir, "zcode-ce.desktop"), OFFICIAL_DESKTOP_ENTRY);
    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    const successLog = harness.logs.find((line) => line.includes("注册成功"));
    assert.equal(successLog, undefined, "没写用户级文件时不得报用户级注册成功");
    assert.ok(
      harness.logs.some((line) => line.includes("系统级 desktop entry")),
      "应说明 handler 由系统级条目提供",
    );
  } finally {
    harness.dispose();
  }
});

test("桌面条目内容：scheme 保持 zcode，归属标记跟随产品名", () => {
  const harness = createHarness("ce-deeplink-content-");
  try {
    runRegistration(harness, { desktopFileName: "zcode-ce.desktop" });

    const content = readFileSync(userDesktopPath(harness, "zcode-ce.desktop"), "utf8");
    // 官网中转页回传的就是 zcode://，协议名绝不能跟着改名。
    assert.match(content, /MimeType=x-scheme-handler\/zcode;/);
    assert.match(content, /^Name=ZCode-CE$/m);
    assert.match(content, /^Comment=ZCode-CE Desktop App$/m);
    assert.match(content, /^StartupWMClass=ZCode-CE$/m);
  } finally {
    harness.dispose();
  }
});
