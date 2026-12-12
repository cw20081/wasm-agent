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
  files between the workspace and the engine.

The panel is only a status line and the last preview; the document session
persists in the wasm module for the life of the plugin frame. Rendering is
the CPU compositor (no GPU). Commands run to completion on the calling
thread, so there are no progress notifications or cancellation. Because the
plugin declares file exchange, background (tab-closed) execution is refused
at schedule time by the host, like other file-exchange plugins.

## The adapter is generated from MCP tools/list

There is no hand-maintained mirror of the MCP surface. The single source of
truth is the catalog inside the wasm module; `web/adapter.mjs` holds only
the adapter *decisions* (`ADAPTER_SPEC`) plus the generator and the generic
runtime dispatch:

- **direct** tools (`js_doc_new`, `js_command_run`, …): description and
  inputSchema are generated from the MCP tool's `tools/list` entry,
  converted to the host schema language — every property required, `0` /
  `""` / `-1` sentinels for MCP-optional arguments, free-form object/array
  arguments as JSON strings (`params` → `paramsJson`, `steps` →
  `stepsJson`), generic results as `{resultJson}`.
- **composite** file tools (`js_doc_open_file`, `js_doc_place_file`,
  `js_doc_export_file`): arguments still generated from the underlying MCP
  byte tool, with `dataBase64` injected from (or stored into) the
  file-exchange store instead of crossing the bridge.
- **adapter-owned** tools (`js_mcp_call`, `js_reset`, `js_file_put`,
  `js_file_get`): no MCP counterpart; declared in the spec as such.

At build time `build-plugin.mjs` loads the exact wasm being shipped in
Node, calls `initialize` + `tools/list`, and generates the manifest tools,
`workspaceMethods`, and the shell dispatch table (`dist/adapter.js` =
`web/adapter.mjs` + the generated `ADAPTER_TABLE`). `web/index.html` is a
generic shell: `createAdapter()` builds every `globalThis.photocraft`
method from that table (positional → named arguments, sentinel stripping,
JSON-string parsing, file composites, preview/status callbacks). At
startup it also re-checks the table against the live `tools/list`, so a
swapped wasm fails loudly instead of dispatching wrong.

Drift is a build failure, never a silent bad manifest. The build stops
(nonzero exit, manifest not written) when an MCP tool the spec references
is renamed or gone, a property is added/removed/retyped, required-ness
flips, a generated description exceeds the host's 300-char limit, or a new
MCP tool appears that the spec neither exposes nor lists as unexposed.
Updating the surface means editing `ADAPTER_SPEC` deliberately.

### The 16-tool budget

The host registers at most 16 tools per plugin, and the MCP catalog has 14
tools — but 4 slots go to adapter-owned tools (`js_mcp_call`, `js_reset`,
`js_file_put`, `js_file_get`) and the 3 file composites are worth more
than their inline-base64 twins, so 5 MCP tools get no named `js_*` tool
and are reached through `js_mcp_call` (they also exist as unadvertised
shell methods for direct bridge callers):

- `doc_open_bytes` / `doc_place_bytes` / `doc_export_bytes` — inline-base64
  twins of the file composites; real files move via file exchange.
- `jobs_list` / `jobs_cancel` — wasm commands run synchronously to
  completion, so there are no background jobs to list or cancel.

Two MCP arguments are likewise omitted from the named tools (still
reachable via `js_mcp_call`): `command_run.wait` (nothing to wait for) and
`doc_place_bytes.center` (array argument; the composite keeps the frozen
schema). Each omission is declared with its reason in `ADAPTER_SPEC`, and
the generator fails if the underlying property changes shape.

## Build

```sh
node examples/photocraft/build-plugin.mjs --fork ~/workspace/photocraft-fork
# writes examples/photocraft/dist/{index.html,adapter.js,pkg/*,manifest.json}
# (manifest version comes from MCP initialize serverInfo)
node examples/photocraft/build-plugin.mjs --skip-build   # reuse dist/pkg, regenerate adapter+manifest
node examples/photocraft/adapter.test.mjs                # catalog, drift, manifest, live dispatch chain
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
