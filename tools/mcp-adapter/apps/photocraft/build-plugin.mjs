// Build the PhotoCraft live-editor wasm plugin package.
//
//   node tools/mcp-adapter/apps/photocraft/build-plugin.mjs [--fork DIR]
//        [--out DIR] [--asset-base URL] [--inline] [--skip-build]
//
// Compiles apps/photocraft-web from a PhotoCraft checkout (the fork that
// carries the MCP dispatch in the live editor), runs wasm-bindgen, and
// writes a v2 workspace package: the original egui editor interface in
// index.html + generated adapter.js + pkg/ glue and wasm. The default
// output is the standard installable plugin shape — manifest.json +
// photocraft-plugin-<version>.tar.gz beside it, pinned by SHA-256 and
// referenced by relative URL (workspaceArchives); examples/photocraft/
// holds that manifest. --asset-base instead references loose files by
// URL (serve --out at that base); --inline embeds base64. Without --out
// the package goes to $TMPDIR/wasm-agent-plugins/photocraft/, never back
// into examples/. Agent tools and the visible editor share one engine
// session in that single wasm module.
//
// The agent tool surface is NOT hand-declared here. After the wasm exists,
// this script loads it in Node, reads its MCP catalog export, and
// generates the manifest tools, workspaceMethods and the shell dispatch
// table from that catalog via the declarative spec in web/adapter.mjs
// (generateAdapter). If the MCP surface drifted from the spec — tool
// renamed/gone, property added/removed/retyped, required-ness flipped, new
// tool unaccounted for — the build fails before writing the manifest.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {generateAdapter} from './web/adapter.mjs';
import {archiveFileName, packTarGz} from '../../archive.mjs';
import {tmpdir} from 'node:os';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const here = dirname(fileURLToPath(import.meta.url));
const fork = resolve(opt('--fork', join(process.env.HOME, 'workspace/photocraft-fork')));
const out = resolve(opt('--out', join(tmpdir(), 'wasm-agent-plugins', 'photocraft')));
const inline = args.includes('--inline');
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
  execFileSync('cargo', ['build', '--profile', 'wasm-release', '-p', 'photocraft-web',
    '--target', 'wasm32-unknown-unknown'], {cwd: fork, env, stdio: 'inherit'});
  rmSync(join(out, 'pkg'), {recursive: true, force: true});
  mkdirSync(join(out, 'pkg'), {recursive: true});
  execFileSync('wasm-bindgen', ['--target', 'web', '--out-name', 'photocraft_web',
    '--out-dir', join(out, 'pkg'),
    join(fork, 'target/wasm32-unknown-unknown/wasm-release/photocraft-web.wasm')],
    {env, stdio: 'inherit'});
  // Standalone headless host of the same dispatch core, for adapter.test.mjs
  // dispatch checks in Node (the shipped UI module needs a browser frame).
  // Not part of the plugin package.
  const testPkg = join(here, '.test-pkg');
  console.log('cargo build (wasm-release) photocraft-agent-wasm for adapter tests');
  execFileSync('cargo', ['build', '--profile', 'wasm-release', '-p', 'photocraft-agent-wasm',
    '--target', 'wasm32-unknown-unknown'], {cwd: fork, env, stdio: 'inherit'});
  rmSync(testPkg, {recursive: true, force: true});
  mkdirSync(testPkg, {recursive: true});
  execFileSync('wasm-bindgen', ['--target', 'web', '--out-dir', testPkg,
    join(fork, 'target/wasm32-unknown-unknown/wasm-release/photocraft_agent_wasm.wasm')],
    {env, stdio: 'inherit'});
  const testWasm = join(testPkg, 'photocraft_agent_wasm_bg.wasm');
  writeFileSync(testWasm, stripWasmNames(readFileSync(testWasm)));
}
mkdirSync(out, {recursive: true});
// --skip-build against a fresh --out: reuse the last local dist/pkg.
if (skipBuild && !existsSync(join(out, 'pkg/photocraft_web_bg.wasm')) &&
    existsSync(join(here, 'dist/pkg/photocraft_web_bg.wasm'))) {
  const copyTree = (src, dst) => {
    mkdirSync(dst, {recursive: true});
    for (const name of readdirSync(src)) {
      const from = join(src, name), to = join(dst, name);
      if (statSync(from).isDirectory()) copyTree(from, to);
      else copyFileSync(from, to);
    }
  };
  copyTree(join(here, 'dist/pkg'), join(out, 'pkg'));
}
const wasmPath = join(out, 'pkg/photocraft_web_bg.wasm');
const gluePath = join(out, 'pkg/photocraft_web.js');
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

