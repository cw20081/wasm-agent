// Build the PhotoCraft headless-MCP wasm plugin package.
//
//   node examples/photocraft/build-plugin.mjs [--fork DIR] [--out DIR]
//        [--asset-base URL] [--skip-build]
//
// Compiles apps/photocraft-agent-wasm from a PhotoCraft checkout (the fork
// that carries the MCP-in-wasm host), runs wasm-bindgen, and writes a v2
// workspace package: index.html shell + pkg/ glue and wasm + manifest.json
// with SHA-256-pinned workspaceAssets. With --asset-base the assets are
// referenced by URL (serve --out at that base); without it they are embedded
// as base64 in the manifest.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const fork = resolve(opt('--fork', join(process.env.HOME, 'workspace/photocraft-fork')));
const out = resolve(opt('--out', join(here, 'dist')));
const assetBase = opt('--asset-base', null);
const skipBuild = args.includes('--skip-build');

const obj = (properties, required = []) => ({type: 'object', properties, required, additionalProperties: false});
// The host schema language has no free-form object type (object schemas are
// closed), so engine params and generic results cross as JSON strings.
const resultJson = obj({resultJson: {type: 'string', maxLength: 4194304}}, ['resultJson']);
const str = {type: 'string'}, int = {type: 'integer'}, num = {type: 'number'}, bool = {type: 'boolean'};

// One entry per agent tool (host limit: 16): the js_ name the host registers,
// the shell method it maps to, and the schemas. Descriptions mirror the MCP
// tools in photocraft-agent-wasm (tools/list there is the runtime catalog;
// byte-level and jobs tools are reachable through js_mcp_call).
const TOOLS = [
  ['js_mcp_call', 'mcp_call', ['request'],
    'Send one raw MCP JSON-RPC message to the PhotoCraft wasm module and return the reply. The semantic js_* tools wrap this; use it for initialize, tools/list, resources/read and byte-level tools.',
    obj({request: str}, ['request']), obj({response: {type: 'string', maxLength: 4194304}}, ['response'])],
  ['js_reset', 'reset', [],
    'Drop the PhotoCraft session (all documents) and start empty.',
    obj({}), obj({reset: bool}, ['reset'])],
  ['js_session_list', 'session_list', [],
    'List open PhotoCraft documents (index, name, size, dirty) and the active index. Returns {resultJson}.',
    obj({}), resultJson],
  ['js_doc_new', 'doc_new', ['width', 'height', 'background', 'name', 'mode', 'depth'],
    'Create a new PhotoCraft document (defaults: 1920x1080 RGB 8-bit white). background is a color like "white", "transparent" or "#3366cc". Pass 0 or "" for defaults. Returns {resultJson}.',
    obj({width: int, height: int, background: str, name: str, mode: str, depth: int}, ['width','height','background','name','mode','depth']), resultJson],
  ['js_doc_open_file', 'doc_open_file', ['name'],
    'Open a document file previously sent with wasm_ui_plugin__send_file (png, jpg, psd, pcraft, … by extension) and make it active. Returns {resultJson}.',
    obj({name: str}, ['name']), resultJson],
  ['js_doc_place_file', 'doc_place_file', ['name', 'index', 'scale', 'fit'],
    'Place an exchanged image file into the document as a Smart Object layer. Returns {resultJson}.',
    obj({name: str, index: int, scale: num, fit: bool}, ['name','index','scale','fit']), resultJson],
  ['js_doc_inspect', 'doc_inspect', ['index'],
    'Document state as JSON: layer tree (top to bottom), history, selection, active layer. index -1 is the active document. Returns {resultJson}.',
    obj({index: int}, ['index']), resultJson],
  ['js_render_preview', 'render_preview', ['max_side', 'index'],
    'Render the flattened document (CPU compositor) and return a PNG as base64. Also shows in the plugin panel.',
    obj({max_side: int, index: int}, ['max_side','index']),
    obj({pngBase64: {type: 'string', maxLength: 8388608}, byteLength: int, note: str}, ['pngBase64', 'byteLength'])],
  ['js_doc_export_file', 'doc_export_file', ['name', 'format', 'index'],
    'Encode the document (png, jpg, psd, pcraft, … by name extension) into the file exchange; then wasm_ui_plugin__receive_file writes it to the workspace.',
    obj({name: str, format: str, index: int}, ['name','format','index']),
    obj({name: str, byteLength: int, warnings: {type: 'array', items: str}}, ['name', 'byteLength'])],
  ['js_doc_select', 'doc_select', ['index'],
    'Make the document at index active. Returns {resultJson}.',
    obj({index: int}, ['index']), resultJson],
  ['js_doc_close', 'doc_close', ['index'],
    'Close a document (default: the active one) without saving. Returns {resultJson}.',
    obj({index: int}, ['index']), resultJson],
  ['js_command_list', 'command_list', ['compact', 'filter', 'id', 'enabled_only'],
    'Discover PhotoCraft engine commands. Start with compact:true ({id,label,enabled} rows), then id:"command.id" for one full row with its params doc. filter matches id/label text. Returns {resultJson} holding a JSON array.',
    obj({compact: bool, filter: str, id: str, enabled_only: bool}, ['compact','filter','id','enabled_only']), resultJson],
  ['js_command_run', 'command_run', ['id', 'paramsJson'],
    'Run one PhotoCraft engine command by id; paramsJson is its params as a JSON string (see js_command_list). E.g. layer.new.layer {"name":"Ink"}, paint.stroke {"points":[[x,y,1]],"size":18,"color":"#cc2222"}, filter.blur.gaussianBlur {"radius":4}. Returns {resultJson}.',
    obj({id: str, paramsJson: str}, ['id','paramsJson']), resultJson],
  ['js_command_batch', 'command_batch', ['stepsJson', 'stop_on_error'],
    'Run several engine commands in order; stepsJson is a JSON array of {"id":…,"params":{…}}. Returns {resultJson} with {completed, failed, results}. Not atomic.',
    obj({stepsJson: str, stop_on_error: bool}, ['stepsJson','stop_on_error']), resultJson],
  ['js_file_put', 'file_put', ['name', 'offset', 'data', 'eof'],
    'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
    obj({name: {...str, maxLength: 255}, offset: int, data: {...str, maxLength: 16384}, eof: bool},
      ['name', 'offset', 'data', 'eof']),
    obj({name: str, stored: int, eof: bool}, ['name', 'stored'])],
  ['js_file_get', 'file_get', ['name', 'offset'],
    'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
    obj({name: {...str, maxLength: 255}, offset: int}, ['name', 'offset']),
    obj({data: {...str, maxLength: 16384}, eof: bool}, ['data', 'eof'])],
];


