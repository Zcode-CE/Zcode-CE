// --- 来源与归属 ---
// 归属: ZCode-CE 自研（self）。无上游来源。
// 目的: check_pdf.mjs 的结构夹具用程序化拼装的最小 PDF，逐字节控制错误；
//       大字符集的复制回归另用真实 PDFKit 产物，防止生成器和校验器同时漏掉错误。
// 变异验证: 每个负例都对应一条真实失效形态，去掉对应检查项后该用例必须变红（否则断言没有牙齿）。
// ---------------------------------------------------------------------------
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import PDFDocument from "pdfkit";
import { openSync } from "fontkit";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { decodeStream, parsePdf } from "../scripts/lib/pdf-structure.mjs";
import { collectDocumentText, normalizeModel, renderPdf } from "../scripts/lib/pdf-render.mjs";
import { checkPdf } from "../scripts/lib/pdf-checks.mjs";

// 使用仓库已有的 PDF.js 字体，不依赖系统字体，也不随插件分发。
const font = fileURLToPath(
  import.meta.resolve("pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"),
);
const CHECKER = fileURLToPath(new URL("../scripts/check_pdf.mjs", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "check-pdf-"));
test.after(() => rmSync(workDir, { recursive: true, force: true }));

/** 程序化拼装最小 PDF：经典 xref 表 + Type0/Identity-H 字体 + 可选 FontFile3 / ToUnicode。 */
function buildPdf(options = {}) {
  const {
    pageCount = 1,
    embedFontFile = true,
    withToUnicode = true,
    subsetTag = "ABCDEF+",
    text = "中文测试",
    // 覆盖 ToUnicode 生成形状：默认逐码位 bfchar；"bfrangeArray" 复刻 PDFKit 的真实输出形状
    // （目标是**数组**，且其中一项含多个 UTF-16 码元，见回归用例）。
    cmapStyle = "bfchar",
    // 显式码位映射（一个码位可以对应**多个** UTF-16 码元，例如 U+2014 U+2014）。
    codeMap = undefined,
  } = options;
  const baseFont = `${subsetTag}TestCJK`;
  const codes = (codeMap ?? [...text].map((char, index) => [index + 1, char])).map(
    ([code, char]) => ({ char, code }),
  );
  const objects = [];
  const define = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalog = define("");
  const pages = define("");
  const font = define("");
  const cidFont = define("");
  const descriptor = define("");
  const fontFile = embedFontFile ? define("") : null;
  const toUnicode = withToUnicode ? define("") : null;
  const pageIds = [];
  const resourceIds = [];
  const contentIds = [];
  for (let i = 0; i < pageCount; i += 1) {
    const pageId = define("");
    const resourceId = define("");
    const contentId = define("");
    pageIds.push(pageId);
    resourceIds.push(resourceId);
    contentIds.push(contentId);
    objects[pageId - 1] =
      `<</Type/Page/Parent ${pages} 0 R/MediaBox[0 0 595.28 841.89]/Contents ${contentId} 0 R/Resources ${resourceId} 0 R>>`;
    objects[resourceId - 1] = `<</ProcSet[/PDF/Text]/Font<</F1 ${font} 0 R>>>>`;
    const shown = codes.map(({ code }) => code.toString(16).padStart(4, "0")).join("");
    objects[contentId - 1] = `<</Length 0>>\nstream\nBT /F1 12 Tf <${shown}> Tj ET\nendstream`;
    objects[contentId - 1] = objects[contentId - 1].replace(
      "/Length 0",
      "/Length " + (objects[contentId - 1].length - objects[contentId - 1].indexOf("stream\n") - 7),
    );
  }
  objects[catalog - 1] = `<</Type/Catalog/Pages ${pages} 0 R>>`;
  objects[pages - 1] =
    `<</Type/Pages/Kids[${pageIds.map((id) => id + " 0 R").join(" ")}]/Count ${pageCount}>>`;
  objects[font - 1] =
    `<</Type/Font/Subtype/Type0/BaseFont/${baseFont}/Encoding/Identity-H/DescendantFonts[${cidFont} 0 R]${toUnicode ? "/ToUnicode " + toUnicode + " 0 R" : ""}>>`;
  objects[cidFont - 1] =
    `<</Type/Font/Subtype/CIDFontType0/BaseFont/${baseFont}/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor ${descriptor} 0 R/W[0[${codes.map(() => 1000).join(" ")}]]>>`;
  objects[descriptor - 1] =
    `<</Type/FontDescriptor/FontName/${baseFont}/Flags 4${fontFile ? "/FontFile3 " + fontFile + " 0 R" : ""}>>`;
  if (embedFontFile)
    objects[fontFile - 1] = "<</Subtype/CIDFontType0C/Length 4>>\nstream\nDUMM\nendstream";
  if (withToUnicode) {
    const preamble =
      "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
      "1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n";
    let body;
    if (cmapStyle === "bfrangeArray") {
      // 复刻 PDFKit 的真实形状：一个 bfrange + 目标数组，其中 `<${text}>` 这一项可能是
      // 多个 UTF-16 码元（例如 U+2014 U+2014 表示两个连续的全角破折号）。
      const destinations = codes
        .map(({ char }) => {
          const units = [...char].map((item) => item.codePointAt(0).toString(16).padStart(4, "0"));
          return `<${units.join(" ")}>`;
        })
        .join(" ");
      body =
        preamble +
        `1 beginbfrange\n<0001> <${codes.length.toString(16).padStart(4, "0")}> [${destinations}]\nendbfrange\nendcmap\nend\nend\n`;
    } else {
      const entries = codes
        .map(
          ({ char, code }) =>
            `<${code.toString(16).padStart(4, "0")}> <${char.codePointAt(0).toString(16).padStart(4, "0")}>`,
        )
        .join("\n");
      body = preamble + `${codes.length} beginbfchar\n${entries}\nendbfchar\nendcmap\nend\nend\n`;
    }
    objects[toUnicode - 1] = `<</Length ${body.length}>>\nstream\n${body}endstream`;
  }
  let out = "%PDF-1.3\n";
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += String(offset).padStart(10, "0") + " 00000 n \n";
  out += `trailer\n<</Size ${objects.length + 1}/Root ${catalog} 0 R>>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return { bytes: Buffer.from(out, "latin1"), text: codes.map(({ char }) => char).join("") };
}

function write(name, contents) {
  const path = join(workDir, name);
  writeFileSync(path, contents);
  return path;
}

/** 跑校验器，返回 { code, report, stdout, stderr }；不抛错，因为负例本来就该非零退出。 */
function runChecker(args) {
  try {
    const stdout = execFileSync("node", [CHECKER, ...args], { encoding: "utf8" });
    return { code: 0, stdout, stderr: "", report: JSON.parse(stdout) };
  } catch (error) {
    const stdout = error.stdout ?? "";
    return {
      code: error.status,
      stdout,
      stderr: error.stderr ?? "",
      report: stdout.trim() === "" ? null : JSON.parse(stdout),
    };
  }
}

const failedIds = (report) =>
  report.checks.filter((check) => check.status === "fail").map((check) => check.id);

test("正例：结构完整、页数一致、文本层可断言", () => {
  const { bytes, text } = buildPdf({ pageCount: 2, text: "中文测试" });
  const pdf = write("ok.pdf", bytes);
  const textFile = write("ok.txt", text + "\n");
  const result = runChecker([
    pdf,
    "--count",
    "2",
    "--contains",
    "中文",
    "--size",
    "A4",
    "--text",
    textFile,
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.report.verdict, "pass");
  assert.deepEqual(failedIds(result.report), []);
  assert.equal(result.report.summary.pages, 2);
});

test("报告不得覆盖 PDF 或源文本，同一文件的链接别名也不例外", () => {
  const { bytes, text } = buildPdf({ text: "输入保护" });
  const pdf = write("protected.pdf", bytes);
  const source = write("protected.txt", text);
  const hard = join(workDir, "source-alias");
  linkSync(source, hard);
  const outputs = [pdf, source, hard];
  if (process.platform !== "win32") {
    const soft = join(workDir, "input-link");
    symlinkSync(pdf, soft);
    outputs.push(soft);
  }
  for (const out of outputs) {
    const result = runChecker([pdf, "--text", source, "--out", out]);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(readFileSync(pdf), bytes);
    assert.equal(readFileSync(source, "utf8"), text);
  }
});

test("报告写入失败只输出一份 JSON，保留页面和失败项；独立报告可覆盖", () => {
  const pdf = write("report.pdf", buildPdf({ pageCount: 2 }).bytes);
  const failed = runChecker([pdf, "--out", workDir]);
  assert.equal(failed.code, 1);
  assert.equal(failed.report.summary.pages, 2);
  assert.equal(failed.report.verdict, "fail");
  assert.deepEqual(failedIds(failed.report), ["output"]);
  const out = write("report.json", "old".repeat(4096));
  const ok = runChecker([pdf, "--out", out]);
  assert.equal(ok.code, 0);
  assert.equal(readFileSync(out, "utf8"), ok.stdout);
});

test("生成器拒绝将交付物写回模型或指定字体，不能先清理用户文件", () => {
  const builder = fileURLToPath(new URL("../scripts/pdf-build.mjs", import.meta.url));
  const model = write("input.json", "{}");
  const font = write("user-font.ttf", "font");
  const linked = join(workDir, "alias.pdf");
  linkSync(model, linked);
  for (const out of [model, linked, font]) {
    const result = spawnSync(
      process.execPath,
      [builder, "--in", model, "--font-file", font, "--out", out],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--out must differ/);
    assert.equal(readFileSync(model, "utf8"), "{}");
    assert.equal(readFileSync(font, "utf8"), "font");
  }
});

test("页数不符必须失败（页脚越界被库静默加页的失效形态）", () => {
  const { bytes } = buildPdf({ pageCount: 4 });
  const result = runChecker([write("pages.pdf", bytes), "--count", "2"]);
  assert.equal(result.code, 1);
  assert.deepEqual(failedIds(result.report), ["pages"]);
});

test("字体未嵌入必须失败", () => {
  const { bytes } = buildPdf({ pageCount: 1, embedFontFile: false });
  const result = runChecker([write("no-fontfile.pdf", bytes)]);
  assert.equal(result.code, 1);
  assert.deepEqual(failedIds(result.report), ["fonts"]);
});

test("CID 字体缺 /ToUnicode 必须失败（文本不可提取 = 检索/复制全废）", () => {
  const { bytes } = buildPdf({ withToUnicode: false });
  const result = runChecker([write("no-tounicode.pdf", bytes)]);
  assert.equal(result.code, 1);
  assert.deepEqual(failedIds(result.report), ["fonts"]);
});

test("整字体嵌入（无子集前缀）必须失败", () => {
  const { bytes } = buildPdf({ subsetTag: "" });
  const result = runChecker([write("no-subset.pdf", bytes)]);
  assert.equal(result.code, 1);
  assert.deepEqual(failedIds(result.report), ["fonts"]);
});

test("文本层缺字必须失败（无中文字体时的静默豆腐产物就是这种形态）", () => {
  const { bytes } = buildPdf({ text: "中文" });
  const pdf = write("partial.pdf", bytes);
  const result = runChecker([pdf, "--text", write("more.txt", "中文字体\n"), "--contains", "字体"]);
  assert.equal(result.code, 1);
  assert.deepEqual(failedIds(result.report).sort(), ["contains", "glyphs"]);
});

test("bfrange 目标数组含多码元项时不得错位（PDFKit 写连续全角破折号的真实形状）", () => {
  // 回归用例（task-9 实跑抓到）：PDFKit 的 ToUnicode 是
  //   beginbfrange <0001> <0003> [<4e2d> <2014 2014> <6587>]  ← 中间那项是两个 UTF-16 码元
  // 早期解析用 /<([0-9A-Fa-f]+)>/ 取值，含空格的 <2014 2014> 匹配不上而被静默丢掉，
  // 于是数组下标整体前移：码位 2 被映成「文」、码位 3 失配 —— 一个**文本层完全正确**的产物
  // 被误报成"缺字"。断言必须证明"没有错位"，而不只是"整体能过"。
  const { bytes } = buildPdf({
    cmapStyle: "bfrangeArray",
    codeMap: [
      [1, "中"],
      [2, "——"],
      [3, "文"],
    ],
  });
  const pdf = write("bfrange-array.pdf", bytes);
  const ok = runChecker([pdf, "--contains", "中——文"]);
  assert.equal(ok.code, 0);
  assert.deepEqual(failedIds(ok.report), []);
  // 反向断言：错位实现会把「中——文」读成「中文」（或丢字），因此这条必须失败。
  const shifted = runChecker([pdf, "--contains", "中文"]);
  assert.equal(shifted.code, 1);
  const textOk = runChecker([pdf, "--text", write("bfrange-array.txt", "中——文\n")]);
  assert.equal(textOk.code, 0);
});

test("文件属性不要求出现在页面上；正文、项目符号和页脚仍校验字形", async () => {
  const model = normalizeModel({
    info: { title: "文件标题", author: "作者" },
    footer: { text: "© {page}" },
    blocks: [{ type: "list", items: ["Résumé"] }],
  });
  const path = join(workDir, "metadata.pdf");
  const face = { file: font, postscriptName: openSync(font).postscriptName };
  await renderPdf({
    PDFDocument,
    model,
    fonts: { body: face, bold: face },
    outPath: path,
  });
  const sourceText = collectDocumentText(model);
  const { report } = checkPdf(path, { contains: ["Résumé", "•", "©"], sourceText });
  assert.equal(report.verdict, "pass", JSON.stringify(report.checks));
  model.blocks.push({ type: "heading", text: model.info.title });
  const mismatch = checkPdf(path, { contains: [], sourceText: collectDocumentText(model) });
  assert.deepEqual(failedIds(mismatch.report), ["glyphs"]);
});

test("同一字体超过 256 个字形时，ToUnicode 的范围声明与实际条数一致且可完整取字", async () => {
  const letters = openSync(font).characterSet.filter((cp) =>
    /\p{L}/u.test(String.fromCodePoint(cp)),
  );
  const text = String.fromCodePoint(...letters.slice(0, 320));
  const doc = new PDFDocument({ font: null });
  doc.font(font).text(text);
  doc.end();
  const bytes = await buffer(doc);

  // PDFKit #1659：按 256 个映射拆组却只声明 1 条，宽松的取字器能读，PDFium 会拒绝整张表。
  const { objects } = parsePdf(bytes);
  const ref = objects
    .values()
    .map(({ dict }) => /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(dict))
    .find(Boolean);
  assert.ok(ref, "嵌入面必须提供 ToUnicode");
  const cmap = decodeStream(objects.get(Number(ref[1]))).toString("latin1");
  let ranges = 0;
  for (const [, declared, body] of cmap.matchAll(/(\d+)\s+beginbfrange([\s\S]*?)endbfrange/g)) {
    const actual = body.match(/<[\da-f]+>\s*<[\da-f]+>\s*\[/gi)?.length ?? 0;
    assert.equal(Number(declared), actual);
    ranges += actual;
  }
  assert.ok(ranges > 1, "夹具必须跨越单组映射的边界");
  const result = runChecker([write("large-subset.pdf", bytes), "--contains", text]);
  assert.equal(result.code, 0);
});

test("视觉检查默认声明为未执行；--require-visual 时必须失败", () => {
  const { bytes } = buildPdf({});
  const pdf = write("visual.pdf", bytes);
  const relaxed = runChecker([pdf]);
  assert.equal(relaxed.report.summary.visualCheck, "not_performed");
  assert.equal(relaxed.report.verdict, "pass");
  const strict = runChecker([pdf, "--require-visual"]);
  assert.equal(strict.code, 1);
  assert.deepEqual(failedIds(strict.report), ["visual"]);
});

test("截断与非法输入必须结构化失败（不允许「退出码 1 + 空 stdout」）", () => {
  const { bytes } = buildPdf({});
  const truncated = runChecker([write("truncated.pdf", bytes.subarray(0, 120))]);
  assert.equal(truncated.code, 1);
  assert.equal(truncated.report.verdict, "fail");
  assert.ok(truncated.report.checks[0].detail.length > 0);
  const notPdf = runChecker([write("not-a.pdf", "hello")]);
  assert.equal(notPdf.code, 1);
  assert.match(notPdf.report.checks[0].detail, /%PDF-/);
});

test("报告 JSON 转义非 ASCII（与 check_office 的 ensure_ascii 口径一致）", () => {
  const { bytes } = buildPdf({ text: "中文" });
  const result = runChecker([write("ascii.pdf", bytes), "--contains", "中文"]);
  assert.equal(result.code, 0);
  // eslint-disable-next-line no-control-regex -- 断言 stdout 里没有原始非 ASCII 字节
  assert.equal(/[^\u0000-\u007f]/.test(result.stdout), false);
});

test("参数错误退出码 2 且不产出报告", () => {
  const { bytes } = buildPdf({});
  const pdf = write("args.pdf", bytes);
  const badCount = runChecker([pdf, "--count", "abc"]);
  assert.equal(badCount.code, 2);
  assert.equal(badCount.report, null);
  assert.match(badCount.stderr, /usage:/);
  assert.equal(runChecker([pdf, "--size", "A5"]).code, 2);
  assert.equal(runChecker([pdf, "--nope"]).code, 2);
  assert.equal(runChecker([write("wrong.txt", "x")]).code, 2);
});
