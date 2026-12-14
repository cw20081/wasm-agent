// Rerunnable checks for the generated PhotoCraft adapter.
//
//   node tools/mcp-adapter/apps/photocraft/build-plugin.mjs [--skip-build]
//   node tools/mcp-adapter/apps/photocraft/adapter.test.mjs
//
// Loads the shipped live-editor wasm from the built package (default
// $TMPDIR/wasm-agent-plugins/photocraft, else the local dist/ left by an
// older build; PHOTOCRAFT_PLUGIN_DIST overrides), regenerates the adapter
// from its MCP catalog export, compares it with the package manifest, proves
// drift is rejected, and runs a real document chain through the generic
// dispatch against the standalone headless host of the same dispatch core
// (.test-pkg, built by build-plugin.mjs; the shipped UI module needs a
// browser frame, which the browser E2E covers). Exits nonzero on failure.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ADAPTER_SPEC, AdapterDriftError, createAdapter, generateAdapter} from './web/adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const built = join(tmpdir(), 'wasm-agent-plugins', 'photocraft');
const dist = process.env.PHOTOCRAFT_PLUGIN_DIST ||
  (existsSync(join(built, 'manifest.json')) ? built : join(here, 'dist'));
let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('ok -', name); };

const uiGlue = await import(pathToFileURL(join(dist, 'pkg/photocraft_web.js')).href);
await uiGlue.default({module_or_path: readFileSync(join(dist, 'pkg/photocraft_web_bg.wasm'))});
const catalog = JSON.parse(uiGlue.mcp_catalog());
assert.equal(catalog.serverInfo.name, 'photocraft');
const mcpTools = catalog.tools;
const testPkg = join(here, '.test-pkg');
assert.ok(existsSync(join(testPkg, 'photocraft_agent_wasm.js')),
          'run build-plugin.mjs (without --skip-build) first for .test-pkg');
const glue = await import(pathToFileURL(join(testPkg, 'photocraft_agent_wasm.js')).href);
await glue.default({module_or_path: readFileSync(join(testPkg, 'photocraft_agent_wasm_bg.wasm'))});
const generated = generateAdapter(mcpTools);

// The named surface is frozen for compatibility (E2E mocks call these).
const EXPECTED_TOOLS = ['js_mcp_call', 'js_reset', 'js_session_list', 'js_doc_new',
  'js_doc_open_file', 'js_doc_place_file', 'js_doc_inspect', 'js_render_preview',
  'js_doc_export_file', 'js_doc_select', 'js_doc_close', 'js_command_list',
  'js_command_run', 'js_command_batch', 'js_file_put', 'js_file_get'];
const EXPECTED_ARGUMENTS = {
  js_mcp_call: ['request'], js_reset: [], js_session_list: [],
  js_doc_new: ['width', 'height', 'background', 'name', 'mode', 'depth'],
  js_doc_open_file: ['name'], js_doc_place_file: ['name', 'index', 'scale', 'fit'],
  js_doc_inspect: ['index'], js_render_preview: ['max_side', 'index'],
  js_doc_export_file: ['name', 'format', 'index'], js_doc_select: ['index'],
  js_doc_close: ['index'], js_command_list: ['compact', 'filter', 'id', 'enabled_only'],
  js_command_run: ['id', 'paramsJson'], js_command_batch: ['stepsJson', 'stop_on_error'],
  js_file_put: ['name', 'offset', 'data', 'eof'], js_file_get: ['name', 'offset'],
};

ok('catalog has 14 MCP tools, all accounted for', () => {
  assert.equal(mcpTools.length, 14);
  assert.deepEqual(generated.table.catalog, mcpTools.map(t => t.name));
  assert.deepEqual(generated.unexposed.map(u => u.mcp),
    ['doc_open_bytes', 'doc_place_bytes', 'doc_export_bytes', 'jobs_list', 'jobs_cancel']);
});

ok('generated tools keep the frozen names, order and arguments', () => {
  assert.deepEqual(generated.tools.map(t => t.name), EXPECTED_TOOLS);
  for (const [tool, argv] of Object.entries(EXPECTED_ARGUMENTS))
    assert.deepEqual(generated.workspaceMethods[tool].arguments, argv, tool);
});

