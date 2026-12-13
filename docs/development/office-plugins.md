# 办公插件：能力边界、来源标注与归属

`apps/zcode-cli/packages/` 下的三个办公插件分别提供格式技能、随包 Node 库和只读 OOXML 结构校验器。生成与结构校验零外部依赖。**转换成功、结构通过、公式已重算、版面已检查是四个独立结论**，交付时只报告实际完成的工作。

## 1. 技能目录与载荷

技能保持独立入口和开关。目录摘要描述本格式的实际能力，不承诺通用读写、无损转换或内置渲染。PDF 插件独立于这三套载荷。

- `documents:docx` → `documents-plugin/scripts/office-node/docx.cjs`。生成 Word 文档，`patchDocument` 可填已有模板的占位符，不提供把任意文档读成 `Document` 再编辑的通用接口。
- `presentations:pptx` → `presentations-plugin/scripts/office-node/pptxgenjs.cjs`。生成演示文稿，不加载既有幻灯片。对 DOCX、PPTX 的局部修改必须能精确定位并复核，不能把重建文件当成保真编辑。
- `spreadsheets:xlsx` → `spreadsheets-plugin/scripts/office-node/exceljs.cjs`。可读取、新建、修改和保存工作簿。重写可能丢失图表等部件；写公式不计算结果（§12）。

库名与产物映射见 `packages/desktop/scripts/office-node-payload-assets.mjs`；依赖版本以对应插件的 `package.json` 和锁文件为准。`bootstrap/src/app/official-plugin-definitions.ts` 按插件声明 `requiredSeedPaths`：除本格式的技能和 `agents/visual-judge.md` 外，各自必须带对应 CJS bundle、`scripts/check_office.mjs` 和它依赖的 `scripts/lib/` 模块，XLSX 还必须带 `scripts/office-capabilities.mjs`。残缺载荷不能写成可用缓存，隔离范围限于该插件，不影响其他插件或会话。Python 对照实现、用户已有的转换器和可选重算引擎不是启用条件。

`Skill` 在加载正文时把 `${ZCODE_SKILL_DIR}` 替换成 `skills/<格式>` 的实际目录；这是技能路径，不是工作目录或预设的 shell 环境变量。脚本与库都从 `../../scripts/` 定位。给工作区脚本传入带引号的 bundle 路径，不依赖工作区 `node_modules`，不改插件缓存。运行时遇到载荷缺失应报告缺失项，不能临时装包来掩盖。

## 2. 来源分类与义务

- `upstream-dsh`：与 DSH 上游逐字节相同，保留许可，按对应版本比对。
- `derived-from-dsh`：从 DSH 文件派生，保留 MIT 归属，记录在 `locallyModifiedFiles`，逐项合并上游差异。
- `derived-apache`：Apache-2.0 派生文件使用 `modifiedFiles` 和文件内变更标记（§6）。
- `upstream-official`：官方发行包只作行为参考，不能因功能对应就认定代码或提示词可复用。
- `self`：本项目独立实现，不作为上游副本覆盖。位于登记根目录内的自研文件也参与输入校验。

## 3. 文件级标注

### 3.1 Markdown 技能与代理

派生技能的 YAML frontmatter 保留上游包名、许可和本地改动摘要。`description` 给技能目录用，不承担变更记录。自研代理不标成上游派生。

```yaml
metadata:
  upstream: "@deepseek-ai/dsh-skill-office (MIT)"
  modified: "ZCode-CE: 随包 Node 库、结构校验、可选转换和 visual-judge 评审，按文件路径交付。"
```

### 3.2 脚本与目录

`bootstrap/src/app/document-plugin-assets.ts` 维护四个文档插件的交付清单。桌面和远端先核对源文件，再生成库；SEA 从含库的副本收集。启动时即使版本标记匹配，也要核实缓存中的入口、库和被导入模块。缺件时从完整源修复；源也不完整时只允许使用完整缓存，不能让一个残缺插件阻断其他插件或会话。

派生代码在文件头记录 `Upstream`（包名、许可、源路径）、`Baseline`（版本、字节数、SHA-256）、`Modified`（修改方与分叉状态）和 `Local changes`（本地变化及原因）。自研脚本写清职责、参考契约和副本同步要求，不编造上游身份。插件清单说明插件，不将目录内所有文件归给同一个作者。

## 4. 分叉与同步

