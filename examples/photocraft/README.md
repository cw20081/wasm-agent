# PhotoCraft plugin — original editor interface + agent tools, one document

## Provenance, licence, local changes

- Upstream: [storytold/photocraft](https://github.com/storytold/photocraft),
  version **0.24.6** (the manifest version comes from the wasm module's MCP
  `serverInfo`), dual-licensed **MIT OR Apache-2.0**, early alpha. It is a
  clean-room, pure-Rust Photoshop-style editor (egui/eframe on wgpu; the
  web build is `apps/photocraft-web`).
- This example does **not** vendor upstream source. It builds from a local
  fork checkout (default `~/workspace/photocraft-fork`, `--fork` to
  override) that is **not pushed upstream**; no upstream issues/PRs were
  filed for it. The fork's local commits (recorded 2026-12-12; verify with
  `git -C ~/workspace/photocraft-fork log` — hashes here are as recorded
  then, and the exact upstream base commit beyond the recorded `9fd1532`
  prefix is not re-verified in this repo):
  - based on upstream `9fd1532`, first local commit `e10d400` (MCP dispatch
    in wasm), later local commit `94e67d0` (live-editor integration);
  - `crates/automation/src/mcp_dispatch.rs` (new): MCP dispatch core;
    `Agent::handle_with_session` swaps the live editor session in, applies
    the desktop authorization gate, restores panic-safely;
    `reset_session` closes documents, keeps prefs/presets;
  - `crates/automation/src/headless.rs`: `reset_documents()`;
    `crates/automation/Cargo.toml`: `base64` no longer native-only;
  - `apps/photocraft-agent-wasm`: slimmed to a standalone wrapper (Node
    adapter tests / headless use; not shipped in the package);
  - `apps/photocraft-web`: depends on automation; agent message queue with
    `mcp_call` / `mcp_reset` / `mcp_catalog` exports, frame drain,
    `automation_authorize` gate, global flag forcing WebGL2/CPU.
- This directory holds only the standard installable plugin shape:
  `manifest.json`, `photocraft-plugin-0.24.6.tar.gz`, and this README.
  The manifest references the archive by relative URL
  (`workspaceArchives`, SHA-256 pinned); the archive (32,952,257 bytes,
  SHA-256
  `0074d933ff268affac3380d61d5abf58dbd1fb3cc84834de0a172c6fdf2f0aec`)
  is committed next to the manifest at the fixed repo path
  `examples/photocraft/photocraft-plugin-0.24.6.tar.gz`, so the host
  downloads it from the same directory as the manifest — see Install
  below. The development source
  (adapter spec, shell, build script, tests) lives in
  `tools/mcp-adapter/apps/photocraft/` and is wasm-agent-side code under
  this repo's licence; the archive contains the fork-built wasm, so
  redistributing it means redistributing PhotoCraft under MIT OR
  Apache-2.0 with its notices.

PhotoCraft's desktop automation is an MCP server over stdio
(`photocraft-cli mcp --headless`): an in-process engine session driven by
tools (`doc_new`, `command_list`, `command_run`, `doc_inspect`,
`render_preview`, …) over the full engine command registry.

This plugin packages the PhotoCraft web editor itself
(`apps/photocraft-web` in a PhotoCraft checkout carrying the live-editor MCP
dispatch) as a v2 workspace plugin. The panel is the original egui editor —
menus, toolbar, layers, canvas, mouse-operable — and the agent calls
semantic tools directly against the same engine session, so agent edits
appear in the editor immediately and manual edits are visible to the next
agent inspect/preview. No second document model. The manifest also
declares `canvas: true` with `canvasSelector: "#photocraft_canvas"`, so the
agent additionally gets `canvas_snapshot` / `canvas_click` / `canvas_drag` /
`canvas_scroll` / `canvas_type` against the same editor surface — the
screen-operation mode, alongside the semantic tools:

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

