// PhotoCraft's adapter *decisions* only. The generator, drift checks and
// runtime dispatch are the generic MCP adapter
// (examples/mcp-adapter/adapter.mjs); this file pins which of PhotoCraft's
// 14 MCP tools get named js_* tools under the host's 16-tool limit,
// argument order, sentinel conventions, file composites, and which tools
// stay behind js_mcp_call and why. A new craft app needs no equivalent of
// this file unless it wants the same pinning: autoSpec() derives a spec
// from tools/list + a small config (see examples/mcp-adapter/README.md).
//
// build-plugin.mjs loads the built wasm in Node, reads its MCP catalog,
// calls generateAdapter() to derive the manifest tools / workspaceMethods /
// dispatch table, and writes dist/adapter.js (this file, import rewritten
// to the shipped adapter-core.js) + the generated ADAPTER_TABLE export.
// web/index.html imports that and createAdapter() builds
// globalThis.photocraft from the table.
//
// Drift is a build failure, not a silent bad manifest: generateAdapter()
// throws AdapterDriftError when an MCP tool the spec references is renamed
// or gone, when a property is added/removed/retyped or its required-ness
// flips, when a new MCP tool appears that the spec neither exposes nor
// lists as unexposed, or when a generated description exceeds the host's
// 300-char limit. Fix by updating ADAPTER_SPEC deliberately.
import {arg, omit, obj, PREVIEW, EXPORT_FILE,
        AdapterDriftError, createAdapter,
        generateAdapter as generateFromSpec} from '../../mcp-adapter/adapter.mjs';

export {AdapterDriftError, createAdapter};

