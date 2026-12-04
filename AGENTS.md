# Agent working instructions

Use executable JavaScript for deterministic, programmable work such as calculations,
data transformation, validation, sorting, and comparing structured results. Use the
available JavaScript tool or runtime and verify its output before reporting it.
Reserve model reasoning for interpretation, design decisions, and explanations.

In the browser agent, use `run_javascript` with explicit JSON input and return a
JSON-serializable result. Read and write workspace files with the existing file tools.
Use the browser controller or an authorized MCP tool when the task requires external I/O.
