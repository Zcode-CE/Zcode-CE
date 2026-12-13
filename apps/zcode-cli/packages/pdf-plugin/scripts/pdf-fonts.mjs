// CE 自研：按文件名和角色缩小系统字体候选集，再用随包 fontkit 检查字形和面名。
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);

/** 载荷路径：与本模块同级的 scripts/pdf-node/（打包链 stage，不入库）。 */
// URL.pathname 保留转义字符，含空格的安装目录和 Windows 盘符必须转回本机路径。
const FONTKIT_PAYLOAD = fileURLToPath(new URL("./pdf-node/fontkit.cjs", import.meta.url));

/** 系统字体目录（跨平台；只列常规位置，不做全盘扫描）。 */
export function fontDirectories() {
  if (platform() === "win32") {
    return [
      join(process.env.WINDIR ?? "C:\\Windows", "Fonts"),
      join(process.env.LOCALAPPDATA ?? homedir(), "Microsoft", "Windows", "Fonts"),
    ];
  }
  if (platform() === "darwin") {
    return ["/System/Library/Fonts", "/Library/Fonts", join(homedir(), "Library", "Fonts")];
  }
  return [
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    join(homedir(), ".local", "share", "fonts"),
    join(homedir(), ".fonts"),
  ];
}

/** 偏好表：越靠前越优先。**简体优先于繁体/日文/韩文**（同源泛 CJK 字体里 JP 面会把汉字写成日文字形）。 */
const FAMILY_PREFERENCES = [
  {
    role: "sans",
    patterns: [
      /NotoSansCJK|NotoSansSC|NotoSansHans|SourceHanSans|SarasaGothic|Sarasa-SC|WenQuanYi|MicrosoftYaHei|msyh|PingFang|HiraginoSans|SimHei|DroidSansFallback/i,
    ],
  },
  { role: "serif", patterns: [/NotoSerifCJK|NotoSerifSC|SourceHanSerif|Songti|SimSun|STSong/i] },
];
const SCRIPT_PREFERENCES = [
  /sc\.|-SC-|SC-|Hans/i,
  /tc\.|-TC-|TC-|Hant/i,
  /kr\.|-KR-/i,
  /jp\.|-JP-/i,
];
const WEIGHT_PREFERENCES = [
  /Regular/i,
  /Book|Normal/i,
  /Medium|DemiLight/i,
  /SemiBold|Bold/i,
  /Light|Thin|Black/i,
];
const BOLD_FACE_PATTERN = /Bold|SemiBold|Heavy|Black/i;
const FONT_FILE_PATTERN = /\.(ttf|ttc|otf|otc)$/i;
const MAX_DEPTH = 3;
const MONO_PENALTY = /Mono/i;

function listFontFiles() {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (FONT_FILE_PATTERN.test(entry.name)) found.push(full);
    }
  };
  for (const dir of fontDirectories()) walk(dir, 0);
  return found;
}

function loadFontkit() {
  if (!existsSync(FONTKIT_PAYLOAD)) throw new Error("Missing bundled fontkit: " + FONTKIT_PAYLOAD);
  const loaded = require(FONTKIT_PAYLOAD);
  const api = typeof loaded?.openSync === "function" ? loaded : loaded?.default;
  if (typeof api?.openSync !== "function") {
    throw new Error("Bundled fontkit does not expose openSync(): " + FONTKIT_PAYLOAD);
  }
  return api;
}

/** 面名打分：语言优先级 ×10，字重优先级 ×1，等宽 −20（等宽覆盖汉字但不适合正文）。 */
function scoreFace(postscriptName) {
  let score = 0;
  SCRIPT_PREFERENCES.forEach((pattern, index) => {
    if (pattern.test(postscriptName)) score += (SCRIPT_PREFERENCES.length - index) * 10;
  });
  WEIGHT_PREFERENCES.forEach((pattern, index) => {
    if (pattern.test(postscriptName)) score += WEIGHT_PREFERENCES.length - index;
  });
  if (MONO_PENALTY.test(postscriptName)) score -= 20;
  return score;
}

function neededCodePoints(text) {
  const codes = new Set();
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code > 0x7f) codes.add(code);
  }
  return [...codes];
}