// Load the exact wasm being shipped and take the tool catalog from it. The
// catalog export does not touch the editor session (there is no editor in
// Node); initialize/tools/list themselves are verified live in the browser.
const glue = await import(pathToFileURL(gluePath).href);
await glue.default({module_or_path: readFileSync(wasmPath)});
const catalog = JSON.parse(glue.mcp_catalog());
const initResult = {serverInfo: catalog.serverInfo};
const mcpTools = catalog.tools;
console.log('MCP catalog:', initResult.serverInfo.name, initResult.serverInfo.version,
            '-', mcpTools.length, 'tools:', mcpTools.map(t => t.name).join(', '));

// Throws AdapterDriftError (nonzero exit, no manifest written) on drift.
const {tools, workspaceMethods, table, unexposed} = generateAdapter(mcpTools);
console.log('generated', tools.length, 'named tools; behind js_mcp_call:',
            unexposed.map(u => u.mcp).join(', '));

// Shell + generated adapter module (PhotoCraft spec + generic core +
// dispatch table). The spec imports the generic core by relative path in
// the repo; in the package both ship side by side as pinned assets.
writeFileSync(join(out, 'index.html'), readFileSync(join(here, 'web/index.html')));
writeFileSync(join(out, 'adapter-core.js'),
  readFileSync(join(here, '../../adapter.mjs'), 'utf8'));
const adapterSource = readFileSync(join(here, 'web/adapter.mjs'), 'utf8')
  .replace("'../../../adapter.mjs'", "'./adapter-core.js'");
if (adapterSource.includes('../../../adapter.mjs'))
  throw new Error('adapter core import was not rewritten for the package');
writeFileSync(join(out, 'adapter.js'),
  adapterSource +
  '\n// ---- Generated by build-plugin.mjs from MCP tools/list; do not edit. ----\n' +
  'export const ADAPTER_TABLE = ' + JSON.stringify(table, null, 2) + ';\n');

const files = [];
const walk = dir => {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name !== 'manifest.json' && !name.endsWith('.tar.gz'))
      files.push(path.slice(out.length + 1));
  }
};
walk(out);
const assetBytes = files.map(path => {
  const bytes = readFileSync(join(out, path));
  console.log(path, bytes.length,
              createHash('sha256').update(bytes).digest('hex').slice(0, 12));
  return {path, bytes};
});
let assetFields;
if (assetBase || inline) {
  assetFields = {workspaceAssets: assetBytes.map(({path, bytes}) => {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return assetBase
      ? {path, url: assetBase.replace(/\/?$/, '/') + path, sha256}
      : {path, base64: bytes.toString('base64'), sha256};
  })};
} else {
  const archiveName = archiveFileName('photocraft', initResult.serverInfo.version);
  const archive = packTarGz(assetBytes);
  writeFileSync(join(out, archiveName), archive.bytes);
  console.log(archiveName, archive.bytes.length, archive.sha256.slice(0, 12));
  assetFields = {workspaceArchives: [{url: archiveName, format: 'tar.gz',
                                       sha256: archive.sha256}]};
}

const manifest = {
  manifestVersion: 2,
  id: 'photocraft',
  name: 'PhotoCraft',
  version: initResult.serverInfo.version,
  componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0',
  bridge: 'javascript',
  // The agent can also operate the original editor interface by sight:
  // canvas_snapshot/click/drag/scroll against the egui canvas, alongside
  // the named js_* tools on the same document.
  canvas: true,
  canvasSelector: '#photocraft_canvas',
  view: 'index.html',
  workspaceStartupError: '#startup-error:not([hidden])',
  workspaceFileExchange: true,
  workspaceMethods,
  tools,
  ...assetFields,
};
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote', join(out, 'manifest.json'), 'tools:', tools.length,
  'methods bytes:', JSON.stringify(manifest.workspaceMethods).length);