优先保留上游接口，区分新增逻辑和直接修改的函数；直接修改上游函数时在 `Local changes` 点名，合并时逐行核对。若上游提供同类预算或校验，比较其语义，不直接覆盖本地保护。

`check_office.py`、`check_office.mjs`、`lib/*.mjs` 在三个插件的 `scripts/` 内各有一份。同名文件必须逐字节一致，`documents-plugin/test/checkOffice.test.mjs` 按文件比较哈希。Node 与 Python 是同一 CLI 契约的不同实现，比较同一输入下的退出码、JSON 和报告文件，不要求异常文案逐字相同。

## 5. 校验器资源预算

独立进程检查用户文件，不能只限制 ZIP 声明体积。`scripts/lib/office-spec.mjs` 和 Python 对照实现对 `.xml`、`.rels` 同时限制单成员和全包的解压字节数与元素数。字节预算在解压前检查，解析时分块计数并共享包级预算。图片等媒体仍做完整性检查，但不能整包读入内存或计入 XML 预算。

- 元素密集夹具覆盖「体积小、节点多」。作用域只在有命名空间声明时挂帧，属性和子节点按需存储。深层嵌套夹具另查逐层复制作用域造成的内存增长。
- 预算失败必须给出结构化错误；空 stdout、裸堆栈、进程异常退出均不算有效拒绝。Python 可用 `RLIMIT_AS`；V8 会预留虚拟地址空间，Node 用 `--max-old-space-size` 限堆，并独立检查峰值 RSS。
- 峰值阈值按能区分正确与回归实现的同一夹具标定。`checkOffice.test.mjs` 的元素密集用例以 500 MiB 区分约 281–285 MiB 和 713–717 MiB 的两组测量值（2026-09-23 快照）。改动内存路径时要对照基准实现，单列运行时基线，不能只看是否返回了错误。

## 6. 许可检查

`third-party/copied-components.json` 的 `DeepSeek Harness skill-office` 条目覆盖三个插件目录。`locallyModifiedFiles` 登记三个技能和三份 Python 分叉，随记录进入清单。不要给 MIT 文件添加 Apache 专用标记。对 `modifiedFiles`，`scripts/generate-third-party-notices.mjs` 会检查文件在登记根内且正文带 `Modified by ZCode:`。

改动插件文件（含测试）后复核归属和登记，在仓库根执行：

```bash
node scripts/licenses.mjs notices
node scripts/licenses.mjs check
```

前者生成 `THIRD-PARTY-NOTICES.md` 与 `third-party/inventory.json`，后者检查输入和许可。字节与哈希以生成清单为准，不在工作文档重复维护本地文件大小或版本表。

## 7. 逐文件归属

以下路径相对各插件根；未注明插件的项目三者共有。

- `LICENSE.dsh`：`upstream-dsh`，DeepSeek 的 MIT 许可副本。
- `skills/<格式>/SKILL.md`：`derived-from-dsh`，MIT。ZCode-CE 采用 `skills/` 布局、随包 Node 载荷、结构校验、按任务触发的视觉检查以及路径交付。
- `scripts/check_office.py`：`derived-from-dsh`，MIT，分叉基准见 §9。
- `scripts/check_office.mjs` 和 `scripts/lib/*.mjs`：`self`，Node 校验器，契约见 §10。
- `agents/visual-judge.md`：`self`，只读页图评审；PDF 插件也提供同名代理。
- `.zcode-plugin/plugin.json`、`package.json`：`self`，插件清单和包元数据。构建生成的 `scripts/office-node/*.cjs` 内含第三方库，不归作自研源码。
- `documents-plugin/test/`：`self`，覆盖校验器契约、资源预算、副本一致性、命名空间、真实库产物及技能视觉链。
- `spreadsheets-plugin/scripts/office-capabilities.mjs`：`self`，仅探测随包重算能力。
- `spreadsheets-plugin/test/`：`self`，空白渲染场景、调用序列判据、回放、辅助代码与渲染器夹具，见 [real-API 双流门禁](./e2e-real-api-pattern.md)。

## 8. 视觉检查：先判定任务，再选择预览路径

- DOCX：用户要求看版面，或改动涉及结构校验无法确认的布局。
- PPTX：新建、修改幻灯片或用户要求视觉检查；仅提取信息不必渲染。
- XLSX：用户要求视觉检查，或任务涉及布局、图表外观、打印效果。纯数据、公式和附带基础样式的任务在结构与数据检查后交付，不添加未被要求的「未做视觉检查」声明。公式重算另行判断。

