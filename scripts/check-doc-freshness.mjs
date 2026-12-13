#!/usr/bin/env node
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "..");
const MARKER = /订正|原表述|此前这里|此前写|原本以为|旧表述|已回退但|历史口径/g;
// 规则正文需要列举禁用措辞。--update 只收紧每个文件的上限，不抵销其他文件的新增。
const BASELINE = {
  "AGENTS.md": 4,
};

async function* documents(dir) {
  for (const entry of await readdir(resolve(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== ".local" && entry.name !== "node_modules") yield* documents(path);
    } else if (entry.name.endsWith(".md") && entry.name !== "release-notes.md") {
      yield path;
    }
  }
}

async function lowerBaseline(counts) {
  const self = fileURLToPath(import.meta.url);
  const source = await readFile(self, "utf8");
  const declaration = /^const BASELINE = \{[^;]*\};$/m;
  if (!declaration.test(source)) throw new Error("找不到文档基线声明");
  const entries = Object.entries(counts).map(([file, n]) => `  ${JSON.stringify(file)}: ${n},`);
  const value = entries.length ? `{\n${entries.join("\n")}\n}` : "{}";
  await writeFile(
    self,
    source.replace(declaration, () => `const BASELINE = ${value};`),
  );
}

async function main(args) {
  const unknown = args.filter((arg) => arg !== "--update" && arg !== "--quiet");
  if (unknown.length) throw new Error(`未知参数：${unknown.join(", ")}；仅支持 --update / --quiet`);
  const quiet = args.includes("--quiet");
  const counts = {};
  let total = 0;
  let regressions = 0;
  const targets = ["README.md", "README.en.md", "AGENTS.md"];
  for await (const file of documents("docs")) targets.push(file);
  for (const file of targets) {
    const text = await readFile(resolve(root, file), "utf8");
    const matches = text.match(MARKER);
    if (!matches) continue;
    total += matches.length;
    counts[file] = matches.length;
    const limit = BASELINE[file] ?? 0;
    if (matches.length <= limit) continue;
    regressions += 1;
    if (quiet) continue;
    console.error(`${file}：${limit} → ${matches.length}`);
    text.split("\n").forEach((line, index) => {
      if (line.search(MARKER) !== -1) console.error(`  L${index + 1} ${line.trim().slice(0, 180)}`);
    });
  }
  if (regressions) {
    console.error(`✗ ${regressions} 个文件新增历史修订标记，请原地改写为当前结论。`);
    process.exitCode = 1;
    return;
  }
  const previous = Object.values(BASELINE).reduce((sum, n) => sum + n, 0);
  if (total === previous) {
    console.log(`✓ 文档叠层标记：${total} 处命中，与基线一致`);
  } else if (args.includes("--update")) {
    await lowerBaseline(counts);
    console.log(`✓ 文档叠层基线：${previous} → ${total}`);
  } else {
    console.log(`✓ 文档叠层标记：${total} 处，低于基线 ${previous}，可用 --update 收紧`);
  }
}

await main(process.argv.slice(2));