How it works: JavaScript queues each MCP message into the wasm module; the
editor's next frame runs it against the live `PhotocraftApp` session (gated
by the desktop automation policy, so ambient-filesystem commands stay
refused) and resolves the promise. The editor is forced to its WebGL2
backend in the plugin shell, so it also runs where WebGPU is unavailable.
`js_render_preview` still renders through the CPU compositor for the agent.
The host converts the preview into an **image content block** for the
model (the bridge shape stays `{pngBase64, byteLength, note}`; base64
never enters the text history, where a 640px preview measured ~32k
tokens resent every round). Older tool images are pruned from inference
history, keeping the newest two. An unfiltered `js_command_list`
(~960 commands) is summarized by the adapter to a count/group/sample
shape — always pass `filter` or `id` for full entries.
Commands run to completion in the frame that takes them, so there are no
progress notifications or cancellation. The document session lives in the
plugin frame: closing the panel ends it, and exported files are the
persistence path. Because the plugin declares file exchange, background
(tab-closed) execution is refused at schedule time by the host, like other
file-exchange plugins. The editor's own Save/Export download and file picker
are constrained by the plugin sandbox; use the file-exchange tools to move
files between the workspace and the document.

## The adapter is generated from MCP tools/list

There is no hand-maintained mirror of the MCP surface. The single source of
truth is the catalog inside the wasm module;
`tools/mcp-adapter/apps/photocraft/web/adapter.mjs` holds only
the adapter *decisions* (`ADAPTER_SPEC`). The generator, drift checks and
runtime dispatch are the generic MCP adapter in `tools/mcp-adapter/`
(shipped in the package as `adapter-core.js`), shared by any MCP wasm
module — a new app normally needs only a small config there (`autoSpec`
derives the surface from `tools/list`); PhotoCraft pins an explicit spec
for its frozen 16-tool surface:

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
Node, reads its MCP catalog export, and generates the manifest tools,
`workspaceMethods`, and the shell dispatch table (the package's
`adapter.js` = `web/adapter.mjs` + the generated `ADAPTER_TABLE`).
`web/index.html` is the
original editor page plus adapter wiring: `createAdapter()` builds every
`globalThis.photocraft` method from that table (positional → named
arguments, sentinel stripping, JSON-string parsing, file composites). At
startup it also re-checks the table against the live `tools/list`, so a
swapped wasm fails loudly instead of dispatching wrong. The build also
compiles the standalone headless host of the same dispatch core into
`tools/mcp-adapter/apps/photocraft/.test-pkg/` for the Node adapter
tests; it is not part of the package.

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

## Install

Standard plugin import: Settings → WASM Plugin → import by manifest URL:

```text
https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/manifest.json
```

The host downloads `manifest.json`, resolves the archive URL relative to
it (the archive sits next to the manifest in the repo at
`examples/photocraft/photocraft-plugin-0.24.6.tar.gz`, so on `main` it is
fetched from `https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/photocraft-plugin-0.24.6.tar.gz`),
verifies the pinned SHA-256, and installs. No release hosting involved —
the repo path is the fixed asset path.

Before the PR that added this example is merged, the same shape works
from the PR branch for preview installs:

```text
https://raw.githubusercontent.com/cw20081/wasm-agent/feature/background-tickets-security/examples/photocraft/manifest.json
```

## Developer rebuild

Development source: `tools/mcp-adapter/apps/photocraft/` (build script,
adapter spec, shell, tests); the generic adapter is `tools/mcp-adapter/`.

```sh
node tools/mcp-adapter/apps/photocraft/build-plugin.mjs --fork ~/workspace/photocraft-fork
# writes $TMPDIR/wasm-agent-plugins/photocraft/{manifest.json,
#   photocraft-plugin-<version>.tar.gz,index.html,adapter.js,pkg/*}
# (manifest version comes from MCP initialize serverInfo; --out to override)
node tools/mcp-adapter/apps/photocraft/build-plugin.mjs --skip-build
# reuse the built pkg, regenerate adapter + manifest + archive
node tools/mcp-adapter/apps/photocraft/adapter.test.mjs
# catalog, drift, manifest, live dispatch chain
```

To try a self-built package, serve the output directory (manifest +
archive together) over https and import that manifest URL from
Settings → WASM Plugin, then e.g.:

```text
js_doc_new {width: 640, height: 480, background: "white", name: "Poster", mode: "", depth: 0}
js_command_run {id: "layer.new.layer", paramsJson: "{\"name\":\"Ink\"}"}
js_command_run {id: "paint.stroke", paramsJson: "{\"points\":[[40,40,1],[600,420,1]],\"size\":24,\"color\":\"#cc2222\"}"}
js_render_preview {max_side: 640, index: -1}
js_doc_export_file {name: "poster.png", format: "", index: -1}   → receive_file to the workspace
```