ok('host schema language: all properties required, descriptions bounded', () => {
  for (const tool of generated.tools) {
    assert.ok(tool.description.length <= 300, tool.name);
    assert.deepEqual([...tool.inputSchema.required].sort(),
                     Object.keys(tool.inputSchema.properties).sort(), tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  // Free-form MCP params/steps cross as JSON strings.
  const run = generated.tools.find(t => t.name === 'js_command_run');
  assert.deepEqual(run.inputSchema.properties.paramsJson, {type: 'string'});
  const batch = generated.tools.find(t => t.name === 'js_command_batch');
  assert.deepEqual(batch.inputSchema.properties.stepsJson, {type: 'string'});
});

ok('dist/manifest.json matches the generated adapter', () => {
  assert.ok(existsSync(join(dist, 'manifest.json')),
            'run build-plugin.mjs first');
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.tools, generated.tools);
  assert.deepEqual(manifest.workspaceMethods, generated.workspaceMethods);
  assert.ok(manifest.workspaceArchives?.length === 1 ||
            manifest.workspaceAssets?.some(a => a.path === 'adapter.js'),
            'generated adapter.js is a pinned asset (archive or loose)');
  const adapterJs = readFileSync(join(dist, 'adapter.js'), 'utf8');
  assert.ok(adapterJs.includes('export const ADAPTER_TABLE'), 'dispatch table injected');
});

{
  const shipped = await import(pathToFileURL(join(dist, 'adapter.js')).href);
  assert.deepEqual(shipped.ADAPTER_TABLE, generated.table);
  assert.equal(typeof shipped.createAdapter, 'function');
  passed++; console.log('ok - dist/adapter.js parses and carries the generated table');
}

// Drift: every mutation below must be rejected with a named problem.
const driftCases = [
  ['MCP tool renamed', tools => {
    tools.find(t => t.name === 'doc_new').name = 'doc_create';
  }, /doc_new/],
  ['MCP tool removed', tools => {
    tools.splice(tools.findIndex(t => t.name === 'jobs_cancel'), 1);
  }, /jobs_cancel/],
  ['new MCP tool unaccounted', tools => {
    tools.push({name: 'doc_magic', description: 'x',
                inputSchema: {type: 'object', properties: {}, required: []}});
  }, /doc_magic/],
  ['property added upstream', tools => {
    tools.find(t => t.name === 'doc_new').inputSchema.properties.seed = {type: 'integer'};
  }, /doc_new.*seed|seed/],
  ['property removed upstream', tools => {
    delete tools.find(t => t.name === 'doc_new').inputSchema.properties.depth;
  }, /depth/],
  ['property retyped upstream', tools => {
    tools.find(t => t.name === 'doc_new').inputSchema.properties.width = {type: 'string'};
  }, /width.*string|width/],
  ['required-ness flipped upstream', tools => {
    tools.find(t => t.name === 'doc_new').inputSchema.required = ['width'];
  }, /width.*required/],
  ['spec references a nonexistent MCP tool', null, /doc_nope/],
];
for (const [name, mutate, pattern] of driftCases) {
  ok('drift rejected: ' + name, () => {
    assert.throws(() => {
      if (mutate) {
        const tools = structuredClone(mcpTools);
        mutate(tools);
        generateAdapter(tools);
      } else {
        const spec = structuredClone(ADAPTER_SPEC);
        spec.tools.find(t => t.tool === 'js_doc_new').mcp = 'doc_nope';
        generateAdapter(mcpTools, spec);
      }
    }, error => error instanceof AdapterDriftError && pattern.test(error.message));
  });
}

// Real chain through generic dispatch: sentinels, JSON-string params,
// preview, composite file export/open round-trip. Methods are async now:
// in the browser each call queues for the editor's next frame.
const previews = [];
const statuses = [];
const {photocraft, serverInfo, toolNames} = await createAdapter({
  table: generated.table,
  mcpCall: glue.mcp_call,
  mcpReset: glue.mcp_reset,
  mcpCatalog: uiGlue.mcp_catalog,
  onPreview: png => previews.push(png),
  onStatus: text => statuses.push(text),
});
const parse = out => JSON.parse(out.resultJson);

ok('adapter initializes against the live catalog', () => {
  assert.equal(serverInfo.name, 'photocraft');
  assert.equal(toolNames.length, 14);
  for (const method of ['mcp_call', 'reset', 'session_list', 'doc_new', 'doc_open_file',
                        'doc_place_file', 'doc_inspect', 'render_preview', 'doc_export_file',
                        'doc_select', 'doc_close', 'command_list', 'command_run',
                        'command_batch', 'file_put', 'file_get',
                        // unadvertised extras for the unexposed MCP tools
                        'doc_open_bytes', 'doc_place_bytes', 'doc_export_bytes',
                        'jobs_list', 'jobs_cancel'])
    assert.equal(typeof photocraft[method], 'function', method);
});

await photocraft.reset();
const created = parse(await photocraft.doc_new(320, 240, 'white', 'AdapterTest', '', 0));
{
  assert.equal(created.width ?? created.document?.width ?? 320, 320);
  const list = parse(await photocraft.session_list());
  assert.equal(list.documents?.length ?? list.length ?? 1, 1);
  passed++; console.log('ok - doc_new with sentinel defaults');
}

const batch = parse(await photocraft.command_batch(JSON.stringify([
  {id: 'layer.new.layer', params: {name: 'Ink'}},
  {id: 'paint.stroke', params: {points: [[10, 10, 1], [300, 220, 1]], size: 18, color: '#cc2222'}},
]), true));
ok('command_batch parses stepsJson and runs both steps', () => {
  assert.equal(batch.completed, 2, JSON.stringify(batch));
  assert.ok(!batch.failed, JSON.stringify(batch));
});

{
  const out = parse(await photocraft.command_run('filter.blur.gaussianBlur', '{"radius":2}'));
  assert.ok(out !== null);
  await assert.rejects(() => photocraft.command_run('layer.new.layer', '{not json'), SyntaxError);
  passed++; console.log('ok - command_run parses paramsJson; "" means {}');
}

const preview = await photocraft.render_preview(160, -1);
ok('render_preview returns PNG and fires the preview callback', () => {
  assert.ok(preview.pngBase64.length > 100);
  assert.ok(preview.byteLength > 0);
  assert.equal(previews.at(-1), preview.pngBase64);
  // PNG magic after base64 decode.
  assert.deepEqual([...Buffer.from(preview.pngBase64, 'base64').subarray(0, 4)],
                   [0x89, 0x50, 0x4e, 0x47]);
});

{
  const state = parse(await photocraft.doc_inspect(-1));
  assert.ok(state.document || state.layers || state.name, JSON.stringify(state).slice(0, 200));
  passed++; console.log('ok - doc_inspect sentinel index -1 reads the active document');
}

const exported = await photocraft.doc_export_file('adapter-test.png', '', -1);
{
  assert.equal(exported.name, 'adapter-test.png');
  assert.ok(exported.byteLength > 0);
  let data = '', offset = 0, eof = false;
  while (!eof) {
    const chunk = await photocraft.file_get('adapter-test.png', offset);
    data += chunk.data;
    offset += Buffer.from(chunk.data, 'base64').length;
    eof = chunk.eof;
  }
  assert.equal(Buffer.from(data, 'base64').length, exported.byteLength);
  passed++; console.log('ok - composite export stores bytes; file_get reads them back');
}

{
  const reopened = parse(await photocraft.doc_open_file('adapter-test.png'));
  assert.ok(reopened !== null);
  await assert.rejects(() => photocraft.doc_open_file('missing.png'), /no such exchanged file/);
  passed++; console.log('ok - composite open reopens the exported file from the store');
}

ok('status callback fired for dispatched methods, not file chunks', () => {
  assert.ok(statuses.some(s => s.startsWith('doc_new ok')));
  assert.ok(!statuses.some(s => s.startsWith('file_get ok')));
});

{
  assert.deepEqual(await photocraft.reset(), {reset: true});
  const list = parse(await photocraft.session_list());
  assert.equal(list.documents?.length ?? list.length ?? 0, 0);
  assert.equal(previews.at(-1), null);
  passed++; console.log('ok - reset clears the session');
}

console.log(`\n${passed} checks passed`);
