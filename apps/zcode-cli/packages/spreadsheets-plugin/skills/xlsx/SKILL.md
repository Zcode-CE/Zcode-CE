---
name: xlsx
description: Read, create, edit and check Excel workbooks (.xlsx) with values, formulas and formatting. The bundled library stores formulas without evaluating them. Legacy .xls requires conversion.
metadata:
  upstream: "@deepseek-ai/dsh-skill-office (MIT)"
  modified: "ZCode-CE: 随包 exceljs 与结构校验器、旧格式与图表保留边界、重算探测和缓存声明、按任务选择转换与 visual-judge 评审、用户授权安装与路径交付。"
---

# Excel workbooks

## Read, create or edit

Use the bundled `exceljs` library. In a CommonJS script you write in the task workspace (`make.cjs` here), load it with `const ExcelJS = require(process.argv[2])`. Pass the actual bundle path as the first argument:

```text
node make.cjs "${ZCODE_SKILL_DIR}/../../scripts/office-node/exceljs.cjs"
```

Keep the plugin read-only. Report a missing payload instead of fetching packages. Respect an explicit user or project choice of an existing environment or library.

Use `new ExcelJS.Workbook()` and, for an existing file, `await workbook.xlsx.readFile("input.xlsx")`. Inspect the sheets, cell types, formulas, merged ranges, styles and print settings before editing. Change the requested cells or ranges rather than rebuilding sheets. Formatting alone does not convert values into numbers, dates or identifiers. Save with `await workbook.xlsx.writeFile("report.xlsx")` to a new file unless the user requested an in-place edit.

**Rewriting a workbook can drop chart parts even when editing unrelated cells.** Check the input for charts before saving. If preserving them matters, explain the limitation and ask how to proceed. Otherwise keep the original and disclose any loss or unverified preservation. Do not reconstruct charts by guesswork.

## Other input formats

Do not rename `.xls` to `.xlsx`. Keep the original and convert to a separate copy with a compatible application. For example, with LibreOffice available, use `soffice --headless --convert-to xlsx --outdir <out_dir> legacy.xls`. Replace `<out_dir>` with a new workspace directory and quote paths for the shell. Verify the new file and disclose material conversion differences. If no converter is available or conversion fails, report that limitation and request a converted copy.

Binary `.xlsb`, macro-enabled `.xlsm` and encrypted workbooks are not ordinary XLSX files. Do not rename them or silently discard macros or protection. Ask for an appropriate copy if needed.

## Formula recalculation

ExcelJS stores formulas and optional cached results; it does not calculate them. When delivery requires calculated formula results, probe this build once:

```text
node "${ZCODE_SKILL_DIR}/../../scripts/office-capabilities.mjs"
```

Read `capabilities.recalculate.available` and `guidance` from the JSON. Exit code 0 means the probe ran, not that a calculation succeeded. The probe checks only the bundled engine, not installed applications.

If unavailable, preserve requested formulas and existing caches, check the inputs and formulas, and **state in the final reply that cached results were not recalculated in this build**. They may be stale or missing. If the probe fails, report that the capability could not be verified. Never report a cached value as newly calculated, replace a requested formula with a constant, or substitute another engine or a temporary package for a missing built-in capability. The user can choose to refresh or verify results separately in Excel, WPS or LibreOffice Calc. Only claim recalculation when it actually ran and the saved formulas and results were verified. PDF export does not refresh the original workbook's caches.

## Check and deliver

Run the bundled checker on the saved file, substituting its real path:

```text
node "${ZCODE_SKILL_DIR}/../../scripts/check_office.mjs" "report.xlsx"
```

Read the JSON verdict on stdout. The summary lists sheet names, cell nodes (not necessarily populated) and formula counts. `--count N` checks sheet count; repeated `--contains TEXT` checks sheet names and strings, not numeric results. Use `--out` only for a separate report file. Reopen the workbook to verify values, types, formulas, styles, print settings and unchanged content against the request.

**For data and formula tasks, stop here.** Deliver the checked workbook by file path, skip previews and do **not** add an unrequested caveat that visual inspection was omitted. Basic styling such as bold headers or number formats alone does not trigger visual inspection. This does not waive the recalculation disclosure.

### Visual review

Inspect a rendered region only when the task concerns formatting, layout, chart appearance, printing or an explicit visual check. **Establish that the current model accepts images before rendering.** If it cannot, do not rasterize pages or switch models; report that visual inspection was unavailable. PDF export alone does not require image input.

The engine choice is the user's. Excel or WPS can also export a PDF. For LibreOffice and Poppler, substitute the actual saved workbook and a fresh output directory below. Confirm the new PDF exists before producing page images. Pages follow print settings, not sheet boundaries.

```text
soffice --headless --convert-to pdf --outdir <out_dir> report.xlsx
pdftoppm -png -r 150 <out_dir>/report.pdf <out_dir>/page
```

Give `spreadsheets:visual-judge` the PNG paths and the user's request. If the agent is unavailable, inspect the images yourself instead, not in addition. For self-review with PDF and image support, `Read({ file_path: "<out_dir>/report.pdf", pages: "1-3" })` can replace the PNG command for the relevant pages. It still uses `pdftoppm` and returns images, not paths. Reuse previews for the same saved workbook.

A blank or fully transparent preview of a populated range is a renderer failure, not a workbook defect. Stop all visual QA for this workbook; do not retry with another sheet, range, resolution, format or conversion. Do not change print settings or create diagnostic workbooks to investigate. If tools are missing, rendering fails or pages are unverified, do not silently skip the check: state what was not inspected and why. Preserve the requested edits and deliver the checked workbook by file path.

**Installation is optional.** Only if the user asks for installation help, give the appropriate command in a shell code block (Debian/Ubuntu: `sudo apt-get install libreoffice` or `sudo apt-get install poppler-utils`, as needed). Explain administrator privileges and any local password prompt. Where available, “Send to terminal” only pastes the command; the user reviews it and presses Enter. Never run it for them or ask for a password in chat.
