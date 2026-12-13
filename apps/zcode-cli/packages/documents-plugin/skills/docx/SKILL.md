---
name: docx
description: Create and structurally check Word documents (.docx), fill template placeholders, or make precise text edits. Legacy .doc requires conversion.
metadata:
  upstream: "@deepseek-ai/dsh-skill-office (MIT)"
  modified: "ZCode-CE: 随包 docx 库与结构校验器、模板与局部编辑边界、可选转换和 visual-judge 评审、用户授权安装与路径交付。"
---

# Word documents

## Create or edit

Use the bundled `docx` library. In a CommonJS script you write in the task workspace (`make.cjs` here), load it with `const { Document, Packer, patchDocument, PatchType, TextRun } = require(process.argv[2])`. Pass the actual bundle path as the first argument:

```text
node make.cjs "${ZCODE_SKILL_DIR}/../../scripts/office-node/docx.cjs"
```

Keep the plugin read-only. Report a missing payload instead of fetching packages. Respect an explicit user or project choice of an existing environment or library.

- **New document:** use paragraph styles, size tables to the section, and set `font.eastAsia` for CJK runs as well as the Latin font. A font name does not prove glyph availability. Save with `await Packer.toBuffer(document)` and write the buffer to the requested file.
- **Marked template:** `patchDocument` can fill placeholders such as `{{client}}` from the original DOCX bytes. Use `patches.client` with `PatchType.PARAGRAPH` and `TextRun` children for inline text. Check that the intended occurrences changed and styles survived. This is not a general `Document.load()` API.
- **Other edits:** work on a copy. Change package XML only when the target is unambiguous and you can preserve surrounding runs, formatting, relationships and untouched parts. A word can span multiple runs. If a structural edit cannot be made reliably, explain the limit and ask how to proceed rather than presenting a rebuilt document as a faithful edit.

## Other input formats

Do not rename `.doc` or `.dot` to `.docx`. Keep the original and convert to a separate copy with a compatible application. For example, with LibreOffice available, use `soffice --headless --convert-to docx --outdir <out_dir> legacy.doc`. Replace `<out_dir>` with a new workspace directory and quote paths for the shell. Verify the new file and disclose material conversion differences. If no converter is available or conversion fails, say plainly that you cannot open the file as DOCX and request a converted copy.

`.docm` is macro-enabled OOXML, not a legacy binary. Saving as `.docx` loses macros. Do not silently drop macros or protection; ask for an appropriate copy if needed.

## Check and deliver

Run the bundled checker on the saved file, substituting its real path:

```text
node "${ZCODE_SKILL_DIR}/../../scripts/check_office.mjs" "report.docx"
```

Read the JSON verdict on stdout. `--contains TEXT` is repeatable; it checks body text and referenced headers, footers, footnotes and endnotes, not comments. The summary gives paragraph count, logical table dimensions and section settings. Use `--out` only for a separate report file. Check the actual edited content and what needed to stay unchanged. Structural success does not establish pagination, text fit or fonts. Give the user the saved DOCX path and the actual check results.

### Visual review

Review the saved version when the user requests visual inspection or a layout change cannot be verified structurally. **Establish that the current model accepts images before rendering.** If it cannot, do not rasterize pages or switch models; report that visual inspection was unavailable. PDF export alone does not require image input.

The engine choice is the user's. Word, Pages or WPS can also export a PDF. For LibreOffice and Poppler, substitute the actual file and a fresh output directory below. Confirm the new PDF exists before producing page images.

```text
soffice --headless --convert-to pdf --outdir <out_dir> report.docx
pdftoppm -png -r 150 <out_dir>/report.pdf <out_dir>/page
```

Give `documents:visual-judge` the PNG paths and the user's request. If the agent is unavailable, inspect the images yourself instead, not in addition. For self-review with PDF and image support, `Read({ file_path: "<out_dir>/report.pdf", pages: "1-3" })` can replace the PNG command for the relevant pages. It still uses `pdftoppm` and returns images, not paths. LibreOffice pagination can differ from Word.

A blank or fully transparent preview of expected content is a renderer failure, not a document defect. Stop all visual QA for this document; do not retry with another range, resolution, format or conversion, or change the document to fix the preview. If tools are missing, rendering fails or pages are unverified, do not silently skip the check: preserve the requested edits and state what was not inspected and why.

**Installation is optional.** Only if the user asks for installation help, give the appropriate command in a shell code block (Debian/Ubuntu: `sudo apt-get install libreoffice` or `sudo apt-get install poppler-utils`, as needed). Explain administrator privileges and any local password prompt. Where available, “Send to terminal” only pastes the command; the user reviews it and presses Enter. Never run it for them or ask for a password in chat.
