---
name: data-analysis
description: Analyse CSV/JSON data with deterministic JavaScript statistics, then export an HTML chart report or an xlsx workbook.
---

Use this skill whenever the user asks to analyse data, compute statistics, find trends or outliers, or turn numbers into a chart or spreadsheet. All arithmetic goes through `run_javascript`; the model interprets, it does not calculate.

1. Get the data into the workspace: `read_file` an existing CSV/JSON, or `write_file` data the user pasted. Check the shape first (columns, row count, missing values) and report problems instead of silently dropping rows.
2. Parse and compute in one `run_javascript` call with explicit JSON input: pass the raw text or rows as input, parse CSV inside the code (handle quoted fields), and return JSON with count, sum, mean, median, min, max, standard deviation, and per-group aggregates the question needs. Verify the returned numbers against a spot check (for example the first rows summed by hand) before reporting.
3. For trend or comparison questions, also return chart-ready arrays: labels plus one values array per series, sorted in the order the user cares about.
4. Present the findings in the reply as a small table, then offer a file: `export_document` with format html (title, chart bar or line, sections with the findings and a data table) for a readable report with an inline SVG chart, or format xlsx (sheets with typed rows; use a formula object for totals so the spreadsheet recalculates) for further work in Excel/LibreOffice. Tell the user the exact path; downloads happen in the workspace editor.
5. State assumptions plainly: which rows were excluded and why, how missing values were treated, and that correlation in the data is not causation. If the data is too large for one read, say so and analyse a stated sample or aggregate in chunks.
6. Limitations: no Python/pandas in the browser agent (the unkernel plugin guest is the route for that), charts are bar/line only, and statistics are descriptive — no forecasting model is run.