function openFaces(fontkit, file) {
  const opened = fontkit.openSync(file);
  const collection = opened.fonts;
  const faces = (collection ?? [opened]).filter(
    (face) => face.postscriptName && Object.keys(face.variationAxes ?? {}).length === 0,
  );
  return { faces, collection: collection !== undefined };
}

// fontkit 对单字体把第二参数解释为可变字体实例名，静态 TTF 传面名会抛错。
// 只有集合需要按面名选取；postscriptName 始终用于结果展示和显式选面校验。
function candidate(file, face, collection) {
  return {
    familyName: face.familyName,
    face: face.postscriptName,
    collectionFace: collection ? face.postscriptName : undefined,
    file,
    score: scoreFace(face.postscriptName),
  };
}

function selectFace(candidates, needed) {
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return {
    boldFallback: false,
    candidates: candidates.slice(0, 5),
    file: best?.file ?? null,
    familyName: best?.familyName ?? null,
    postscriptName: best?.face ?? null,
    collectionFace: best?.collectionFace,
    missing: best ? [] : needed.map((code) => String.fromCodePoint(code)),
  };
}

export function resolveFaceFromFile(file, text, options = {}) {
  const needed = neededCodePoints(text);
  const { faces, collection } = openFaces(loadFontkit(), file);
  if (!faces.length) throw new Error("no usable face in font file: " + file);
  if (options.preferName) {
    const match = faces.find((face) => face.postscriptName === options.preferName);
    if (!match) {
      throw new Error(
        `font face not found in ${file}: ${options.preferName} (available: ${faces.map((face) => face.postscriptName).join(", ")})`,
      );
    }
    const result = selectFace([candidate(file, match, collection)], needed);
    result.missing = needed
      .filter((code) => !match.hasGlyphForCodePoint(code))
      .map((code) => String.fromCodePoint(code));
    return result;
  }
  const candidates = faces
    .filter((face) => needed.every((code) => face.hasGlyphForCodePoint(code)))
    .map((face) => candidate(file, face, collection));
  return selectFace(candidates, needed);
}

export function resolveFontFace(text, options = {}) {
  const role = options.role ?? "sans";
  const bold = role === "bold";
  const wanted =
    FAMILY_PREFERENCES.find((entry) => entry.role === (bold ? "sans" : role)) ??
    FAMILY_PREFERENCES[0];
  const fontkit = loadFontkit();
  const needed = neededCodePoints(text);
  const candidates = [];
  for (const file of listFontFiles()) {
    if (!wanted.patterns.some((pattern) => pattern.test(file))) continue;
    let opened;
    try {
      opened = openFaces(fontkit, file);
    } catch {
      // 自动发现允许略过不可读的系统字体；显式指定的文件必须将错误交给调用方。
      continue;
    }
    for (const face of opened.faces) {
      if (bold && !BOLD_FACE_PATTERN.test(face.postscriptName)) continue;
      if (needed.every((code) => face.hasGlyphForCodePoint(code))) {
        candidates.push(candidate(file, face, opened.collection));
      }
    }
  }
  if (bold && !candidates.length) {
    return { ...(options.fallback ?? resolveFontFace(text)), boldFallback: true };
  }
  return selectFace(candidates, needed);
}

/** 各平台安装 CJK 字体的建议命令（只给命令，不代跑：见 docs/development/pdf-plugins.md）。 */
export function fontInstallHints() {
  if (platform() === "win32") {
    return ["Windows：从字体上游安装（例如 Noto Sans CJK SC），安装后重新运行本命令"];
  }
  if (platform() === "darwin") {
    return ["macOS：brew install --cask font-noto-sans-cjk-sc（或从上游安装后重新运行本命令）"];
  }
  return [
    "Debian/Ubuntu：sudo apt install fonts-noto-cjk",
    "Fedora：sudo dnf install google-noto-sans-cjk-fonts",
    "Arch：sudo pacman -S noto-fonts-cjk",
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = process.argv.slice(2).join(" ") || "中文测试";
  console.log(JSON.stringify(resolveFontFace(text), null, 2));
}
