# PhotoCraft plugin — headless engine over MCP, in wasm

PhotoCraft's desktop automation is an MCP server over stdio
(`photocraft-cli mcp --headless`): an in-process, UI-free engine session
driven by tools (`doc_new`, `command_list`, `command_run`, `doc_inspect`,
`render_preview`, …) over the full engine command registry. A browser cannot
listen on stdio, but the session itself is synchronous Rust, so it compiles
to wasm unchanged and the transport becomes a function call:
`mcp_call(jsonRpcMessage) -> jsonRpcReply`.

This example packages that module (`apps/photocraft-agent-wasm` in a
PhotoCraft checkout carrying the wasm host) as a v2 workspace plugin. The
agent calls semantic tools directly — no canvas clicking:

- `js_doc_new`, `js_doc_open_file`, `js_doc_place_file`, `js_doc_inspect`,
  `js_render_preview`, `js_doc_export_file`, `js_doc_select`, `js_doc_close`,
  `js_session_list`, `js_reset` (16 tools, the host limit; every input
  property is required — pass `0` / `""` / index `-1` for defaults, since
  the host schema language has no free-form object or optional-null type,
  engine params and generic results cross as JSON strings)
- `js_command_list` / `js_command_run` / `js_command_batch` — the whole
  engine command registry (layers, paint, selections, adjustments, filters,
  text, vector, …), with ambient-filesystem commands filtered out exactly as
  the stdio MCP server filters them
- `js_mcp_call` — the raw MCP JSON-RPC surface (`initialize`, `tools/list`,
  `tools/call`, `resources/read` for `photocraft://document` and
  `photocraft://commands`)
- File exchange (`wasm_ui_plugin__send_file` / `receive_file`) moves real
  files between the workspace and the engine; `js_doc_open_bytes` /
  `js_doc_export_bytes` are the inline-base64 variants.

The panel is only a status line and the last preview; the document session
persists in the wasm module for the life of the plugin frame. Rendering is
the CPU compositor (no GPU). Commands run to completion on the calling
thread, so there are no progress notifications or cancellation. Because the
plugin declares file exchange, background (tab-closed) execution is refused
at schedule time by the host, like other file-exchange plugins.

## Build

```sh
node examples/photocraft/build-plugin.mjs --fork ~/workspace/photocraft-fork
# writes examples/photocraft/dist/{index.html,pkg/*,manifest.json}
```

Without `--asset-base`, assets are embedded base64 in the manifest. For a
hosted package, serve `dist/` and pass `--asset-base https://…/photocraft/`
so the manifest references the files by URL with pinned SHA-256.

Install `dist/manifest.json` from Settings → WASM Plugin (or
`wasm_ui_plugin__install` with its workspace path), then e.g.:

```text
js_doc_new {width: 640, height: 480, background: "white", name: "Poster", mode: "", depth: 0}
js_command_run {id: "layer.new.layer", paramsJson: "{\"name\":\"Ink\"}"}
js_command_run {id: "paint.stroke", paramsJson: "{\"points\":[[40,40,1],[600,420,1]],\"size\":24,\"color\":\"#cc2222\"}"}
js_render_preview {max_side: 640, index: -1}
js_doc_export_file {name: "poster.png", format: "", index: -1}   → receive_file to the workspace
```