**只导出 PDF 不需要图片能力。** 视觉检查则先确认当前模型接受图片；不能看图时不为检查生成预览、不换模型，继续可做的检查并说明未检查版面。仅生成 PDF 或页图不算完成评审。

1. 用用户已有的适用软件从已保存版本导出 PDF。可选 LibreOffice 命令为 `soffice --headless --convert-to pdf --outdir <out_dir> <file>`。在新的工作区输出目录确认实际生成的 `<stem>.pdf`，不要误用旧文件。
2. 用 Poppler 的 `pdftoppm -png -r 150 <out_dir>/<stem>.pdf <out_dir>/<prefix>` 生成页图。将真实 PNG 路径及用户请求交给对应的 `documents:visual-judge`、`presentations:visual-judge` 或 `spreadsheets:visual-judge`。同名代理在默认安装中有歧义。代理不可用时自行看图，两种评审不重复。
3. 自行看图也可改用 `Read` 的 PDF `pages`，而不是手工生成 PNG。`core/src/tool/handlers/read-pdf.ts` 要求模型支持 PDF 和图片；`adapters/src/pdf/index.ts` 仍调用系统 `pdftoppm`，返回页图内容并删除临时文件，不提供给子代理使用的 PNG 路径。此路径不能绕开缺失的 Poppler。

预期有内容的页或区域空白、全透明，视为渲染失败。立即停止该文件的全部视觉检查，不换范围、分辨率、格式或引擎重试，不为此改源文件或打印设置。工具缺失、转换失败、预览不可读或代理返回 `Unverified` 时，说明原因和未检查范围，保留请求的修改。不要把未检查当成通过或文档缺陷。预览仅代表所用引擎，不能证明原生字体、分页、动画、媒体播放或计算结果。

## 9. Python 分叉基线

来源：`@deepseek-ai/dsh-skill-office`（MIT），`packages/skill/skill-office/assets/scripts/check_office.py`。基线为 deepseek-harness `0.1.7-alpha.2`，13,217 字节，SHA-256 `d94afa67593a284751e0f2dc000877e836f885d39954a882033cf22a13278f66`。DSH 0.2.2 已移除此文件，没有可直接覆盖的上游版本。

本地保留 XML 成员筛选、单成员与全包预算、分块解析、异常归一化和输入文件保护。未知编码可抛 `LookupError`，必须返回可读的失败详情。此实现用作差分基准，不是技能默认执行路径。若上游恢复校验器，先按基线比较函数、预算与异常处理，再评估是否合并。

## 10. 结构校验命令与输入保护

在技能加载后的目录语境中调用，以下为命令语法，替换输入和可选参数后使用：

```text
node "${ZCODE_SKILL_DIR}/../../scripts/check_office.mjs" <file> [--contains TEXT] [--count N] [--out REPORT]
```

- 输入是 `.docx`、`.pptx` 或 `.xlsx`。校验 ZIP/XML、主部件类型和内部关系；stdout 为 `{format, verdict, checks, summary}`。退出码 `0` 表示所选检查通过；`1` 表示文档、断言或写报告失败；`2` 表示参数错误。文档与输出错误带非空 `detail`，断言失败看对应检查项。
- **`--out` 只写独立报告，不能写回输入。** Node 主路径和 Python 对照实现都要在写入前拒绝指向同一文件的路径，包括相同路径、符号链接和硬链接别名。按参数错误退出（`2`），输入字节与链接保持不变。不同文件即使内容相同也不冲突；允许新建报告或覆盖已有的独立报告文件。省略 `--out` 时只输出到 stdout。
- DOCX 摘要包括正文段落数、表格逻辑行列和节设置；`--contains` 检查正文和引用的页眉、页脚、脚注、尾注，不含批注。
- PPTX 摘要是幻灯片数量；`--contains` 检查幻灯片文本，不检查图表部件和演讲者备注，也不输出全文。
- XLSX 摘要包括工作表名、单元格节点数、公式节点数和 `formulas_evaluated: false`。节点数不等于非空值数；`--contains` 检查工作表名和字符串，不能核验数值或公式结果。
- `--contains` 可重复；非负 `--count` 仅用于幻灯片或工作表数量。结构通过不代替重新打开文件核对内容，也不证明保真或版面正确。

## 11. 命名空间与真实库回归

