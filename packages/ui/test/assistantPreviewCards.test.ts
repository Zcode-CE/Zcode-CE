import assert from "node:assert/strict";
import test from "node:test";
import { resolveMessageLinkOpenTarget } from "../src/embeddedBrowserHelpers.js";
import { resolveAssistantPreviewCardsWithoutFileStat } from "../src/lib/assistantPreviewCardValidation.js";
import {
  buildAssistantPreviewCardsFromReferences,
  extractAssistantFileReferences,
  isValidAssistantPreviewWebsiteUrl,
} from "../src/lib/assistantPreviewCards.js";

function cardsFor(
  text: string,
  options: { changedFilePaths?: string[]; suppressWebRemoteCards?: boolean } = {},
) {
  const workspace = "/project";
  const references = extractAssistantFileReferences(text, workspace);
  return buildAssistantPreviewCardsFromReferences(text, workspace, references, options);
}

test("不能从外部主机、用户信息或畸形端口中截取本机前缀", () => {
  for (const url of [
    "http://localhost.example.com/x",
    "https://localhost。example.com/",
    "https://localhost%2Eexample.com/",
    "http://localhost-dev:3000/",
    "http://localhost_",
    "http://localhost站点.cn/",
    "http://127.0.0.12/x",
    "http://127.0.0.1.example.org/",
    "http://localhost@other.example/",
    "http://localhost:3000@other.example/",
    "http://localhost:abc/",
    "http://localhost:80x/",
    "http://localhost:80:90/",
    "http://localhost:0/",
    "http://localhost:65536/",
    "http://localhost:000080/",
  ]) {
    assert.deepEqual(cardsFor(`[链接](${url})`), [], url);
    assert.equal(isValidAssistantPreviewWebsiteUrl(url), false, url);
  }
});

test("外部链接不挤掉本轮生成的 HTML 文件卡", () => {
  const cards = cardsFor("[报告](./report.html) 参考 http://localhost.example.com/x", {
    changedFilePaths: ["report.html"],
  });
  assert.deepEqual(
    cards.map((card) => card.type === "website" && card.url),
    ["file:///project/report.html"],
  );
});

test("中文标点在路径、查询和片段后结束网址，卡片标题不含后文", () => {
  const url = "http://127.0.0.1:8000/面板/报告２.html?item=中文&n=2#正文";
  for (const end of ["）", "】", "」", "》", "”", "…", "—", "。", "　"]) {
    const cards = resolveAssistantPreviewCardsWithoutFileStat(cardsFor(`查看${url}${end}继续阅读`));
    assert.deepEqual(
      cards?.map((card) => card.type === "website" && [card.title, card.url]),
      [["报告２.html", url]],
      end,
    );
  }
  assert.equal(isValidAssistantPreviewWebsiteUrl(`${url}）继续阅读`), false);
});

test("常规 URL 保留原端口、路径、查询和片段，Markdown 标题与裸链接均可预览", () => {
  const url = "HTTPS://LOCALHOST:65535/a-b/v1.2/a_b%20c?key=a+b&tab=x#details";
  const cards = cardsFor(
    `http://localhost. [详情](${url})，另见（http://127.0.0.1:1/admin）里 http://localhost:3000。继续`,
  );
  assert.deepEqual(
    cards.map((card) => card.type === "website" && [card.title, card.url]),
    [
      ["localhost:3000", "http://localhost:3000"],
      ["admin", "http://127.0.0.1:1/admin"],
      ["详情", url],
      ["localhost", "http://localhost"],
    ],
  );
});

test("本地网站卡不扩展正文的打开策略，也不进入紧凑远控", () => {
  const ipv6 = "http://[::1]:5173/dev";
  const external = "https://localhost.example.com/dev";
  assert.deepEqual(cardsFor(`${ipv6} ${external} http://192.168.0.1/`), []);
  assert.equal(resolveMessageLinkOpenTarget({ href: ipv6 }), "app-browser");
  assert.equal(resolveMessageLinkOpenTarget({ href: external }), "external-browser");
  assert.equal(
    resolveMessageLinkOpenTarget({ href: ipv6, forceExternal: true }),
    "external-browser",
  );
  assert.deepEqual(cardsFor("http://localhost:8080/预览", { suppressWebRemoteCards: true }), []);
});
