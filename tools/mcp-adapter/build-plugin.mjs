// Generic plugin builder: MCP wasm package + small config -> wasm-agent
// v2 workspace plugin manifest with typed js_* tools generated from the
// module's own MCP catalog. No per-tool handwriting, no host changes.
//
//   node tools/mcp-adapter/build-plugin.mjs --config path/to/config.json
//        [--out DIR] [--asset-base URL] [--inline]
//
// Config (paths relative to the config file):
// {
//   "id": "deckcraft", "name": "DeckCraft",
//   "namespace": "deckcraft",            // shell global / workspaceMethods path
//   "pkgDir": "dist/pkg",                // wasm-bindgen --target web output
//   "glue": "deckcraft_web.js",          // default: the one .js in pkgDir
//   "wasm": "deckcraft_web_bg.wasm",     // default: the one *_bg.wasm
//   "indexHtml": "web/index.html",       // app shell; or omit for the
//                                        // generated egui-style shell below
//   "shell": {"canvasId": "deckcraft_canvas", "title": "DeckCraft",
//             "preInit": "globalThis.__forceWebGL = true;"},
//   "fileExchange": true, "headless": false,
//   "canvas": true, "canvasSelector": "#deckcraft_canvas",  // also expose
//                                        // canvas_snapshot/click/drag/scroll/type
//   "spec": {"mode": "auto",             // derive from tools/list; any
//             "priority": [...], "exclude": [...],   // autoSpec() config
//             "fileTools": {...}, "notes": {...}}
//         | {"mode": "module", "path": "web/adapter.mjs"}  // explicit spec
// }
//
// The wasm module must export mcp_call(jsonRpc) -> reply (sync or Promise)
// and preferably mcp_catalog() -> JSON {serverInfo, tools} plus mcp_reset().
// The catalog is read from the exact wasm being shipped; drift between an
// explicit spec and tools/list fails the build before any manifest is
// written. The default output is the standard installable plugin shape:
// manifest.json + <id>-plugin-<version>.tar.gz beside it, the manifest
// pinning the archive by SHA-256 and referencing it by relative URL
// (workspaceArchives), so hosting both files together (e.g. one GitHub
// release) makes Settings import work. --asset-base instead references
// loose files by URL; --inline embeds tiny assets base64 in the manifest.
// Without --out (or config outDir) the package goes to
// $TMPDIR/wasm-agent-plugins/<id>/, never back into examples/.
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync,
        rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {autoSpec, generateAdapter} from './adapter.mjs';
import {archiveFileName, packTarGz} from './archive.mjs';
import {tmpdir} from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));

