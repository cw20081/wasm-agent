# Generic MCP adapter — any MCP wasm module → typed js_* plugin tools

One adapter for every app that exposes an MCP tool surface inside a wasm
module. The agent gets named, typed `js_*` tools generated from the
module's own `tools/list`; nobody hand-mirrors schemas, and the host needs
no per-app changes. PhotoCraft is the pinned-spec instance
(`examples/photocraft/`); `demo-notes/` is a second, unrelated MCP wasm
module integrated with zero hand-written spec.

## What a module must export (the whole contract)

From its wasm-bindgen glue (`--target web`):

- `mcp_call(jsonRpcString) -> replyString` — sync or Promise. Handles
  `initialize`, `tools/list`, `tools/call` (and ideally `resources/*`).
  For a UI app this queues the message for the editor's next frame and
  resolves after dispatch against the live session, so agent edits and
  manual edits share one document (PhotoCraft's fork does exactly this).
- `mcp_catalog() -> JSON string` `{serverInfo, tools}` — synchronous, no
  session access. Used at build time to generate the manifest and at
  startup for the drift check (a hidden validation frame may never run an
  editor frame, so startup must not wait on `initialize`). Optional: the
  builder falls back to `initialize` + `tools/list` over `mcp_call`.
- `mcp_reset()` — optional; backs `js_reset`.

That is the per-app Rust glue. Everything else is generated.

## Integrating a new app

1. Build the app's web wasm package (wasm-bindgen `--target web` output:
   glue JS + `_bg.wasm`, plus any snippets).
2. Write a small `config.json` (see `demo-notes/config.json` — 8 lines):
   `id` (host rule: `/^[a-z][a-z0-9_]*$/`, ≤24 chars, no `__`), `name`,
   `namespace` (shell global), `pkgDir`, and spec options below.
   `canvas: true` + `canvasSelector` additionally exposes the host's
   `canvas_snapshot` / `canvas_click` / `canvas_drag` / `canvas_scroll` /
   `canvas_type` UI-operation tools against the editor surface.
3. Provide a shell `index.html`, or omit it and let the builder generate
   one (`shell.canvasId` for egui-style canvas apps, `shell.preInit` for
   flags the app reads before init, e.g. forcing WebGL2). A hand shell
   only loads the glue, calls `createAdapter({table: ADAPTER_TABLE,
   mcpCall, mcpReset, mcpCatalog})` and assigns the methods to
   `globalThis[namespace]`.
4. `node examples/mcp-adapter/build-plugin.mjs --config config.json`
   `[--out DIR] [--asset-base URL]` — reads the catalog from the exact
   wasm being shipped, generates manifest tools / `workspaceMethods` /
   dispatch table, SHA-256-pins assets (embedded base64 for tiny packages — the host caps
   inline assets at 65536 base64 chars — or URLs with `--asset-base`
   pointing at where `dist/` is served; real editor wasm needs the latter).
5. Install `dist/manifest.json` from Settings → WASM Plugin (or
   `wasm_ui_plugin__install`).

## How the named surface is derived (`autoSpec`)

Host limits: ≤16 tools, tool names are identifiers of ≤24 chars (`js_`
prefix included — long MCP names need a short alias via
`spec.toolNames` or a file tool's `tool`), descriptions ≤300 chars, closed input schemas
with every property required, no free-form object type.

- Reserved slots first: `js_mcp_call`, `js_reset`, and (with file
  exchange) `js_file_put` / `js_file_get`. MCP tools fill the remaining
  budget in `spec.priority` order, then catalog order; the rest stay
  reachable via `js_mcp_call` and as unadvertised shell methods.
  `spec.exclude` keeps a tool out of the named surface deliberately.
- Arguments: required first, then optional. MCP-optional arguments cross
  with sentinels (`""` strings, `0` numbers, `-1` for `index`/`slide`/
  `page`-like names where 0 is a real value, `false` booleans);
  object/array arguments cross as JSON strings (`params` → `paramsJson`,
  `""` = `{}`/`[]` when optional); `oneOf`/untyped arguments cross as a
  string that is JSON-parsed when possible. Generic results cross the
  bridge as `{resultJson}` and the host unwraps them, so the model reads
  the JSON once. Image content crosses as `{pngBase64, byteLength, note}`
  (tools matching `/preview|render|screenshot/`, or `spec.previewTools`)
  and the host lifts it into an image content block — base64 never enters
  the text history (a 640px preview as text measured ~32k tokens, resent
  every round; as an image block it is a few hundred vision tokens). The
  host does the same for any plugin/MCP result carrying named image
  fields or MCP image content, and omits other long base64 payloads with
  a size note (files belong in the file exchange). Older tool images are
  pruned from inference history, keeping the newest two.
- Descriptions come from `tools/list`, truncated to the host limit.
- Registry-style list results (arrays of >120 `{id, …}` entries, e.g. an
  unfiltered `command_list` with ~960 commands / 362k chars) are
  summarized to `{count, truncated, groups, sampleIds}`; a filtered or
  by-id query still returns full entries.
- File composites: a `*_bytes` tool with a required base64 argument and a
  `name` argument is auto-detected and becomes `js_*_file`, bytes moving
  through the file-exchange store (`send_file` first). Export-style tools
  cannot be detected from the schema (the base64 is in the result), so
  declare them: `"spec": {"fileTools": {"doc_export_bytes": {"mode": "out"}}}`.
- Argument order follows the catalog schema; servers built on serde_json
  without `preserve_order` emit properties alphabetically. Agents call by
  name so this is cosmetic, but `spec.argOrder` can pin a friendlier
  order per tool.

## Explicit spec mode (pinning, like PhotoCraft)

When an app wants exact control — which tools get slots, sentinel choices
(`index -1` vs `0`), omission reasons, frozen names/schemas — it writes a
spec module (see `examples/photocraft/web/adapter.mjs`, now only the
decisions) and points `spec: {"mode": "module", "path": ...}` at it, or
calls `generateAdapter(tools, spec)` directly. Drift vs `tools/list`
(renamed/removed tool, property added/removed/retyped, required-ness
flip, new tool unaccounted, over-long description) then fails the build
with named problems instead of shipping a silently wrong manifest.

## Tests

```sh
# demo-notes (second module) build:
cd examples/mcp-adapter/demo-notes
cargo build --release --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir pkg \
  target/wasm32-unknown-unknown/release/notes_mcp_wasm.wasm
cd ../../..
node examples/mcp-adapter/build-plugin.mjs \
  --config examples/mcp-adapter/demo-notes/config.json
node examples/mcp-adapter/adapter.test.mjs   # synthetic 24-tool shape,
                                             # demo-notes live chain,
                                             # PhotoCraft catalog via autoSpec
node examples/photocraft/adapter.test.mjs    # frozen 16 tools, drift, chain
```

`dist/`, `pkg/` and `target/` are build output, not committed.
