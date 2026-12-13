# PDF 插件

`pdf` 从 JSON 模型生成带正文、标题、表格和页码的 PDF。使用随包 Node 库和系统字体，不依赖 LaTeX，不负责编辑已有 PDF、排数学公式或转换 Office 文档。Office 转换见 [Office 插件](office-plugins.md)。

## 使用

以下路径相对于已安装的插件根目录。技能中的 `${ZCODE_SKILL_DIR}` 指向 `skills/pdf/`，从那里访问脚本用 `../../scripts/`。

```bash
node scripts/pdf-build.mjs --in model.json --out report.pdf
node scripts/check_pdf.mjs report.pdf --count 2 --size A4 --text source.txt --contains 结论 --out checks.json
```

生成器读取 `blocks`，支持 `page`、`style`、`footer`、`info` 等选项。字体默认按覆盖范围选择；`--font-file` 与 `--font-face` 指定正文文件和集合中的 PostScript 面名，粗体用 `--bold-font-file` 与 `--bold-face`。不随包分发字体。正文缺字时报告缺失字符并停止；未找到合适的粗体时注明用正文字体替代。

生成器在目标目录下独占临时路径，渲染后核对页数、纸张、嵌入字体和文本层。通过后才替换目标，失败保留已有交付物，不占用同名 `.tmp.pdf` 文件。`--keep-temp` 可在校验失败时留下 PDF 并返回 `keptTempPath`。输出路径不能与模型、使用的字体指向同一文件。

单字体直接按文件注册，TTC/OTC 集合按 PostScript 面名注册。显式指定面名时仍验证名称和字符覆盖。插件安装目录可以包含空格和中文。

`info.title` 和 `info.author` 是文件属性，不会自动出现在页面上，不参加字形和正文覆盖校验。需要可见标题时使用 `heading`。列表的项目符号、表头、单元格和启用的页脚属于可见文字。

## 校验报告

校验器针对按经典 xref 表组织的 PDF，不是通用 PDF 阅读器。`--contains` 可重复，检查文本子串；`--text` 检查源文本中不同的非 ASCII 码点是否出现在文本层，不保证字序、字形或布局正确。视觉检查不在此工具内执行，报告标明 `summary.visualCheck: "not_performed"`，指定 `--require-visual` 会失败。需要检查排版时，另用可用的阅读器或渲染器逐页查看。

| 退出码 | 含义                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------- |
| `0`    | 生成成功或所有请求的断言通过。                                                                                              |
| `1`    | 生成、读取、校验或报告写入失败。标准输出为一个 JSON 对象，生成器给出 `stage`，校验器给出 `verdict`、`checks` 和 `summary`。 |
| `2`    | 参数错误。用法写入标准错误，不产出报告。                                                                                    |

`check_pdf.mjs --out` 可覆盖独立报告，不能指向 PDF 或 `--text` 源文件，硬链接和符号链接也不例外。写盘失败时只输出一份失败报告，`output` 项说明原因并保留已有校验结果。

## 载荷与验收

- `apps/zcode-cli/packages/pdf-plugin` 的技能、脚本和视觉检查指引由 CE 维护。`packages/desktop/scripts/pdf-node-payload-assets.mjs` 使用 esbuild 将 PDFKit 和 fontkit 分别打到 `scripts/pdf-node/`。版本以插件 `package.json` 和根锁文件为准。两个库均为 MIT，传递依赖和版权声明见[许可清单](../../THIRD-PARTY-NOTICES.md)。
- 桌面、开发、远端预构建与 SEA 使用相同载荷构建逻辑。检查非内置和动态 `require`、PDFKit 内联 fontkit、独立 fontkit 的 `openSync` 和 `create`。启动时核对两个 bundle、三个脚本入口和它们依赖的库。缓存标记命中但缺件时从完整资源重建。源和当前缓存都不完整时不加载残缺版本；其他插件及会话继续使用。
- [PDFKit #1659](https://github.com/foliojs/pdfkit/issues/1659) 会让同一字体有超过 256 个映射的文档在 PDFium 中无法正确复制。采用包含[修复](https://github.com/foliojs/pdfkit/blob/v0.18.0/lib/font/embedded.js#L252-L278)的 0.18.0。升级需独立核对 ToUnicode 的 `beginbfrange` 声明和实际范围数，并在最终缓存生成多页中文 PDF，验证复制结果、TTC 面、缺字拒绝交付和已有文件保护。

```bash
node --test apps/zcode-cli/packages/pdf-plugin/test/checkPdf.test.mjs
node --import tsx --test --test-concurrency=1 packages/services/test/{seaPluginAssetsClosure,devChainAgentPayloads}.test.ts
pnpm licenses:freshness
```
