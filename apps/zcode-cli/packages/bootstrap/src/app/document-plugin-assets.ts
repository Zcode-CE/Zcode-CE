// 构建脚本直接读取这份无依赖清单。先复制源文件，再生成库；SEA、缓存复用与运行时都要求两者齐全。
const officeScripts = [
  "scripts/check_office.mjs",
  "scripts/lib/office-spec.mjs",
  "scripts/lib/office-zip.mjs",
  "scripts/lib/office-xml-lex.mjs",
  "scripts/lib/office-xml-decl.mjs",
  "scripts/lib/office-xml-tree.mjs",
  "scripts/lib/office-xml-scan.mjs",
  "scripts/lib/office-parts.mjs",
  "scripts/lib/office-cli.mjs",
  "scripts/lib/office-main.mjs",
];

export const documentPluginAssets = [
  {
    name: "documents",
    skill: "docx",
    displayName: "Documents",
    chineseName: "Word文档",
    scripts: officeScripts,
    bundles: ["office-node/docx.cjs"],
  },
  {
    name: "pdf",
    skill: "pdf",
    displayName: "PDF",
    chineseName: "PDF",
    scripts: [
      "scripts/pdf-build.mjs",
      "scripts/check_pdf.mjs",
      "scripts/pdf-fonts.mjs",
      "scripts/lib/pdf-checks.mjs",
      "scripts/lib/pdf-structure.mjs",
      "scripts/lib/pdf-render.mjs",
      "scripts/lib/pdf-text.mjs",
    ],
    bundles: ["pdf-node/fontkit.cjs", "pdf-node/pdfkit.cjs"],
  },
  {
    name: "presentations",
    skill: "pptx",
    displayName: "Presentations",
    chineseName: "演示文档",
    scripts: officeScripts,
    bundles: ["office-node/pptxgenjs.cjs"],
  },
  {
    name: "spreadsheets",
    skill: "xlsx",
    displayName: "Spreadsheets",
    chineseName: "电子表格",
    scripts: [...officeScripts, "scripts/office-capabilities.mjs"],
    bundles: ["office-node/exceljs.cjs"],
  },
].map(({ name, skill, displayName, chineseName, scripts, bundles }) => {
  const sourcePaths = [
    "agents/visual-judge.md",
    `skills/${skill}/SKILL.md`,
    "scripts/lib/report-output.mjs",
    ...scripts,
  ];
  return {
    name,
    skill,
    displayName,
    chineseName,
    version: "0.1.7",
    sourcePaths,
    requiredSeedPaths: [...sourcePaths, ...bundles.map((file) => `scripts/${file}`)],
  };
});
