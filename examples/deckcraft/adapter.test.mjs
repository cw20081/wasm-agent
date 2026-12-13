// Node checks for the DeckCraft adapter: catalog -> autoSpec surface, and
// the live dispatch chain against the headless agent wasm (.test-pkg/, built
// by build-plugin.mjs; the shipped editor module needs a browser frame, so
// its queue/gate are covered by the fork's native tests and browser E2E).
//
//   node examples/deckcraft/build-plugin.mjs   # builds .pkg + .test-pkg + dist
//   node examples/deckcraft/adapter.test.mjs
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {autoSpec, createAdapter, generateAdapter} from '../mcp-adapter/adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const testPkg = join(here, '.test-pkg');
if (!existsSync(join(testPkg, 'deckcraft_agent_wasm_bg.wasm')))
  throw new Error('no .test-pkg build; run node examples/deckcraft/build-plugin.mjs first');
const glue = await import(pathToFileURL(join(testPkg, 'deckcraft_agent_wasm.js')).href);
await glue.default({module_or_path: readFileSync(join(testPkg, 'deckcraft_agent_wasm_bg.wasm'))});

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('ok -', name); };

// --- catalog + generated surface ---
const catalog = JSON.parse(glue.mcp_catalog());
check('catalog is DeckCraft 0.20.0 with the bytes tools', () => {
  assert.equal(catalog.serverInfo.name, 'deckcraft');
  assert.equal(catalog.serverInfo.version, '0.20.0');
  const names = catalog.tools.map(t => t.name);
  for (const n of ['open_presentation_bytes', 'export_bytes', 'insert_picture_bytes',
                   'new_presentation', 'add_slide', 'render_slide', 'run_command'])
    assert.ok(names.includes(n), n);
  console.log('   MCP tools:', names.length, names.join(', '));
});

const config = JSON.parse(readFileSync(join(here, 'config.json'), 'utf8'));
const spec = autoSpec(catalog.tools, {
  namespace: config.namespace, displayName: config.name,
  fileExchange: true, ...config.spec, mode: undefined,
});
const {tools, workspaceMethods, table, unexposed} = generateAdapter(catalog.tools, spec);
const EXPECTED_TOOLS = [
  'js_mcp_call', 'js_reset', 'js_new_presentation', 'js_add_slide',
  'js_add_text_box', 'js_add_shape', 'js_inspect_document', 'js_inspect_slide',
  'js_render_slide', 'js_list_commands', 'js_run_command', 'js_batch',
  'js_open_presentation_file', 'js_export_file', 'js_file_put', 'js_file_get',
];
check('16 named tools, file composites derived, path tools behind js_mcp_call', () => {
  assert.deepEqual(tools.map(t => t.name), EXPECTED_TOOLS);
  assert.equal(workspaceMethods.js_export_file.path.join('.'), 'deckcraftAgent.export_file');
  const behind = unexposed.map(u => u.mcp);
  for (const n of ['open_presentation', 'save_presentation', 'export', 'screenshot',
                   'call_app', 'agent_folders', 'insert_picture_bytes', 'go_to_slide'])
    assert.ok(behind.includes(n), n);
  for (const t of tools) assert.ok(t.description.length <= 300, t.name);
});

// --- live dispatch chain (headless backend, same MCP server + tools) ---
const {methods} = await createAdapter({
  table, mcpCall: glue.mcp_call, mcpReset: glue.mcp_reset, mcpCatalog: glue.mcp_catalog,
});
// Positional bridge call by host argument name, filling sentinel defaults.
const entryOf = tool => table.entries.find(e => e.tool === tool);
const call = async (tool, named = {}) => {
  const entry = entryOf(tool);
  const positional = entry.args.map(a => {
    if (a.host in named) return named[a.host];
    if (a.sentinel === 'omit-negative') return -1;
    if (a.sentinel.startsWith('json')) return '';
    const prop = tools.find(t => t.name === tool).inputSchema.properties[a.host];
    return prop?.type === 'boolean' ? false
      : prop?.type === 'integer' || prop?.type === 'number' ? 0 : '';
  });
  const out = await methods[entry.method](...positional);
  return out.resultJson !== undefined ? JSON.parse(out.resultJson) : out;
};

