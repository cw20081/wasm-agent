// Rerunnable checks for the generic MCP adapter.
//
//   node tools/mcp-adapter/adapter.test.mjs
//
// Needs: demo-notes built (cargo + wasm-bindgen + build-plugin.mjs, see
// README) and, for the PhotoCraft auto-spec section, the PhotoCraft
// package pkg + .test-pkg from apps/photocraft/build-plugin.mjs (package
// in $TMPDIR/wasm-agent-plugins/photocraft or apps/photocraft/dist;
// PHOTOCRAFT_PLUGIN_DIST overrides). The synthetic
// section is shaped like DeckCraft's catalog as read from its
// crates/mcp/src/tools.rs (24 tools, camelCase args, oneOf, nested
// objects) — it proves the generator handles that shape; it is not a live
// DeckCraft run.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {autoSpec, createAdapter, generateAdapter, summarizeLargeList} from './adapter.mjs';

const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const tool = (name, properties, required = [], description = name + ' tool.') => ({
  name, description,
  inputSchema: {type: 'object', properties, required, additionalProperties: false},
});
const str = {type: 'string'}, int = {type: 'integer'}, num = {type: 'number'},
      bool = {type: 'boolean'};

// ---- Synthetic DeckCraft-shaped catalog: budget, inference, truncation ----
{
  const catalog = [
    tool('list_commands', {filter: str}),
    tool('run_command', {command: str, params: {type: 'object'}}, ['command']),
    tool('batch', {commands: {type: 'array', items: {type: 'object'}}, keepGoing: bool},
         ['commands']),
    tool('new_presentation', {theme: str, blank: bool}),
    tool('open_presentation', {path: str}, ['path']),
    tool('save_presentation', {path: str}),
    tool('export', {path: str, format: str, slide: int, all: bool, scale: num,
                    width: {oneOf: [{type: 'integer'}, {type: 'string'}]},
                    slides: {type: 'array', items: {type: 'integer'}}}, ['path'],
         'Export slides. ' + 'x'.repeat(400)),
    tool('inspect_document', {}),
    tool('inspect_slide', {index: int}),
    tool('render_slide', {slide: int, scale: num, edit: bool}),
    tool('add_slide', {layout: str, title: str, body: str}),
    tool('go_to_slide', {index: int}, ['index']),
    tool('add_shape', {preset: str, x: num, y: num, w: num, h: num, text: str, fill: str},
         ['preset', 'x', 'y', 'w', 'h']),
    tool('add_text_box', {x: num, y: num, w: num, h: num, text: str, size: num},
         ['x', 'y', 'w', 'text']),
    tool('set_text', {id: int, text: str}, ['id', 'text']),
    tool('insert_picture', {path: str, data: str, name: str, x: num, y: num}),
    tool('insert_table', {rows: int, cols: int,
                          data: {type: 'array', items: {type: 'array'}}}, ['rows', 'cols']),
    tool('insert_chart', {type: str, title: str,
                          categories: {type: 'array', items: str},
                          series: {type: 'array', items: {type: 'object'}}}),
    tool('select', {ids: {type: 'array', items: int}}, ['ids']),
    tool('pointer', {events: {type: 'array', items: {type: 'object'}},
                     mods: {type: 'object', properties: {shift: bool}}}, ['events']),
    tool('select_tool', {tool: str, preset: str}, ['tool']),
    tool('key', {key: str, mods: {type: 'object', properties: {cmd: bool}}}, ['key']),
    tool('type_text', {text: str}, ['text']),
    tool('screenshot', {}),
    tool('call_app', {method: str, params: {type: 'object'}}, ['method']),
    tool('agent_folders', {}),
  ];
  const spec = autoSpec(catalog, {namespace: 'deckcraft', displayName: 'DeckCraft',
                                  priority: ['inspect_document', 'render_slide']});
  const generated = generateAdapter(catalog, spec);
  ok('auto: 24-tool catalog fits the 16 budget, rest behind js_mcp_call', () => {
    assert.equal(generated.tools.length, 16);
    assert.equal(generated.unexposed.length, catalog.length - 12);
    assert.equal(generated.table.extras.length, generated.unexposed.length);
    assert.equal(generated.tools[0].name, 'js_mcp_call');
    assert.ok(generated.tools.some(t => t.name === 'js_inspect_document'));
    assert.ok(generated.tools.some(t => t.name === 'js_file_put'));
  });
  ok('auto: sentinel/JSON inference matches the explicit-spec conventions', () => {
    const entry = mcp => generated.table.entries.find(e => e.mcp === mcp);
    const argOf = (mcp, name) => entry(mcp).args.find(a => a.mcp === name);
    assert.equal(argOf('inspect_slide', 'index')?.sentinel ?? 'unexposed', 'omit-negative');
    assert.equal(argOf('run_command', 'params').sentinel, 'json-empty-object');
    assert.equal(argOf('run_command', 'params').host, 'paramsJson');
    assert.equal(argOf('batch', 'commands').sentinel, 'json');
    assert.equal(argOf('list_commands', 'filter').sentinel, 'omit-empty');
    assert.equal(argOf('new_presentation', 'blank').sentinel, 'pass');
    const exp = generated.tools.find(t => t.name === 'js_export');
    assert.ok(exp.description.length <= 300, 'long description truncated');
    assert.equal(exp.inputSchema.properties.width.type, 'string', 'oneOf crosses as string');
    const render = generated.tools.find(t => t.name === 'js_render_slide');
    assert.ok(render.outputSchema.properties.pngBase64, 'render_* gets preview output');
    for (const t of generated.tools) {
      assert.deepEqual([...t.inputSchema.required].sort(),
                       Object.keys(t.inputSchema.properties).sort(), t.name);
    }
  });
}