按 Namespaces in XML 1.0 §6.2，命名空间声明在整个元素内生效，与属性顺序无关。`office-xml-scan.mjs` 先收集本元素声明，再解析属性前缀。真实 Word 库可能先写 `mc:Ignorable` 再写 `xmlns:mc`，必须接受；未声明前缀、重复声明和非法保留前缀仍需拒绝。

`documents-plugin/test/checkOfficePrefix.test.mjs` 用插件声明的 `docx` 库生成文档，同时覆盖声明顺序和非法输入。它能验证解析规则，不能证明分发后的 bundle 可加载。对齐 Python 时还要对比畸形输入，特别检查 Node 放行而 Python 拒绝的情况。

## 12. 能力来源与降级

系统 Python 只作已安装时可用的对照或用户指定环境，不是核心前置条件，不引导安装。上游 DSH 的单一 `office` 技能、`office_render`、`office_convert`、`office_recalculate` 和 `load_workspace_dependencies` 不是这些插件的命令。不能仅复制依赖其他宿主或 Python 环境的技能指引。

**旧格式。** `.doc`、`.ppt`、`.xls` 必须先转换，不能改后缀。可用用户已有应用另存为对应 OOXML，或在可用时用 `soffice --headless --convert-to <docx|pptx|xlsx> --outdir <out_dir> <file>`；选择一个目标格式，在新目录核对产物后只处理副本。没有适用转换器、转换失败或不能满足保真要求时保留原件，说明未转换或未核实的内容，请用户提供可用副本。宏启用的 `.docm`、`.pptm`、`.xlsm` 不是旧二进制格式；带宏、受保护、二进制工作簿 `.xlsb` 等输入不能承诺无损处理。不得默默去掉宏或保护。

**重算。** 交付需要公式计算结果时，用 `spreadsheets-plugin/scripts/office-capabilities.mjs` 探测随包能力。`capabilities.recalculate.available` 仅反映登记引擎文件是否存在，探测成功不等于重算。随包 ExcelJS 存储公式及缓存，不求值。没有重算时保留公式，明确说明缓存未在本构建重算，不能用常量代替公式、把旧缓存当新结果或临时换引擎冒充内置能力。用户可选择在已有表格应用中另行重算或验证。导出预览不刷新原工作簿缓存。探测与测试边界见 [双流门禁 §6](./e2e-real-api-pattern.md#6-公式重算的独立边界)。

## 13. 可选工具与安装授权

用户可选择已有的 Word、PowerPoint、Excel、WPS、Pages、Keynote、LibreOffice 等适用软件完成相应转换或检查，也可拒绝安装。以任务实际执行环境为准，不能把用户电脑上的软件当成远程工作区已具备的命令。可选工具不可用不阻塞可完成的核心交付；若用户要的就是转换或检查，必须明确说明该部分未完成。

只在用户明确要求安装指导时，按其平台给出所缺工具的准确命令。需要提权时用独立的 shell 代码块，说明管理员权限和可能的本机密码提示。界面提供「发送到终端」时，它只粘贴，用户复核后按回车才执行。不要代跑提权命令，也不要让用户把密码发到会话。

## 14. 跟进上游与验收

按 §7 区分可合并的上游材料和自研实现。先核对载荷与许可，再改技能正文、目录摘要和 `metadata.modified`。只保留运行环境事实、可执行入口、数据丢失风险、用户选择和检查边界，避免重复示例或引入额外的宿主文件读取步骤。

1. 校验器改动覆盖三份副本、两条实现、结构及资源用例。输出路径用同路径、符号链接、硬链接、独立旧报告和新报告分别验收；检查退出码、输入字节及报告内容。
2. `documents-plugin/test/skillVisualChain.test.mjs` 是静态护栏。XLSX 的离线夹具和真实回合覆盖范围见 [双流门禁](./e2e-real-api-pattern.md)，不能替代真实转换器验收。
3. 用隔离的运行目录从最终 seed 缓存加载三个技能，分别用其 bundle 生成文件、运行校验器，并调用 XLSX 探针。分别缺少某一插件的库、校验器、依赖模块或 XLSX 探针时，不得启用该残缺副本，其他插件和会话仍可用。按实际工具另验旧格式转换、PDF 输出、非空页图和评审；缺工具时记录未验范围。
4. 复核 §6 的登记与声明。涉及载荷或外部能力变化时同步检查用户文档和插件目录说明。