// Remove custom sections named "name" (function/local names for debuggers);
// the web builds get this from trunk's wasm-opt, which is too slow to
// require here. Exact and instant.
export function stripWasmNames(bytes) {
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

function shellHtml(config) {
  const shell = config.shell || {};
  const title = shell.title || config.name;
  const canvas = shell.canvasId
    ? `  <canvas id="${shell.canvasId}"></canvas>\n` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
  <title>${title}</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
      background: ${shell.background || '#262626'}; font: 14px system-ui, sans-serif; color: #ddd; }
    canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
    #startup-error { position: absolute; left: 12px; right: 12px; bottom: 12px; z-index: 2;
      padding: 10px 12px; color: #fff; background: rgba(120, 20, 20, 0.94); }
    #startup-error[hidden] { display: none; }
    #status { position: absolute; left: 12px; top: 12px; white-space: pre-wrap; }
  </style>
</head>
<body>
${canvas}  <div id="status"></div>
  <div id="startup-error" role="alert" hidden></div>
  <script type="module">
    ${shell.preInit || ''}
    const glue = await import('./pkg/${config.glue}');
    const {createAdapter, ADAPTER_TABLE} = await import('./adapter.js');
    try {
      await glue.default();
      const {methods, serverInfo, toolNames} = await createAdapter({
        table: ADAPTER_TABLE,
        mcpCall: glue.mcp_call,
        mcpReset: glue.mcp_reset,
        mcpCatalog: glue.mcp_catalog,
        onStatus: text => { document.getElementById('status').textContent = text; },
      });
      globalThis[${JSON.stringify(config.namespace)}] = methods;
      document.getElementById('status').textContent =
        'ready: ' + serverInfo.name + ' ' + serverInfo.version +
        '\\nMCP tools: ' + toolNames.join(', ');
    } catch (error) {
      const el = document.getElementById('startup-error');
      el.hidden = false;
      el.textContent = ${JSON.stringify(title)} + ' failed to start: ' + (error?.message || error);
      throw error;
    }
  </script>
</body>
</html>
`;
}

export async function buildPlugin(config, {baseDir, outDir, assetBase = null, inline = false} = {}) {
  // Host identifier rule (app/src-web/tool-registry.js): fail here with a
  // readable message instead of ui.tools.invalid at install time.
  if (!/^[a-z][a-z0-9_]*$/.test(config.id || '') || config.id.length > 24 ||
      config.id.includes('__'))
    throw new Error(`plugin id "${config.id}" must match /^[a-z][a-z0-9_]*$/, ` +
                    'be <= 24 chars and contain no "__"');
  const pkgDir = resolve(baseDir, config.pkgDir);
  const files = readdirSync(pkgDir);
  config.glue ||= files.find(f => f.endsWith('.js'));
  config.wasm ||= files.find(f => f.endsWith('_bg.wasm')) || files.find(f => f.endsWith('.wasm'));
  if (!config.glue || !config.wasm)
    throw new Error(`no wasm-bindgen glue/wasm pair in ${pkgDir}`);
  const out = resolve(outDir || (config.outDir ? join(baseDir, config.outDir)
                                               : join(tmpdir(), 'wasm-agent-plugins', config.id)));
  rmSync(out, {recursive: true, force: true});
  mkdirSync(join(out, 'pkg'), {recursive: true});
  const copyTree = (src, dst) => {
    for (const name of readdirSync(src).sort()) {
      const from = join(src, name), to = join(dst, name);
      if (statSync(from).isDirectory()) { mkdirSync(to, {recursive: true}); copyTree(from, to); }
      else copyFileSync(from, to);
    }
  };
  copyTree(pkgDir, join(out, 'pkg'));
  const wasmPath = join(out, 'pkg', config.wasm);
  writeFileSync(wasmPath, stripWasmNames(readFileSync(wasmPath)));

  // Catalog from the exact wasm being shipped.
  const glue = await import(pathToFileURL(join(out, 'pkg', config.glue)).href);
  await glue.default({module_or_path: readFileSync(wasmPath)});
  let catalog;
  if (glue.mcp_catalog) {
    catalog = JSON.parse(await glue.mcp_catalog());
  } else {
    const rpc = async (id, method, params) =>
      JSON.parse(await glue.mcp_call(JSON.stringify({jsonrpc: '2.0', id, method, params}))).result;
    const init = await rpc(1, 'initialize', {protocolVersion: '2025-06-18', capabilities: {},
                                             clientInfo: {name: 'wasm-agent', version: '0'}});
    catalog = {serverInfo: init.serverInfo, tools: (await rpc(2, 'tools/list', {})).tools};
  }
  console.log('MCP catalog:', catalog.serverInfo.name, catalog.serverInfo.version,
              '-', catalog.tools.length, 'tools:', catalog.tools.map(t => t.name).join(', '));

  let spec;
  if ((config.spec?.mode || 'auto') === 'module') {
    const mod = await import(pathToFileURL(resolve(baseDir, config.spec.path)).href);
    spec = mod.ADAPTER_SPEC || mod.spec || mod.default;
  } else {
    spec = autoSpec(catalog.tools, {
      namespace: config.namespace, displayName: config.name,
      fileExchange: config.fileExchange !== false,
      ...(config.spec || {}), mode: undefined,
    });
  }
  const {tools, workspaceMethods, table, unexposed} = generateAdapter(catalog.tools, spec);
  console.log('generated', tools.length, 'named tools; behind js_mcp_call:',
              unexposed.map(u => u.mcp).join(', ') || '(none)');

  writeFileSync(join(out, 'index.html'), config.indexHtml
    ? readFileSync(resolve(baseDir, config.indexHtml), 'utf8')
    : shellHtml(config));
  writeFileSync(join(out, 'adapter-core.js'), readFileSync(join(here, 'adapter.mjs'), 'utf8'));
  writeFileSync(join(out, 'adapter.js'),
    "// Generated by tools/mcp-adapter/build-plugin.mjs; do not edit.\n" +
    "export {createAdapter} from './adapter-core.js';\n" +
    'export const ADAPTER_TABLE = ' + JSON.stringify(table, null, 2) + ';\n');

  const assetFiles = [];
  const walk = dir => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name !== 'manifest.json') assetFiles.push(path.slice(out.length + 1));
    }
  };
  walk(out);
  const assetBytes = assetFiles.map(path => {
    const bytes = readFileSync(join(out, path));
    console.log(path, bytes.length,
                createHash('sha256').update(bytes).digest('hex').slice(0, 12));
    return {path, bytes};
  });
  const version = config.version || catalog.serverInfo.version;
  let assetFields;
  if (assetBase || inline) {
    assetFields = {workspaceAssets: assetBytes.map(({path, bytes}) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (inline && bytes.length > 49152)
        throw new Error(`${path} is ${bytes.length} bytes: inline base64 assets are ` +
          'capped at 65536 chars by the host; use the default archive package');
      return assetBase
        ? {path, url: assetBase.replace(/\/?$/, '/') + path, sha256}
        : {path, base64: bytes.toString('base64'), sha256};
    })};
  } else {
    const archiveName = archiveFileName(config.id, version);
    const archive = packTarGz(assetBytes);
    writeFileSync(join(out, archiveName), archive.bytes);
    console.log(archiveName, archive.bytes.length, archive.sha256.slice(0, 12));
    assetFields = {workspaceArchives: [{url: archiveName, format: 'tar.gz',
                                         sha256: archive.sha256}]};
  }
  const manifest = {
    manifestVersion: 2,
    id: config.id,
    name: config.name,
    version,
    componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0',
    bridge: 'javascript',
    // Canvas UI operation alongside the named tools (PhotoCraft/DeckCraft):
    // the agent can also operate the original editor interface by sight.
    ...(config.canvas ? {canvas: true, canvasSelector: config.canvasSelector} : {}),
    view: 'index.html',
    workspaceStartupError: '#startup-error:not([hidden])',
    ...(config.headless ? {headless: true} : {}),
    workspaceFileExchange: config.fileExchange !== false,
    workspaceMethods,
    tools,
    ...assetFields,
  };
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('wrote', join(out, 'manifest.json'), 'tools:', tools.length);
  return {manifest, table, catalog, outDir: out};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const configPath = resolve(opt('--config'));
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  await buildPlugin(config, {
    baseDir: dirname(configPath),
    outDir: opt('--out') ? resolve(opt('--out')) : null,
    assetBase: opt('--asset-base'),
    inline: args.includes('--inline'),
  });
}