// ---- Host tool-name limit: long MCP names need a short alias ----
{
  const catalog = [
    tool('open_presentation_bytes', {name: str, dataBase64: str}, ['name', 'dataBase64']),
    tool('inspect_document', {}),
  ];
  ok('auto: toolNames alias keeps host names within 24 chars', () => {
    const generated = generateAdapter(catalog, autoSpec(catalog, {
      namespace: 'deckcraft', displayName: 'DeckCraft',
      toolNames: {open_presentation_bytes: 'js_open_file'},
    }));
    assert.ok(generated.tools.some(t => t.name === 'js_open_file'));
    assert.ok(generated.tools.every(t => t.name.length <= 24));
  });
  ok('auto: over-long derived tool name fails the build', () => {
    assert.throws(
      () => generateAdapter(catalog, autoSpec(catalog, {
        namespace: 'deckcraft', displayName: 'DeckCraft'})),
      /host tool names must match/);
  });
}

// ---- Second real MCP wasm module: demo-notes, zero hand-written spec ----
{
  const demo = join(here, 'demo-notes');
  assert.ok(existsSync(join(demo, 'dist/manifest.json')),
            'build demo-notes first (see README)');
  const manifest = JSON.parse(readFileSync(join(demo, 'dist/manifest.json'), 'utf8'));
  const glue = await import(pathToFileURL(join(demo, 'dist/pkg/notes_mcp_wasm.js')).href);
  await glue.default({module_or_path: readFileSync(join(demo, 'dist/pkg/notes_mcp_wasm_bg.wasm'))});
  const shipped = await import(pathToFileURL(join(demo, 'dist/adapter.js')).href);
  const {notes, serverInfo, toolNames} = await createAdapter({
    table: shipped.ADAPTER_TABLE,
    mcpCall: glue.mcp_call, mcpReset: glue.mcp_reset, mcpCatalog: glue.mcp_catalog,
  });
  const parse = out => JSON.parse(out.resultJson);
  ok('demo-notes: manifest generated from catalog + 1-line file config', () => {
    assert.equal(serverInfo.name, 'notes-mcp');
    assert.equal(toolNames.length, 8);
    assert.deepEqual(manifest.tools.map(t => t.name),
      ['js_mcp_call', 'js_reset', 'js_note_create', 'js_note_list', 'js_note_get',
       'js_note_update', 'js_note_delete', 'js_note_import_file', 'js_note_export_file',
       'js_stats', 'js_file_put', 'js_file_get']);
    const create = manifest.tools.find(t => t.name === 'js_note_create');
    assert.ok(create.description.length <= 300);
    // Required first, then optional in schema order (serde_json sorts
    // property names alphabetically without preserve_order).
    assert.deepEqual(Object.keys(create.inputSchema.properties),
                     ['title', 'body', 'pinned', 'tagsJson']);
    assert.equal(manifest.workspaceMethods.js_note_create.path[0], 'notes');
  });
  await notes.reset();
  const a = parse(await notes.note_create('Shopping', 'milk, eggs', true, '["home"]'));
  const b = parse(await notes.note_create('Ideas', 'generic adapter', false, ''));
  ok('demo-notes: create with tagsJson + sentinel defaults', () => {
    assert.equal(a.id, 1); assert.deepEqual(a.tags, ['home']); assert.equal(a.pinned, true);
    assert.equal(b.id, 2); assert.deepEqual(b.tags, []);
  });
  {
    const list = parse(await notes.note_list(0, '', 'title'));
    assert.deepEqual(list.notes.map(n => n.title), ['Shopping', 'Ideas'], 'pinned first');
    const byInt = parse(await notes.note_list(0, 'adapter', '1'));
    assert.deepEqual(byInt.notes.map(n => n.id), [2], 'oneOf sort accepts integer JSON');
    const got = parse(await notes.note_get(1));
    assert.equal(got.body, 'milk, eggs');
    passed++; console.log('ok - demo-notes: list/search/oneOf/get through generated tools');
  }
  {
    const upd = parse(await notes.note_update(2, 'generic adapter, proven', false, ''));
    assert.equal(upd.body, 'generic adapter, proven');
    // File composite in: send_file equivalent (file_put chunks), then import.
    const text = Buffer.from('Imported note\nfrom the file exchange\n');
    await notes.file_put('import.txt', 0, text.toString('base64'), true);
    const imported = parse(await notes.note_import_file('import.txt'));
    assert.equal(imported.title, 'Imported note');
    // File composite out: export, then read back via file_get.
    const exported = await notes.note_export_file('notes.txt');
    assert.ok(exported.byteLength > 0);
    let data = '', offset = 0, eof = false;
    while (!eof) {
      const chunk = await notes.file_get('notes.txt', offset);
      data += chunk.data;
      offset += Buffer.from(chunk.data, 'base64').length;
      eof = chunk.eof;
    }
    assert.match(Buffer.from(data, 'base64').toString(), /Shopping/);
    assert.equal(parse(await notes.stats()).count, 3);
    assert.equal(parse(await notes.note_delete(1)).deleted, 1);
    await assert.rejects(() => notes.note_get(1), /no note 1/);
    passed++; console.log('ok - demo-notes: update, file import/export composites, delete');
  }
  {
    await notes.reset();
    assert.equal(parse(await notes.stats()).count, 0);
    passed++; console.log('ok - demo-notes: reset');
  }
}

