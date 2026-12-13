---
name: pdf
description: Create PDF documents (.pdf) from scratch with the bundled PDFKit payload, local fonts, tables, page numbers and text checks. Not an Office converter or LaTeX engine.
---

# Create a PDF

For an existing Office document, use its own skill and export from the original application if possible. For a new PDF, start with the bundled builder. It needs Node and a local font covering the text, not an installed npm package or an office suite.

## Build

Write `model.json` in the workspace. Use the user's language for headings, content and footers. For example:

```json
{
  "page": { "size": "A4" },
  "footer": { "text": "Page {page} of {pages}" },
  "blocks": [
    { "type": "heading", "text": "Operating costs" },
    { "type": "paragraph", "text": "Storage represents half the monthly cost." },
    {
      "type": "table",
      "columns": [{ "title": "Item", "width": 2 }, { "title": "USD", "width": 1 }],
      "rows": [["Storage", "30"], ["Compute", "20"], ["Other", "10"]]
    }
  ]
}
```

Other block types: `list` with a string array `items`, `spacer`, and `pageBreak`. Page sizes are `A4`, `A3` and `Letter`. Set `footer.enabled` to `false` for no footer. The default footer uses Chinese characters.

```bash
node "${ZCODE_SKILL_DIR}/../../scripts/pdf-build.mjs" --in model.json --out report.pdf
```

Use a new output path unless the user requested replacement. The builder renders to a private temporary location, checks the page count, size, embedded fonts and text layer, then replaces the target only on success. Read the JSON result. If it fails, do not deliver a file left by an earlier run. `--keep-temp` retains a failed verification specimen for diagnosis, not delivery.

If a font lacks characters, keep the text intact. Choose a covering local font with `--font-file` and, for a specific face in a collection, `--font-face` (PostScript name). The bold equivalents are `--bold-font-file` and `--bold-face`. If none works, explain which characters are missing and offer an existing editor's PDF export. Give installation instructions only if requested.

## Verify

Use independent assertions for expected content and pagination. Adjust the page count to the actual requirement; `source.txt` should contain the visible source text, not markup.

```bash
node "${ZCODE_SKILL_DIR}/../../scripts/check_pdf.mjs" report.pdf --count 1 --size A4 --text source.txt --contains "Operating costs" --out checks.json
```

Use a separate report path. Exit codes: `0` success, `1` check or output failure (read the JSON), `2` argument error (read stderr). `--text` checks distinct non-ASCII characters, not their order. Repeat `--contains` for important phrases. The checker targets PDFs with classic cross-reference tables and does not check appearance.

If visual review is requested, render pages with an available tool such as Poppler, then send the images to `pdf:visual-judge` or inspect them yourself if that agent is unavailable. Check clipping, row breaks, footer placement and missing glyphs. If no renderer is available, state that layout was not visually inspected. Do not equate `visualCheck: "not_performed"` with a visual pass.

## Custom layouts

For a cover or multiple columns, use a workspace Node script with `createRequire(import.meta.url)` and load `"${ZCODE_SKILL_DIR}/../../scripts/pdf-node/pdfkit.cjs"` directly. Resolve `face` with `resolveFontFace(text)` in `../../scripts/pdf-fonts.mjs`. Check `face.file` and `face.missing` before calling `doc.registerFont("body", face.file, face.collectionFace)`. Only font collections need the third argument.

Reserve footer space: drawing below the bottom margin can add an unintended page. Run the same independent checker before delivery. For typeset equations, use an appropriate external workflow rather than approximating formulas with plain text.
