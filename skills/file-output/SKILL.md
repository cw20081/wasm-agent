---
name: file-output
description: Produce real documents (xlsx, pptx, docx, pdf, html with charts) plus Markdown, CSV and JSON files in the workspace, downloadable from the editor.
---

Use this skill whenever the user asks for a file, a report, a spreadsheet, slides, or a document.

1. Choose the format by what the user will do with it:
   - Spreadsheet they will edit or recalculate: `export_document` format xlsx with sheets of typed rows (strings, numbers, booleans, null, or a formula object for totals). Plain strings starting with "=" stay text, so untrusted data cannot become a formula.
   - Slides: `export_document` format pptx with slides of title plus bullets. Keep bullets short; one idea per slide.
   - Word document: `export_document` format docx with title and sections (heading, paragraphs, optional table). Full CJK support.
   - PDF: `export_document` format pdf with the same sections shape. PDF text is WinAnsi-only — CJK characters are replaced and the tool result warns; for CJK use docx or html and say why.
   - Readable report with a chart: `export_document` format html with sections plus a chart (bar or line, labels and series). The file is standalone and prints cleanly.
   - Markdown, CSV or JSON text: build the content (with `run_javascript` for deterministic work) and `write_file` it. CSV for tables opened in a spreadsheet app, JSON for another program.
2. Compute before you export: sorting, sums and aggregates go through `run_javascript` with explicit JSON input, and the verified result feeds the document payload. Never type computed numbers from memory into a document.
3. The export path extension must match the format (for example `reports/q4.xlsx`). After exporting, report the exact workspace path and size from the tool result, plus any warning it returned. The user downloads the file from the workspace editor: binary documents show as not editable there, and the Download button saves the real file.
4. Limitations:
   - Document styling is minimal (headings, tables, bullets, one chart); there is no template or theme support, and no image embedding yet.
   - Editor text files are capped at 2 MiB and binary downloads at 16 MiB. Split larger outputs.
   - Never write credentials or secrets into an output file, and never put a secret in a document title or filename.