// ---- PhotoCraft catalog through autoSpec (no ADAPTER_SPEC at all) ----
{
  const pc = join(here, 'apps/photocraft');
  const built = join(tmpdir(), 'wasm-agent-plugins', 'photocraft');
  const pcDist = process.env.PHOTOCRAFT_PLUGIN_DIST ||
    (existsSync(join(built, 'manifest.json')) ? built : join(pc, 'dist'));
  const uiGlue = await import(pathToFileURL(join(pcDist, 'pkg/photocraft_web.js')).href);
  await uiGlue.default({module_or_path: readFileSync(join(pcDist, 'pkg/photocraft_web_bg.wasm'))});
  const catalog = JSON.parse(uiGlue.mcp_catalog());
  const spec = autoSpec(catalog.tools, {
    namespace: 'photocraft', displayName: 'PhotoCraft',
    priority: ['session_list', 'doc_new', 'doc_inspect', 'render_preview',
               'command_list', 'command_run', 'command_batch', 'doc_select', 'doc_close'],
    fileTools: {doc_export_bytes: {mode: 'out', tool: 'js_doc_export_file',
                                   method: 'doc_export_file'}},
    argOrder: {doc_new: ['width', 'height', 'background', 'name', 'mode', 'depth'],
               render_preview: ['max_side', 'index'],
               command_batch: ['steps', 'stop_on_error']},
  });
  const generated = generateAdapter(catalog.tools, spec);
  ok('photocraft auto: same 16 slots, composites auto-detected/configured', () => {
    assert.equal(generated.tools.length, 16);
    const names = generated.tools.map(t => t.name);
    for (const n of ['js_doc_new', 'js_command_run', 'js_render_preview',
                     'js_doc_open_file', 'js_doc_place_file', 'js_doc_export_file'])
      assert.ok(names.includes(n), n);
    assert.deepEqual(generated.unexposed.map(u => u.mcp), ['jobs_list', 'jobs_cancel']);
  });
  // Dispatch the auto table against the headless host of the same core.
  const glue = await import(pathToFileURL(join(pc, '.test-pkg/photocraft_agent_wasm.js')).href);
  await glue.default({module_or_path: readFileSync(join(pc, '.test-pkg/photocraft_agent_wasm_bg.wasm'))});
  const {photocraft} = await createAdapter({
    table: generated.table, mcpCall: glue.mcp_call, mcpReset: glue.mcp_reset,
    mcpCatalog: uiGlue.mcp_catalog,
  });
  const parse = out => JSON.parse(out.resultJson);
  await photocraft.reset();
  parse(await photocraft.doc_new(320, 240, 'white', 'AutoSpec', '', 0));
  const batch = parse(await photocraft.command_batch(JSON.stringify([
    {id: 'layer.new.layer', params: {name: 'Ink'}},
    {id: 'paint.stroke', params: {points: [[10, 10, 1], [300, 220, 1]], size: 18, color: '#cc2222'}},
  ]), true));
  const preview = await photocraft.render_preview(160, -1);
  ok('photocraft auto: real document chain through the auto-generated table', () => {
    assert.equal(batch.completed, 2, JSON.stringify(batch));
    assert.ok(preview.pngBase64.length > 100);
  });
  await photocraft.reset();
}

ok('large id lists are summarized; small/filtered lists pass through', () => {
  const big = Array.from({length: 960}, (_, i) =>
    ({id: (i % 2 ? 'paint.' : 'layer.') + 'cmd' + i, label: 'Cmd ' + i, enabled: true}));
  const summary = summarizeLargeList(big);
  assert.equal(summary.count, 960);
  assert.equal(summary.truncated, true);
  assert.equal(summary.groups.paint, 480);
  assert.equal(summary.sampleIds.length, 50);
  assert.ok(JSON.stringify(summary).length < JSON.stringify(big).length / 10);
  const small = big.slice(0, 3);
  assert.equal(summarizeLargeList(small), small);
  const noIds = Array.from({length: 500}, (_, i) => ({name: 'n' + i}));
  assert.equal(summarizeLargeList(noIds), noIds);
});

console.log(`\n${passed} checks passed`);
