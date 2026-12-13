---
name: pptx
description: Create and structurally check PowerPoint presentations (.pptx) with editable slides and charts. Existing decks support only precise edits; legacy .ppt requires conversion.
metadata:
  upstream: "@deepseek-ai/dsh-skill-office (MIT)"
  modified: "ZCode-CE: 随包 pptxgenjs 库与结构校验器、局部编辑边界、可选转换和 visual-judge 评审、用户授权安装与路径交付。"
---

# PowerPoint presentations

## Create or edit

Use the bundled `pptxgenjs` library. In a CommonJS script you write in the task workspace (`make.cjs` here), load it with `const PptxGenJS = require(process.argv[2])`. Pass the actual bundle path as the first argument:

```text
node make.cjs "${ZCODE_SKILL_DIR}/../../scripts/office-node/pptxgenjs.cjs"
```

Keep the plugin read-only. Report a missing payload instead of fetching packages. Respect an explicit user or project choice of an existing environment or library.

- **New deck:** use editable text, tables and charts, and local images. Set slide dimensions and positions in inches and font sizes in points. Check chart labels and embedded workbook data against the source. Save with `await presentation.writeFile({ fileName: "report.pptx" })`.
- **Existing deck:** `pptxgenjs` generates slides; it does not load an existing presentation for editing. Work on a copy and modify package XML only when you can identify the exact target and verify the result. Preserve runs, design, relationships and untouched parts. Rebuilding can silently lose notes, animations, SmartArt and embedded data. If a faithful edit is not feasible, explain the limit and ask how to proceed.

## Other input formats

Do not rename `.ppt` or `.pot` to `.pptx`. Keep the original and convert to a separate copy with a compatible application. For example, with LibreOffice available, use `soffice --headless --convert-to pptx --outdir <out_dir> legacy.ppt`. Replace `<out_dir>` with a new workspace directory and quote paths for the shell. Verify the new file and disclose material conversion differences. If no converter is available or conversion fails, say plainly that you cannot open the file as PPTX and request a converted copy.

`.pptm` is macro-enabled OOXML, not a legacy binary. Saving as `.pptx` loses macros. Do not silently drop macros or protection; ask for an appropriate copy if needed.

## Check and deliver

Run the bundled checker on the saved file, substituting its real path:

```text
node "${ZCODE_SKILL_DIR}/../../scripts/check_office.mjs" "report.pptx"
```

Read the JSON verdict and slide count on stdout. Use `--count N` for the expected number of slides and repeated `--contains TEXT` for slide text. The checker does not print the full text or search chart parts and speaker notes for those strings. Use `--out` only for a separate report file. Reopen the relevant parts to verify edits, notes and chart data. Structural success does not establish text fit, alignment or contrast. Give the user the saved PPTX path and the actual check results.

### Visual review

Review new or changed slides and any slides the user asks to inspect. **Establish that the current model accepts images before rendering.** If it cannot, do not rasterize slides or switch models; report that visual inspection was unavailable. PDF export alone does not require image input.

The engine choice is the user's. PowerPoint, Keynote or WPS can also export a PDF. For LibreOffice and Poppler, substitute the actual file and a fresh output directory below. Confirm the new PDF exists before producing slide images.

```text
soffice --headless --convert-to pdf --outdir <out_dir> report.pptx
pdftoppm -png -r 150 <out_dir>/report.pdf <out_dir>/slide
```

Give `presentations:visual-judge` the PNG paths and the user's request. If the agent is unavailable, inspect the images yourself instead, not in addition. For self-review with PDF and image support, `Read({ file_path: "<out_dir>/report.pdf", pages: "1-3" })` can replace the PNG command for the relevant slides. It still uses `pdftoppm` and returns images, not paths. Do not call an external vision service. Reuse previews for the same saved deck. Fix verified layout defects in the source; a PDF cannot certify PowerPoint fidelity, animations or playback.

A blank or fully transparent preview of expected content is a renderer failure, not a deck defect. Stop all visual QA for this deck; do not retry with another range, resolution, format or conversion, or change a slide to fix the preview. If tools are missing, rendering fails or slides are unverified, do not silently skip the check: preserve the requested edits and state what was not inspected and why.

**Installation is optional.** Only if the user asks for installation help, give the appropriate command in a shell code block (Debian/Ubuntu: `sudo apt-get install libreoffice` or `sudo apt-get install poppler-utils`, as needed). Explain administrator privileges and any local password prompt. Where available, “Send to terminal” only pastes the command; the user reviews it and presses Enter. Never run it for them or ask for a password in chat.