// Remove custom sections named "name" (function/local names for debuggers).
function stripWasmNames(bytes) {
  const leb = (buf, i) => {
    let result = 0, shift = 0;
    for (;;) { const b = buf[i++]; result |= (b & 0x7f) << shift; shift += 7; if (!(b & 0x80)) return [result, i]; }
  };
  const parts = [bytes.subarray(0, 8)];
  let i = 8;
  while (i < bytes.length) {
    const start = i;
    const id = bytes[i++];
    const [size, body] = leb(bytes, i);
    i = body + size;
    if (id === 0) {
      const [nameLen, nameStart] = leb(bytes, body);
      if (bytes.subarray(nameStart, nameStart + nameLen).toString() === 'name') continue;
    }
    parts.push(bytes.subarray(start, i));
  }
  return Buffer.concat(parts);
}

if (!skipBuild) {
  const env = {...process.env, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}`};
  console.log('cargo build (wasm-release) in', fork);
  execFileSync('cargo', ['build', '--profile', 'wasm-release', '-p', 'photocraft-agent-wasm',
    '--target', 'wasm32-unknown-unknown'], {cwd: fork, env, stdio: 'inherit'});
  mkdirSync(join(out, 'pkg'), {recursive: true});
  execFileSync('wasm-bindgen', ['--target', 'web', '--out-dir', join(out, 'pkg'),
    join(fork, 'target/wasm32-unknown-unknown/wasm-release/photocraft_agent_wasm.wasm')],
    {env, stdio: 'inherit'});
}
mkdirSync(out, {recursive: true});
copyFileSync(join(here, 'web/index.html'), join(out, 'index.html'));
// Drop the name section (~24 MB of the ~60 MB module): the web build gets
// this from trunk's wasm-opt -Oz, which is too slow to require here; a
// section filter is exact and instant. Set WASM_OPT=/path/to/wasm-opt to
// run the full -Oz pass instead.
const wasmPath = join(out, 'pkg/photocraft_agent_wasm_bg.wasm');
if (process.env.WASM_OPT) {
  execFileSync(process.env.WASM_OPT, ['-Oz', wasmPath, '-o', wasmPath + '.opt'], {stdio: 'inherit'});
  renameSync(wasmPath + '.opt', wasmPath);
} else {
  writeFileSync(wasmPath, stripWasmNames(readFileSync(wasmPath)));
}

const files = [];
const walk = dir => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name !== 'manifest.json') files.push(path.slice(out.length + 1));
  }
};
walk(out);
const workspaceAssets = files.map(path => {
  const bytes = readFileSync(join(out, path));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  console.log(path, bytes.length, sha256.slice(0, 12));
  return assetBase
    ? {path, url: assetBase.replace(/\/?$/, '/') + path, sha256}
    : {path, base64: bytes.toString('base64'), sha256};
});

const manifest = {
  manifestVersion: 2,
  id: 'photocraft',
  name: 'PhotoCraft',
  version: '0.24.6',
  componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0',
  bridge: 'javascript',
  headless: true,
  view: 'index.html',
  workspaceStartupError: '#startup-error:not([hidden])',
  workspaceFileExchange: true,
  workspaceMethods: Object.fromEntries(TOOLS.map(([name, method, argv]) =>
    [name, {path: ['photocraft', method], arguments: argv}])),
  tools: TOOLS.map(([name, , , description, inputSchema, outputSchema]) =>
    ({name, description, inputSchema, outputSchema})),
  workspaceAssets,
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote', join(out, 'manifest.json'), 'tools:', TOOLS.length,
  'methods bytes:', JSON.stringify(manifest.workspaceMethods).length);
