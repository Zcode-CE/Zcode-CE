import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "node:util";
import config from "../electron-builder.config.js";

// 只认硬依赖。Recommends 在最小系统上可被跳过，不能保证动态加载器找到库。
const { values } = parseArgs({
  args: config.deb.fpm ?? [],
  options: { depends: { type: "string", short: "d", multiple: true } },
  strict: false,
});
const required = [...(config.deb.depends ?? []), ...(values.depends ?? [])];

test("deb 在不装推荐包时也提供 libgbm.so.1", () => {
  assert.ok(required.includes("libgbm1"));
});

test("deb 在 t64 切换前后都能为 libasound.so.2 选中具体包", () => {
  // 两个独立 Depends 会要求同时安装；只写虚包名又可能有多个提供者。
  const alsa = required.filter((dependency) => dependency.includes("libasound2"));
  assert.equal(alsa.length, 1);
  assert.deepEqual(alsa[0].split(/\s*\|\s*/), ["libasound2t64", "libasound2"]);
});