// One MCP argument as exposed on the bridge, in positional order; sentinel
// meanings are documented in examples/mcp-adapter/adapter.mjs. PhotoCraft
// choices worth noting: index arguments use 'omit-negative' (-1 = active
// document, 0 is a real document), sizes use 'omit-falsy', engine params
// cross as JSON strings.
//
// The 16 named tools (host limit), in manifest order. kind:
//   'direct'    generated from the MCP tool of the same name (description
//               from tools/list + note, inputSchema converted)
//   'composite' adapter tool over an MCP byte tool + the file-exchange
//               store; arguments still generated from that MCP tool
//   'adapter'   adapter-owned (raw MCP passthrough, reset, file exchange);
//               schema/description declared here, no MCP counterpart
export const ADAPTER_SPEC = {
  namespace: 'photocraft',
  displayName: 'PhotoCraft',
  tools: [
    {tool: 'js_mcp_call', method: 'mcp_call', kind: 'adapter', action: 'mcp_call',
     description: 'Send one raw MCP JSON-RPC message to the PhotoCraft wasm module and return the reply. The semantic js_* tools wrap this; use it for initialize, tools/list, resources/read and byte-level tools.',
     args: [{name: 'request', type: 'string'}],
     output: obj({response: {type: 'string', maxLength: 4194304}}, ['response'])},
    {tool: 'js_reset', method: 'reset', kind: 'adapter', action: 'reset',
     description: 'Close all PhotoCraft documents in the live editor and start empty; editor preferences and presets survive.',
     args: [],
     output: obj({reset: {type: 'boolean'}}, ['reset'])},
    {tool: 'js_session_list', method: 'session_list', kind: 'direct', mcp: 'session_list',
     note: ' Returns {resultJson}.', args: []},
    {tool: 'js_doc_new', method: 'doc_new', kind: 'direct', mcp: 'doc_new',
     note: ' background is a color like "white", "transparent" or "#3366cc". Pass 0 or "" for defaults. Returns {resultJson}.',
     args: [arg('width', 'integer', 'omit-falsy'), arg('height', 'integer', 'omit-falsy'),
            arg('background', 'string', 'omit-falsy'), arg('name', 'string', 'omit-falsy'),
            arg('mode', 'string', 'omit-falsy'), arg('depth', 'integer', 'omit-falsy')]},
    {tool: 'js_doc_open_file', method: 'doc_open_file', kind: 'composite', mcp: 'doc_open_bytes',
     description: 'Open a document file previously sent with wasm_ui_plugin__send_file (png, jpg, psd, pcraft, … by extension) and make it active. Returns {resultJson}.',
     file: {mode: 'in', inject: 'dataBase64', injectType: 'string', injectRequired: true},
     args: [arg('name', 'string', 'pass', {required: true})]},
    {tool: 'js_doc_place_file', method: 'doc_place_file', kind: 'composite', mcp: 'doc_place_bytes',
     description: 'Place an exchanged image file into the document as a Smart Object layer. index -1 / scale 0 for defaults. Returns {resultJson}.',
     file: {mode: 'in', inject: 'dataBase64', injectType: 'string', injectRequired: true},
     args: [arg('name', 'string', 'pass', {required: true}),
            arg('index', 'integer', 'omit-negative'), arg('scale', 'number', 'omit-falsy'),
            arg('fit', 'boolean')],
     omit: [omit('center', 'array', 'array argument has no host-schema form worth a slot; set it via js_mcp_call doc_place_bytes', {itemsType: 'number'})]},
    {tool: 'js_doc_inspect', method: 'doc_inspect', kind: 'direct', mcp: 'doc_inspect',
     note: ' index -1 is the active document. Returns {resultJson}.',
     args: [arg('index', 'integer', 'omit-negative')]},
    {tool: 'js_render_preview', method: 'render_preview', kind: 'direct', mcp: 'render_preview',
     note: ' max_side 0 / index -1 for defaults. The live editor panel shows the same document; returns {pngBase64, byteLength, note}.',
     output: PREVIEW,
     args: [arg('max_side', 'integer', 'omit-falsy'), arg('index', 'integer', 'omit-negative')]},
    {tool: 'js_doc_export_file', method: 'doc_export_file', kind: 'composite', mcp: 'doc_export_bytes',
     description: 'Encode the document (png, jpg, psd, pcraft, … by name extension) into the file exchange; then wasm_ui_plugin__receive_file writes it to the workspace. format "" / index -1 for defaults.',
     file: {mode: 'out'},
     output: EXPORT_FILE,
     args: [arg('name', 'string', 'pass', {required: true}),
            arg('format', 'string', 'omit-empty'), arg('index', 'integer', 'omit-negative')]},
    {tool: 'js_doc_select', method: 'doc_select', kind: 'direct', mcp: 'doc_select',
     note: ' Returns {resultJson}.',
     args: [arg('index', 'integer', 'pass', {required: true})]},
    {tool: 'js_doc_close', method: 'doc_close', kind: 'direct', mcp: 'doc_close',
     note: ' index -1 closes the active document. Returns {resultJson}.',
     args: [arg('index', 'integer', 'omit-negative')]},
    {tool: 'js_command_list', method: 'command_list', kind: 'direct', mcp: 'command_list',
     note: ' filter/id "" to omit. Returns {resultJson} holding a JSON array.',
     args: [arg('compact', 'boolean'), arg('filter', 'string', 'omit-empty'),
            arg('id', 'string', 'omit-empty'), arg('enabled_only', 'boolean')]},
    {tool: 'js_command_run', method: 'command_run', kind: 'direct', mcp: 'command_run',
     note: ' params crosses as paramsJson, a JSON string ("" = {}), e.g. layer.new.layer {"name":"Ink"}. Returns {resultJson}.',
     args: [arg('id', 'string', 'pass', {required: true}),
            arg('params', 'object', 'json-empty-object')],
     omit: [omit('wait', 'boolean', 'wasm commands run synchronously to completion; nothing to wait for')]},
    {tool: 'js_command_batch', method: 'command_batch', kind: 'direct', mcp: 'command_batch',
     note: ' steps crosses as stepsJson, a JSON array string of {"id":…,"params":{…}}. Returns {resultJson}.',
     args: [arg('steps', 'array', 'json', {required: true, itemsType: 'object'}),
            arg('stop_on_error', 'boolean')]},
    {tool: 'js_file_put', method: 'file_put', kind: 'adapter', action: 'file_put', quiet: true,
     description: 'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
     args: [{name: 'name', type: 'string', maxLength: 255}, {name: 'offset', type: 'integer'},
            {name: 'data', type: 'string', maxLength: 16384}, {name: 'eof', type: 'boolean'}],
     output: obj({name: {type: 'string'}, stored: {type: 'integer'}, eof: {type: 'boolean'}},
                 ['name', 'stored'])},
    {tool: 'js_file_get', method: 'file_get', kind: 'adapter', action: 'file_get', quiet: true,
     description: 'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
     args: [{name: 'name', type: 'string', maxLength: 255}, {name: 'offset', type: 'integer'}],
     output: obj({data: {type: 'string', maxLength: 16384}, eof: {type: 'boolean'}}, ['data', 'eof'])},
  ],
  // MCP tools with no named js_* tool: the 16-tool budget goes to the
  // semantic surface above. They stay reachable through js_mcp_call, and as
  // unadvertised shell methods (extra) for direct bridge callers. Listing
  // them here is what lets the generator fail when the catalog grows.
  unexposed: [
    {mcp: 'doc_open_bytes',
     reason: 'inline-base64 twin of js_doc_open_file; files normally move via file exchange, base64 stays on js_mcp_call',
     extra: {method: 'doc_open_bytes',
             args: [arg('name', 'string', 'pass', {required: true}),
                    arg('dataBase64', 'string', 'pass', {required: true})]}},
    {mcp: 'doc_place_bytes',
     reason: 'inline-base64 twin of js_doc_place_file; see doc_open_bytes',
     extra: {method: 'doc_place_bytes',
             args: [arg('name', 'string', 'pass', {required: true}),
                    arg('dataBase64', 'string', 'pass', {required: true}),
                    arg('index', 'integer'), arg('scale', 'number'), arg('fit', 'boolean')],
             omit: [omit('center', 'array', 'see js_doc_place_file', {itemsType: 'number'})]}},
    {mcp: 'doc_export_bytes',
     reason: 'inline-base64 twin of js_doc_export_file; see doc_open_bytes',
     extra: {method: 'doc_export_bytes',
             args: [arg('name', 'string', 'pass', {required: true}),
                    arg('format', 'string'), arg('index', 'integer')]}},
    {mcp: 'jobs_list',
     reason: 'wasm commands are synchronous, so there are no background jobs to list; js_mcp_call reaches it',
     extra: {method: 'jobs_list', args: []}},
    {mcp: 'jobs_cancel',
     reason: 'wasm commands are synchronous, so there is nothing to cancel; js_mcp_call reaches it',
     extra: {method: 'jobs_cancel', args: [arg('job', 'integer')]}},
  ],
};


// Default-spec wrapper kept for build-plugin.mjs / adapter.test.mjs.
export function generateAdapter(mcpTools, spec = ADAPTER_SPEC) {
  return generateFromSpec(mcpTools, spec);
}
