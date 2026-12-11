---
name: file-output
description: Produce Markdown, CSV or JSON text files in the workspace and hand them to the user through the editor download flow.
---

Use this skill whenever the user asks for a file, a report, a table or a spreadsheet-like output. The agent can only write text files — there is no PDF or spreadsheet generator and no binary-write tool. Say that up front when the user asks for PDF or Excel.

1. Choose the format by what the user will do with it:
   - Markdown (`.md`) for readable reports, notes and checklists.
   - CSV (`.csv`) for tables the user will open in a spreadsheet app. One header row, comma-separated, quote fields that contain commas or quotes.
   - JSON (`.json`) for structured data another program will read.
2. Build the content with `run_javascript` when it needs deterministic work — sorting rows, summing numbers, formatting dates, converting a list to CSV. Pass explicit JSON input, return a JSON-serializable result, and verify the output before writing it.
3. Write the file with `write_file` (workspace-relative path, for example `report.md` or `data/prices.csv`). Parent directories are created. Read it back with `read_file` to confirm what was actually written.
4. Tell the user the exact workspace path and how to get the file: open it in the built-in editor and use the Download button (the editor's download action saves the open file to the user's device). For a whole workspace, use the backup export (Settings → backup, an encrypted JSON of the workspace) — that is a backup, not a single-file download.
5. Limitations:
   - Text only: no PDF, no `.xlsx`, no images, no binary files. A CSV opened in a spreadsheet app is the closest available equivalent of a spreadsheet.
   - Editor files are capped at 2 MiB (`ui.editor.too_large`). Split larger outputs into several files.
   - Never write credentials or secrets into an output file.
