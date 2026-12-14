# DeckCraft plugin — original editor interface + agent tools, one document

## Provenance, licence, local changes

- Upstream: [storytold/deckcraft](https://github.com/storytold/deckcraft),
  version **0.20.0**, upstream commit
  `720c81d951b5e74f4c3d547334a27fc89d952405` (2026-12-11), dual-licensed
  **MIT OR Apache-2.0**, early alpha. It is a clean-room, pure-Rust
  presentation editor (egui/eframe on wgpu; the web build is
  `apps/deckcraft-web`). The manifest version comes from the wasm module's
  MCP `serverInfo`.
- This example does **not** vendor upstream source. It builds from a local
  fork checkout (default `~/workspace/deckcraft-fork`, `--fork` to
  override) that is **not pushed upstream**; no upstream issues/PRs were
  filed for it. Fork local commit: `2a6854c` (on top of the upstream
  commit above; verify with `git -C ~/workspace/deckcraft-fork log`).
  Local changes, item by item:
  - `crates/engine/src/cmd/file.rs`: new `file.exportBytes` command —
    `file.export` for hosts that move files as bytes instead of paths.
    The single-file byte production (png/jpeg one slide, pdf, gif,
    pptx/deckcraft/outline/txt/rtf, with the same format/option handling)
    is extracted into `export_one_bytes`, shared by the path and bytes
    forms so both export identical bytes; `all: true` (several slide
    images) is refused in the bytes form. Reason: the browser has no path
    to write to, and the agent must never name one.
  - `crates/mcp/src/tools.rs`: three bytes tools beside the path tools —
    `open_presentation_bytes {name, dataBase64}` (over the existing
    `file.openBytes`), `export_bytes {name, format?, slide?, scale?, …}`
    (over `file.exportBytes`, returning `{name, format, dataBase64,
    byteLength}`), `insert_picture_bytes {name, dataBase64, x?, y?, w?,
    h?}`. Reason: file exchange composites need a base64 surface; the
    desktop path tools stay for the CLI/headless server with its agent
    folders.
  - `crates/mcp/src/server.rs` + `lib.rs`: `server_info()` / `catalog()`
    (`{serverInfo, tools}`, no session access) exported for the
    synchronous `mcp_catalog` wasm export, and `Server::set_initialized`
    so a host building a fresh server per editor frame keeps the MCP
    lifecycle flag; `Server<'a>` takes a borrowed backend so the live
    editor can be lent to it for one frame. Reason: hidden validation frames may never run an
    editor frame, so startup must not wait on `initialize`.
  - `apps/deckcraft-web/src/mcp.rs` (new): the MCP server in the live
    editor. `mcp_call(message) -> Promise` queues the JSON-RPC message;
    the editor's next frame drains the queue and runs it through
    `deckcraft_mcp::Server` on a `LiveBackend` that answers
    control-channel methods with the app's own method table
    (`deckcraft_ui_egui::control::handle`) against the live `SlideApp` —
    the same document the panel shows. `mcp_catalog()` is synchronous;
    `mcp_reset()` queues closing every presentation. A pure, unit-tested
    gate refuses ambient-filesystem access before it reaches the app:
    path methods (`app.open/save/export/quit`, `ui.screenshot`,
    `ui.accessTree`, `ui.drop`, `ui.dialog.*`), path commands
    (`file.open/adopt/save/saveAs/saveTemplate/export/revert`,
    `file.recovery.*`, every file-picker/save/export dialog command),
    `ui.render` with a `path`, and the `path` form of path-or-data
    commands (`insert.picture/audio/video`, `picture.change`,
    `smartArt.picture`, `design.browseTheme`, `review.compare`,
    `slide.reuse*`, `transition.sound`, photo-album items) — base64
    `data` stays allowed. `agent_folders` answers null folders with a
    bytes note. Deferred replies the synchronous backend cannot wait for
    (screenshot/access-tree/dialog-confirm) are refused with a pointer to
    `render_slide`; queued synthetic input answers `{queued: true}`.
  - `apps/deckcraft-web` wiring: depends on `deckcraft-mcp`; the shell
    drains the MCP queue at the start of each logic pass, before the
    app's own logic, so agent edits land in the same frame's UI;
    `__deckcraftForceWebGL` shell global forces the WebGL2 backend like
    `?webgl` (the plugin sandbox mount drops the view query).
  - `apps/deckcraft-agent-wasm` (new, not shipped): standalone headless
    MCP host (`mcp_call`/`mcp_catalog`/`mcp_reset` over a headless
    session) so the adapter tests can drive the dispatch chain in Node,
    where the editor module has no frame to drain its queue.
  - `Cargo.toml`: `[profile.wasm-release]` (opt-level `z`, dependencies
    `s`, thin LTO, strip debuginfo, mirroring PhotoCraft's). Reason: the
    opt-level 3 release module is ~149 MB and wasm-bindgen runs out of
    memory processing it in a small VM; the size-optimized profile is
    also what a browser package wants. The build script additionally
    strips the wasm name section before wasm-bindgen.
  - Tests: MCP bytes round-trip (`crates/mcp/src/tests.rs`), gate unit
    tests (`apps/deckcraft-web/src/mcp.rs`).
- This directory holds only the standard installable plugin shape:
  `manifest.json`, `deckcraft-plugin-0.20.0.tar.gz`, and this README.
  The manifest references the archive by relative URL
  (`workspaceArchives`, SHA-256 pinned); the archive (16,664,287 bytes,
  SHA-256
  `f0525b382385f722df5c61c30623a200b4f05861f07f5671c5b301c17c2eff07`)
  is committed next to the manifest at the fixed repo path
  `examples/deckcraft/deckcraft-plugin-0.20.0.tar.gz`, so the host
  downloads it from the same directory as the manifest — see Install
  below. The development source
  (`config.json`, shell, build script, tests) lives in
  `tools/mcp-adapter/apps/deckcraft/` and is wasm-agent-side code under
  this repo's licence; the archive contains the fork-built wasm, so
  redistributing it means redistributing DeckCraft under MIT OR
  Apache-2.0 with its notices.

DeckCraft's desktop automation is an MCP server over stdio
(`deckcraft-cli mcp`): tools (`new_presentation`, `add_slide`,
`add_text_box`, `inspect_slide`, `render_slide`, …) over the full engine
command registry, driving the open window or a headless session.

This plugin packages the DeckCraft web editor itself
(`apps/deckcraft-web` in a DeckCraft checkout carrying the live-editor MCP
dispatch) as a v2 workspace plugin. The panel is the original egui editor —
ribbon, slide sorter, canvas, notes, mouse-operable — and the agent calls
semantic tools directly against the same session, so agent edits appear in
the editor immediately and manual edits are visible to the next agent
inspect/render. No second document model. The manifest also declares
`canvas: true` with `canvasSelector: "#deckcraft_canvas"`, so the agent
additionally gets `canvas_snapshot` / `canvas_click` / `canvas_drag` /
`canvas_scroll` / `canvas_type` against the same editor surface — the
screen-operation mode, alongside the semantic tools:

- `js_new_presentation`, `js_add_slide`, `js_add_text_box`, `js_add_shape`,
  `js_inspect_document`, `js_inspect_slide`, `js_render_slide`,
  `js_list_commands`, `js_run_command`, `js_batch` (16 tools total, the
  host limit; every input property is required — pass `0` / `""` / slide
  `-1` for defaults, since the host schema language has no free-form
  object or optional-null type; engine params and generic results cross
  as JSON strings)
- `js_open_file` / `js_export_file` — file-exchange
  composites over `open_presentation_bytes` / `export_bytes`
  (`wasm_ui_plugin__send_file` first, `receive_file` after export; export
  format comes from the file name: pptx, deckcraft, png, jpeg, pdf, gif,
  outline, txt, rtf)
- `js_mcp_call` — the raw MCP JSON-RPC surface (`initialize`, `tools/list`,
  `tools/call`, `resources/read` for `deckcraft://document` and
  `deckcraft://commands`), reaching the MCP tools without a named slot
  (`go_to_slide`, `set_text`, `insert_table`, `insert_chart`,
  `insert_picture_bytes`, `pointer`, `key`, `type_text`, …)
- `js_reset` closes every presentation in the live editor.
- The path tools (`open_presentation`, `save_presentation`, `export`,
  `screenshot`, `call_app`, `agent_folders`) have no named slot, and the
  live backend refuses path-based access even through `js_mcp_call` /
  `js_run_command` / `js_batch`: files move as bytes only, the agent
  cannot read or write an arbitrary path.

How it works: JavaScript queues each MCP message into the wasm module; the
editor's next frame runs it against the live `SlideApp` (gated as above)
and resolves the promise. Adapter startup reads the synchronous
`mcp_catalog()` export for the drift check — the host validates the plugin
in a hidden frame where the editor may not run frames — and `initialize`
runs lazily before the first tool call. The editor is forced to its WebGL2
backend in the plugin shell, so it also runs where WebGPU is unavailable.
`js_render_slide` renders through the CPU slide renderer and returns an
image content block for the model (base64 never enters the text history);
older tool images are pruned, keeping the newest two. An unfiltered
`js_list_commands` is summarized by the adapter to a count/group/sample
shape — always pass `filter` for full entries. Commands run to completion
in the frame that takes them, so there are no progress notifications or
cancellation. The session lives in the plugin frame: closing the panel
ends it, and exported files are the persistence path. Because the plugin
declares file exchange, background (tab-closed) execution is refused at
schedule time by the host, like other file-exchange plugins. The editor's
own Save/Export download and file picker are constrained by the plugin
sandbox; use the file-exchange tools to move files between the workspace
and the deck. The shell methods live on `globalThis.deckcraftAgent`;
`window.deckcraft` remains DeckCraft's own page command API.

## The adapter is generated from MCP tools/list

There is no hand-maintained mirror of the MCP surface.
`tools/mcp-adapter/apps/deckcraft/config.json` is
the whole per-app decision: tool priority for the 16-tool budget, the
path tools excluded from named slots, `export_bytes` declared as a
file-out composite, and two description notes. The generic adapter
(`tools/mcp-adapter/`) derives the rest from the catalog inside the
exact wasm being shipped (`autoSpec`): sentinels, JSON-string arguments,
the `open_presentation_bytes` file-in composite (auto-detected
`*_bytes` + required `dataBase64` + `name`), preview shape for
`render_slide`, description truncation. Drift between the config's
priority/exclude names and `tools/list` fails the build instead of
shipping a silently wrong manifest. MCP tools without a named slot stay
reachable through `js_mcp_call` and as unadvertised shell methods.

Sizes (this build, wasm-release profile, name section stripped):
`deckcraft_web_bg.wasm` 52,100,755 bytes (gzip 16,595,215), package
assets 52,328,732 bytes total, MCP catalog 29 tools, 16 named tools,
command registry 333 commands in the headless test host (389 in the live editor, which adds UI commands). The headless test host wasm is
17,172,068 bytes (not shipped).

## Install

Standard plugin import: Settings → WASM Plugin → import by manifest URL:

```text
https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/deckcraft/manifest.json
```

The host downloads `manifest.json`, resolves the archive URL relative to
it (the archive sits next to the manifest in the repo at
`examples/deckcraft/deckcraft-plugin-0.20.0.tar.gz`, so on `main` it is
fetched from `https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/deckcraft/deckcraft-plugin-0.20.0.tar.gz`),
verifies the pinned SHA-256, and installs. No release hosting involved —
the repo path is the fixed asset path.

Before the PR that added this example is merged, the same shape works
from the PR branch for preview installs:

```text
https://raw.githubusercontent.com/cw20081/wasm-agent/feature/background-tickets-security/examples/deckcraft/manifest.json
```

## Developer rebuild

Development source: `tools/mcp-adapter/apps/deckcraft/` (`config.json`,
shell, build script, tests); the generic adapter is `tools/mcp-adapter/`.

```sh
node tools/mcp-adapter/apps/deckcraft/build-plugin.mjs --fork ~/workspace/deckcraft-fork
# cargo build -p deckcraft-web (wasm32) + wasm-bindgen into .pkg/,
# headless test host into .test-pkg/, then the generic builder writes
# $TMPDIR/wasm-agent-plugins/deckcraft/{manifest.json,
#   deckcraft-plugin-<version>.tar.gz,index.html,adapter.js,pkg/*}
# (manifest version comes from MCP serverInfo; --out to override)
node tools/mcp-adapter/apps/deckcraft/build-plugin.mjs --skip-build
node tools/mcp-adapter/apps/deckcraft/adapter.test.mjs
# catalog, surface, live dispatch chain
```

To try a self-built package, serve the output directory (manifest +
archive together) over https and import that manifest URL from
Settings → WASM Plugin, then e.g.:

```text
js_new_presentation {theme: "Harbor", blank: false}
js_add_slide {layout: "titleAndContent", title: "Plan", body: "one\ntwo"}
js_add_text_box {x: 60, y: 420, w: 420, h: 0, text: "hello", size: 0, color: "", align: ""}
js_inspect_slide {index: -1}
js_render_slide {slide: -1, scale: 1, edit: false}
js_export_file {name: "plan.pptx", format: "", slide: -1, scale: 0, …}  → receive_file to the workspace
```

## Limits

- No ambient filesystem: path open/save/export, file pickers, recovery
  files and dialog confirmation are refused by the live backend gate
  (see above); `screenshot` / `ui.accessTree` need deferred replies and
  are refused — use `js_render_slide` or `canvas_snapshot`.
- `insert_picture_bytes` has no named slot (16-tool budget), so inserting
  a workspace image file has no file-exchange composite yet; it is
  reachable via `js_mcp_call` with inline base64, and the user can drag
  files onto the editor. Swapping a named slot is a `config.json`
  priority decision (`tools/mcp-adapter/apps/deckcraft/config.json`).
- Export is one file per call (`all: true` multi-image export is
  refused); export slides individually or use pdf/gif for the deck.
- Preferences are not persisted (sandbox opaque origin); closing the
  panel ends the session. The editor starts with the sample deck, like
  upstream web; `js_reset` / `js_new_presentation` start clean.
- Queued synthetic input (`pointer`/`key` via `js_mcp_call`, modal-dialog
  keys) answers `{queued: true}` and lands over the next frames; inspect
  afterwards instead of trusting an immediate result.
- File-exchange plugins cannot run tab-closed in the background (host
  rule), and the wasm is large: cross-origin asset download goes through
  the extension transport, same-origin serving is the tested shape for
  PhotoCraft-sized packages.
