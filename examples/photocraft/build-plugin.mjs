// Build the PhotoCraft headless-MCP wasm plugin package.
//
//   node examples/photocraft/build-plugin.mjs [--fork DIR] [--out DIR]
//        [--asset-base URL] [--skip-build]
//
// Compiles apps/photocraft-agent-wasm from a PhotoCraft checkout (the fork
// that carries the MCP-in-wasm host), runs wasm-bindgen, and writes a v2
// workspace package: index.html shell + generated adapter.js + pkg/ glue
// and wasm + manifest.json with SHA-256-pinned workspaceAssets. With
// --asset-base the assets are referenced by URL (serve --out at that base);
// without it they are embedded as base64 in the manifest.
//
// The agent tool surface is NOT hand-declared here. After the wasm exists,
// this script loads it in Node, reads MCP initialize + tools/list, and
// generates the manifest tools, workspaceMethods and the shell dispatch
// table from that catalog via the declarative spec in web/adapter.mjs
// (generateAdapter). If the MCP surface drifted from the spec — tool
// renamed/gone, property added/removed/retyped, required-ness flipped, new
// tool unaccounted for — the build fails before writing the manifest.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {generateAdapter} from './web/adapter.mjs';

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
const wasmPath = join(out, 'pkg/photocraft_agent_wasm_bg.wasm');
const gluePath = join(out, 'pkg/photocraft_agent_wasm.js');
if (!existsSync(wasmPath) || !existsSync(gluePath))
  throw new Error(`no built wasm package in ${join(out, 'pkg')} (run without --skip-build first)`);
// Drop the name section (~24 MB of the ~60 MB module): the web build gets
// this from trunk's wasm-opt -Oz, which is too slow to require here; a
// section filter is exact and instant. Set WASM_OPT=/path/to/wasm-opt to
// run the full -Oz pass instead.
if (process.env.WASM_OPT) {
  execFileSync(process.env.WASM_OPT, ['-Oz', wasmPath, '-o', wasmPath + '.opt'], {stdio: 'inherit'});
  renameSync(wasmPath + '.opt', wasmPath);
} else {
  writeFileSync(wasmPath, stripWasmNames(readFileSync(wasmPath)));
}

// Load the exact wasm being shipped and take the tool catalog from it.
const glue = await import(pathToFileURL(gluePath).href);
await glue.default({module_or_path: readFileSync(wasmPath)});
let nextId = 0;
const rpc = (method, params) => {
  const reply = JSON.parse(glue.mcp_call(
    JSON.stringify({jsonrpc: '2.0', id: ++nextId, method, params})));
  if (reply.error) throw new Error(`MCP ${method} failed: ${reply.error.message}`);
  return reply.result;
};
const initResult = rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {},
                                      clientInfo: {name: 'wasm-agent-build', version: '0'}});
const mcpTools = rpc('tools/list', {}).tools;
console.log('MCP catalog:', initResult.serverInfo.name, initResult.serverInfo.version,
            '-', mcpTools.length, 'tools:', mcpTools.map(t => t.name).join(', '));

// Throws AdapterDriftError (nonzero exit, no manifest written) on drift.
const {tools, workspaceMethods, table, unexposed} = generateAdapter(mcpTools);
console.log('generated', tools.length, 'named tools; behind js_mcp_call:',
            unexposed.map(u => u.mcp).join(', '));

// Shell + generated adapter module (spec/runtime source + dispatch table).
writeFileSync(join(out, 'index.html'), readFileSync(join(here, 'web/index.html')));
const adapterSource = readFileSync(join(here, 'web/adapter.mjs'), 'utf8');
writeFileSync(join(out, 'adapter.js'),
  adapterSource +
  '\n// ---- Generated by build-plugin.mjs from MCP tools/list; do not edit. ----\n' +
  'export const ADAPTER_TABLE = ' + JSON.stringify(table, null, 2) + ';\n');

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
  version: initResult.serverInfo.version,
  componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0',
  bridge: 'javascript',
  headless: true,
  view: 'index.html',
  workspaceStartupError: '#startup-error:not([hidden])',
  workspaceFileExchange: true,
  workspaceMethods,
  tools,
  workspaceAssets,
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote', join(out, 'manifest.json'), 'tools:', tools.length,
  'methods bytes:', JSON.stringify(manifest.workspaceMethods).length);
