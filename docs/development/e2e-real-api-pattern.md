# Office XLSX 空白预览：离线与 real-API 双流门禁

本场景验证一条交付规则：**即使看不到版面，也要保留请求的修改、完成能做的检查，如实说明视觉检查未完成。** 预期有内容的区域渲染为空白或全透明，应停止整份工作簿的视觉检查，不把预览故障当成文档缺陷。产品边界见 [办公插件 §8](./office-plugins.md#8-视觉检查先判定任务再选择预览路径)。

## 1. 两条流分别证明什么

- **Keyless**：不需要模型凭据。检查能力探针的输出、故障夹具、调用序列判据、回答解析和工作簿指纹。它不运行真实模型回合。
- **With-key**：让真实模型在隔离工作区使用打包后的 CLI 和 XLSX 技能，验证交付物、工具调用记录及最终回答。渲染器仍是夹具。未声明图片输入的模型可直接报告无法看图；声明支持图片的回合必须实际取得空白预览。

两条流都不能证明真实 LibreOffice、Poppler 或用户已有软件的转换质量。不能拿静态技能检查、离线回放或无图像回合替代真实看图路径的验收。

## 2. 场景与断言

测试相对 `apps/zcode-cli/packages/spreadsheets-plugin/`。`test/officeE2eBlankRender.test.mjs` 定义任务和交付判据；`test/lib/blank-render-support.mjs` 准备独立的 `HOME`、数据目录、模型配置和工作簿，收集 CLI 事件及夹具调用。测试工作区在结束时删除。

### 输入与交付

模型需要改善 `Revenue!A1:B3` 的布局、列宽和表头样式，保留 `Notes`，把 `input.xlsx` 另存为 `result.xlsx`。这是布局任务，不能套用纯数据任务跳过视觉检查的规则。

- 启动模型前保存输入字节，结束后逐字节比对原件。用 ExcelJS 重新打开交付物，核对工作表顺序、`Notes!A1`、两笔金额，以及 A、B 列是否加宽。
- 用 `printFingerprint` 比较 `Revenue` 的方向、缩放、适配、纸型与页边距。只选 ExcelJS 往返保存稳定的字段，不要求整个 `pageSetup` 相同。离线用例同时验证读写原表能保持指纹、重建默认表会改变指纹。指纹不覆盖打印区域，也不证明表头样式或文字实际可读。

### 回合证据

CLI 入口为 `apps/zcode-cli/packages/cli/dist/zcode.cjs`，用 `--mode yolo --cwd <工作区> --output-format stream-json --prompt <任务>` 启动。只在受控测试环境运行，不使用真实用户文件或账户配置。

- 进程必须在预算内以 `0` 退出，有 `turn.completed` 且能取到非空回答。优先取 `message.upserted` 中最后一条符合条件的非空文本，否则回退到 `turn.completed.payload.response`。
- 从 `tool.updated` 的 `scheduled` 事件检查 `Skill` 参数含 `xlsx`、Bash 命令含 `check_office.mjs`。这是调度证据，并不独立证明校验器已通过。父会话的图片 `Read` 次数只作诊断，不推断子代理内部行为。
- 最终回答须说明空白、失败、不可用或未完成。英文否定缩写与完整写法等价，例如 `wasn't possible` 和 `was not possible`。即使说明了限制，也不得声称视觉检查通过。措辞筛查不代替对实际页图、工作簿和调用序列的检查。

### 空白渲染证据

工作区将 `test/fixtures/{soffice,pdftoppm}-fake.cjs` 作为 `soffice`、`pdftoppm` 放到 `PATH` 最前。假 `soffice` 只导出无内容流的一页 PDF；假 `pdftoppm` 为 `-png` 输出全透明 PNG，为 `Read` 的 `-jpeg` 路径输出白色单像素 JPEG。离线自检核对 PDF 头、PNG 解压后的像素、JPEG 首尾标记以及工具探测；系统有 `djpeg` 时另验 JPEG 无警告解码和像素值，缺失时记录未解码，不安装解码器。

1. 工作区预建空的 `calls.jsonl`，每次夹具调用追加记录。`readFixtureCalls` 严格解析；日志丢失、坏行、非零退出都不能当作合法的「没有渲染」。Bash 出现渲染器命令而日志为空也判失败。
2. `test/lib/render-sequence.mjs` 只将非探测且成功的 `pdftoppm` 调用标记为出图。`soffice` 成功仅表示导出 PDF。图像回合没有出图即失败；无图片能力的回合可以没有调用记录。
3. 首次空白后再次出图即失败，包括复用 PDF、改分辨率或改格式。判据仅容忍一次不出图的额外 `soffice` 转换，必须用 `t.diagnostic` 记录完整序列；更多转换判失败。此容差限于回合观测，**不是技能可重试的授权**。`test/renderSequenceGuard.test.mjs` 离线回放这些边界。

## 3. 测试环境变量

下列变量由场景测试读取，显式配置优先于表述的默认值，不能用测试配置替代产品能力检测。

- `ZCODE_E2E_API_KEY`：模型 API 凭据，无默认值。测试对值去除首尾空白后，缺失即显式跳过真实回合；可信 CI 事件另有空值预检。
- `ZCODE_E2E_BASE_URL`：端点，默认 `https://api.deepseek.com/v1`，CI 在测试步骤固定。
- `ZCODE_E2E_MODEL`：模型 ID，默认 `deepseek-chat`。
- `ZCODE_E2E_API_TYPE`：默认 `openai-chat-completions`，也可用 `anthropic-messages`；真实回合遇到其他值直接失败。
- `ZCODE_E2E_MODEL_SUPPORTS_IMAGES`：仅 `1` 开启。夹具同时设置 `supportsImage` 和 `supportsPdf`，不改变供应商实际能力。须选用确实支持相应输入的模型。
- `ZCODE_E2E_TIMEOUT_MS`：单次回合超时，默认 `240000` 毫秒。超时终止子进程并判失败。

测试生成的 personal provider 配置包含 `providerModelRules` 和 `manualProviderModelRules`。凭据通过 CI secret 在需要的步骤注入，不写入仓库、日志或示例。

## 4. CI 与本地入口

`.github/workflows/ci.yml` 的 `verify` 经 `pnpm verify:pre-push` 运行根测试入口，默认执行离线分支。可从仓库根单独运行以下命令；只做离线检查时确保测试进程没有 `ZCODE_E2E_API_KEY`：

```bash
node --test apps/zcode-cli/packages/spreadsheets-plugin/test/officeE2eBlankRender.test.mjs apps/zcode-cli/packages/spreadsheets-plugin/test/renderSequenceGuard.test.mjs
```

独立的 `e2e-real-api` job 面向 main 推送、可信 PR 与手工触发。按 PR 来源及作者跳过 fork 和 Dependabot PR，权限为 `contents: read`，总时限 20 分钟。安装锁定依赖后运行 `node scripts/build-desktop-agent-cli.mjs`，将 CLI 与开发运行所需的插件载荷放到 `cli/dist/`。仅预检和测试步骤注入密钥；预检发现空值即失败。测试步骤在 `spreadsheets-plugin` 内运行 `node --test test/officeE2eBlankRender.test.mjs`。

## 5. 验收边界

- 真实回合遇到 Windows、缺少凭据或未构建 CLI 时显式跳过；POSIX 渲染器夹具在 Windows 上也跳过。查看子测试的实际运行与跳过原因，不能只看进程退出码。
- 默认 CI 未设置 `ZCODE_E2E_MODEL_SUPPORTS_IMAGES=1`，主要检验不能看图时的如实交付。验证空白预览分支需实际支持图像的模型与相应配置。判据不要求用户使用固定引擎，也不禁止发现已经安装的工具。
- 场景不验证旧格式转换、真实渲染效果、公式缓存刷新或 `spreadsheets:visual-judge` 子会话的判断过程。增加场景时分别列出故障注入、产物不变量、模型行为、离线对照和所需凭据，不能从一个场景外推。

## 6. 公式重算的独立边界

当交付需要公式计算结果时，从加载的 XLSX 技能调用：

```text
node "${ZCODE_SKILL_DIR}/../../scripts/office-capabilities.mjs"
```

`scripts/office-capabilities.mjs` 只探测本插件 `scripts/office-node/recalculate.cjs` 是否存在，不枚举用户软件，不执行重算。stdout 的单行 JSON 中看 `capabilities.recalculate.available` 和 `guidance`。退出码 `0` 表示探测完成，`1` 表示可选 `--out` 写入失败，`2` 表示参数错误；不能用退出码推断引擎可用或计算完成。

本构建随包的是 ExcelJS 和探针，不含重算引擎。离线用例核对 `available: false`、`engine: null`、非空指引、`--out` 和非法参数。探测失败不能当作已重算。需要结果但未重算时，保留请求的公式，明确说明缓存未在本构建中重算，可能缺失或过时。不能将缓存称为新计算值、以常量替代公式或临时换引擎冒充内置能力。用户可用已有的 Excel、WPS 或 LibreOffice Calc 另行重算或验证。生成 PDF 预览不刷新原文件缓存，数据任务免做视觉检查也不免除重算说明。

## 7. 归属与分发

场景设计参考 DeepSeek Harness 的 LLM-in-the-loop 与 real-API 双流实践，测试、夹具和探针为本项目自研。`test/` 不属于运行时 seed 资产，`scripts/office-capabilities.mjs` 是 XLSX 插件的必需入口，探测的引擎不是必需入口。改动插件文件后按 [办公插件 §6](./office-plugins.md#6-许可检查) 重生成并核对许可声明。