await call('js_reset');
const created = await call('js_new_presentation', {theme: 'Harbor'});
check('new_presentation creates a deck', () => assert.ok(created && typeof created === 'object', JSON.stringify(created)));

await call('js_add_slide', {layout: 'titleAndContent', title: 'Adapter chain', body: 'first\nsecond'});
await call('js_add_text_box', {x: 60, y: 420, w: 420, text: 'hello from the adapter'});
await call('js_add_shape', {preset: 'roundRect', x: 620, y: 380, w: 220, h: 90, text: 'shape', fill: '#3366cc'});

const doc = await call('js_inspect_document');
check('inspect_document sees 2 slides', () => {
  assert.equal(doc.slides.length, 2, JSON.stringify(doc).slice(0, 400));
});
const slide = await call('js_inspect_slide', {index: 1});
check('inspect_slide reads back the content', () => {
  const text = JSON.stringify(slide);
  assert.ok(text.includes('Adapter chain'), text.slice(0, 400));
  assert.ok(text.includes('hello from the adapter'), text.slice(0, 400));
});

const preview = await call('js_render_slide', {slide: 1, scale: 1});
check('render_slide returns a PNG preview shape', () => {
  assert.ok(preview.pngBase64.startsWith('iVBOR'), preview.pngBase64.slice(0, 16));
  assert.ok(preview.byteLength > 1000, String(preview.byteLength));
});

const commands = await call('js_list_commands', {filter: 'slide.'});
check('list_commands filter returns slide commands', () => {
  assert.ok(Array.isArray(commands) && commands.some(c => c.id === 'slide.new'),
    JSON.stringify(commands).slice(0, 300));
});
const unfiltered = await call('js_list_commands');
check('unfiltered list_commands is summarized', () => {
  assert.ok(unfiltered.truncated && unfiltered.count > 120, JSON.stringify(unfiltered).slice(0, 300));
  console.log('   command registry:', unfiltered.count, 'commands');
});

const batch = await call('js_batch', {
  commandsJson: JSON.stringify([
    {command: 'slide.go', params: {index: 0}},
    {command: 'text.set', params: {id: 1, text: 'ignored if no such shape'}},
  ]),
  keepGoing: true,
});
check('batch runs commands in order', () => {
  assert.ok(Array.isArray(batch) && batch[0].ok, JSON.stringify(batch).slice(0, 300));
});

// Export through the file composite, then reopen the same bytes through the
// open composite: the full file-exchange round trip the agent will use.
const exported = await call('js_export_file', {name: 'chain.pptx'});
check('export_file stores pptx bytes in the exchange', () => {
  assert.equal(exported.name, 'chain.pptx');
  assert.ok(exported.byteLength > 1000, String(exported.byteLength));
});
const png = await call('js_export_file', {name: 'slide.png', slide: 1, scale: 1});
check('export_file stores png bytes', () => assert.ok(png.byteLength > 1000, String(png.byteLength)));

const reopened = await call('js_open_presentation_file', {name: 'chain.pptx'});
check('open_presentation_file reopens the exported deck', () => {
  assert.ok(reopened && typeof reopened === 'object', JSON.stringify(reopened));
});
const doc2 = await call('js_inspect_document');
check('reopened deck still has 2 slides', () => assert.equal(doc2.slides.length, 2));

const raw = await call('js_mcp_call', {
  request: JSON.stringify({jsonrpc: '2.0', id: 99, method: 'tools/list', params: {}}),
});
check('js_mcp_call reaches the raw MCP surface', () => {
  const reply = JSON.parse(raw.response);
  assert.equal(reply.result.tools.length, catalog.tools.length);
});

console.log(`\n${checks} checks passed`);
