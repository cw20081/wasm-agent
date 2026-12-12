// Typed adapter between the wasm-agent javascript bridge and PhotoCraft's
// MCP tool surface — generated, not hand-mirrored.
//
// Single source of truth: the MCP catalog (tools/list) inside the wasm
// module. This file holds only the adapter *decisions* (ADAPTER_SPEC: which
// MCP tools get a named js_* tool under the host's 16-tool limit, argument
// order, sentinel conventions, which tools stay behind js_mcp_call and why)
// plus the generator and the generic runtime dispatch.
//
// build-plugin.mjs loads the built wasm in Node, reads initialize +
// tools/list, calls generateAdapter() to derive the manifest tools /
// workspaceMethods / dispatch table, and writes dist/adapter.js = this file
// + the generated ADAPTER_TABLE export. web/index.html imports that and
// createAdapter() builds globalThis.photocraft from the table — there are no
// per-tool shell methods to drift.
//
// Drift is a build failure, not a silent bad manifest: generateAdapter()
// throws AdapterDriftError when an MCP tool the spec references is renamed
// or gone, when a property is added/removed/retyped or its required-ness
// flips, when a new MCP tool appears that the spec neither exposes nor
// lists as unexposed, or when a generated description exceeds the host's
// 300-char limit. Fix by updating ADAPTER_SPEC deliberately.

export class AdapterDriftError extends Error {
  constructor(problems) {
    super('photocraft adapter drift vs MCP tools/list:\n  - ' + problems.join('\n  - '));
    this.name = 'AdapterDriftError';
    this.problems = problems;
  }
}

const obj = (properties, required = []) =>
  ({type: 'object', properties, required, additionalProperties: false});
// The host schema language has no free-form object type (object schemas are
// closed), so engine params and generic results cross as JSON strings.
const RESULT_JSON = obj({resultJson: {type: 'string', maxLength: 4194304}}, ['resultJson']);
const PREVIEW = obj(
  {pngBase64: {type: 'string', maxLength: 8388608}, byteLength: {type: 'integer'}, note: {type: 'string'}},
  ['pngBase64', 'byteLength']);
const EXPORT_FILE = obj(
  {name: {type: 'string'}, byteLength: {type: 'integer'},
   warnings: {type: 'array', items: {type: 'string'}}},
  ['name', 'byteLength']);

// One MCP argument as exposed on the bridge, in positional order.
//   name     MCP property name (host name is the same, except JSON-string
//            arguments, which gain a Json suffix: params -> paramsJson)
//   type     expected MCP schema type; a change upstream is drift
//   sentinel how the host's all-required schema says "use the MCP default":
//            'pass'            forward as-is (required args, booleans)
//            'omit-falsy'      0 / "" omits the argument
//            'omit-empty'      "" omits the argument (strings)
//            'omit-negative'   index -1 (any negative) omits the argument
//            'json'            JSON string, parsed before the MCP call
//            'json-empty-object' JSON string; "" means {}
//   required expected MCP required-ness; a flip upstream is drift
const arg = (name, type, sentinel = 'pass', extra = {}) =>
  ({name, type, sentinel, required: false, ...extra});
const omit = (name, type, reason, extra = {}) =>
  ({name, type, reason, required: false, ...extra});

// The 16 named tools (host limit), in manifest order. kind:
//   'direct'    generated from the MCP tool of the same name (description
//               from tools/list + note, inputSchema converted)
//   'composite' adapter tool over an MCP byte tool + the file-exchange
//               store; arguments still generated from that MCP tool
//   'adapter'   adapter-owned (raw MCP passthrough, reset, file exchange);
//               schema/description declared here, no MCP counterpart
export const ADAPTER_SPEC = {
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

const HOST_DESCRIPTION_LIMIT = 300; // app/src-web/tool-registry.js bounded(description, 300)
const HOST_TOOL_LIMIT = 16;
const JSON_SENTINELS = new Set(['json', 'json-empty-object']);
const hostName = a => JSON_SENTINELS.has(a.sentinel) ? a.name + 'Json' : a.name;

// Validate one spec entry's argument accounting against its MCP tool:
// every MCP property must be exposed, injected by the adapter, or omitted
// with a reason — and each must still have the expected type/required-ness.
function checkArgs(entry, mcpTool, problems) {
  const where = entry.tool || ('extra ' + entry.method);
  const schema = mcpTool.inputSchema || {};
  if (schema.type !== 'object' || typeof schema.properties !== 'object' || !schema.properties) {
    problems.push(`${where}: MCP tool ${mcpTool.name} inputSchema is not a closed object schema`);
    return;
  }
  const props = schema.properties;
  const required = new Set(schema.required || []);
  const accounted = new Map();
  const claim = (name, what) => {
    if (accounted.has(name)) problems.push(`${where}: MCP property "${name}" accounted twice (${accounted.get(name)}, ${what})`);
    accounted.set(name, what);
  };
  const checkProp = (name, type, wantRequired, itemsType, what) => {
    claim(name, what);
    const prop = props[name];
    if (!prop) {
      problems.push(`${where}: MCP tool ${mcpTool.name} has no property "${name}" (${what}); renamed or removed upstream?`);
      return;
    }
    if (prop.type !== type)
      problems.push(`${where}: ${mcpTool.name}.${name} type is "${prop.type}", spec expects "${type}"`);
    if (itemsType && prop.items?.type !== itemsType)
      problems.push(`${where}: ${mcpTool.name}.${name} items type is "${prop.items?.type}", spec expects "${itemsType}"`);
    if (required.has(name) !== !!wantRequired)
      problems.push(`${where}: ${mcpTool.name}.${name} required=${required.has(name)}, spec expects ${!!wantRequired}`);
  };
  for (const a of entry.args || []) {
    checkProp(a.name, a.type, a.required, a.itemsType, 'exposed argument');
    if (a.sentinel.startsWith('omit-') && a.required)
      problems.push(`${where}: argument "${a.name}" omits on sentinel but is MCP-required`);
    if (JSON_SENTINELS.has(a.sentinel) && !['object', 'array'].includes(a.type))
      problems.push(`${where}: argument "${a.name}" is JSON-string encoded but MCP type is "${a.type}"`);
  }
  if (entry.file?.inject)
    checkProp(entry.file.inject, entry.file.injectType, entry.file.injectRequired, null, 'file-exchange injection');
  for (const o of entry.omit || []) checkProp(o.name, o.type, o.required, o.itemsType, 'omitted: ' + o.reason);
  for (const name of Object.keys(props))
    if (!accounted.has(name))
      problems.push(`${where}: MCP tool ${mcpTool.name} property "${name}" (${props[name].type}) is not exposed, injected, or omitted in ADAPTER_SPEC`);
}

// Convert a validated spec entry into host inputSchema + dispatch-table row.
function convertEntry(entry, mcpTool) {
  const properties = {};
  const tableArgs = [];
  for (const a of entry.args || []) {
    const host = hostName(a);
    properties[host] = JSON_SENTINELS.has(a.sentinel)
      ? {type: 'string'}
      // Fall back to the spec type when the property is missing: checkArgs
      // already recorded that drift, and generateAdapter throws it below.
      : {type: mcpTool?.inputSchema.properties[a.name]?.type ?? a.type,
         ...(a.maxLength ? {maxLength: a.maxLength} : {})};
    tableArgs.push({host, mcp: a.name, sentinel: a.sentinel || 'pass'});
  }
  return {
    // Host language: every property required, sentinels say "default".
    inputSchema: obj(properties, Object.keys(properties)),
    tableArgs,
  };
}

// mcpTools: the tools array from tools/list. Returns the manifest fragments
// and the runtime dispatch table, or throws AdapterDriftError listing every
// mismatch found.
export function generateAdapter(mcpTools, spec = ADAPTER_SPEC) {
  const problems = [];
  if (!Array.isArray(mcpTools) || !mcpTools.length)
    throw new AdapterDriftError(['tools/list returned no tools']);
  const catalog = new Map();
  for (const t of mcpTools) {
    if (catalog.has(t.name)) problems.push(`tools/list contains "${t.name}" twice`);
    catalog.set(t.name, t);
  }
  if (spec.tools.length > HOST_TOOL_LIMIT)
    problems.push(`spec declares ${spec.tools.length} tools, host limit is ${HOST_TOOL_LIMIT}`);

  const referenced = new Set();
  const tools = [];
  const workspaceMethods = {};
  const entries = [];
  const seenTools = new Set(), seenMethods = new Set();

  for (const entry of spec.tools) {
    if (seenTools.has(entry.tool)) problems.push(`duplicate tool "${entry.tool}" in spec`);
    if (seenMethods.has(entry.method)) problems.push(`duplicate method "${entry.method}" in spec`);
    seenTools.add(entry.tool); seenMethods.add(entry.method);

    let mcpTool = null;
    let description = entry.description;
    if (entry.kind === 'direct' || entry.kind === 'composite') {
      referenced.add(entry.mcp);
      mcpTool = catalog.get(entry.mcp);
      if (!mcpTool) {
        problems.push(`${entry.tool}: MCP tool "${entry.mcp}" not in tools/list (renamed or removed upstream?)`);
        continue;
      }
      checkArgs(entry, mcpTool, problems);
      if (entry.kind === 'direct') description = mcpTool.description + (entry.note || '');
    } else if (entry.kind !== 'adapter') {
      problems.push(`${entry.tool}: unknown kind "${entry.kind}"`);
      continue;
    }
    if (!description) problems.push(`${entry.tool}: no description`);
    else if (description.length > HOST_DESCRIPTION_LIMIT)
      problems.push(`${entry.tool}: description is ${description.length} chars, host limit is ${HOST_DESCRIPTION_LIMIT}; shorten the spec note`);

    const {inputSchema, tableArgs} = convertEntry(entry, mcpTool);
    tools.push({name: entry.tool, description, inputSchema,
                outputSchema: entry.output || RESULT_JSON});
    workspaceMethods[entry.tool] = {path: ['photocraft', entry.method],
                                    arguments: tableArgs.map(a => a.host)};
    entries.push({tool: entry.tool, method: entry.method, kind: entry.kind,
                  ...(entry.mcp ? {mcp: entry.mcp} : {}),
                  ...(entry.action ? {action: entry.action} : {}),
                  ...(entry.file ? {file: {mode: entry.file.mode, inject: entry.file.inject || null}} : {}),
                  ...(entry.quiet ? {quiet: true} : {}),
                  args: tableArgs});
  }

  const extras = [];
  const unexposed = [];
  for (const u of spec.unexposed || []) {
    referenced.add(u.mcp);
    const mcpTool = catalog.get(u.mcp);
    if (!mcpTool) {
      problems.push(`unexposed MCP tool "${u.mcp}" not in tools/list (renamed or removed upstream?); update ADAPTER_SPEC.unexposed`);
      continue;
    }
    unexposed.push({mcp: u.mcp, reason: u.reason});
    if (u.extra) {
      if (seenMethods.has(u.extra.method)) problems.push(`duplicate method "${u.extra.method}" in spec`);
      seenMethods.add(u.extra.method);
      checkArgs({tool: null, method: u.extra.method, args: u.extra.args, omit: u.extra.omit}, mcpTool, problems);
      const {tableArgs} = convertEntry(u.extra, mcpTool);
      extras.push({method: u.extra.method, kind: 'direct', mcp: u.mcp, extra: true, args: tableArgs});
    }
  }
  for (const name of catalog.keys())
    if (!referenced.has(name))
      problems.push(`MCP tool "${name}" is neither exposed nor listed in ADAPTER_SPEC.unexposed; decide (16-tool budget) instead of silently dropping it`);

  if (problems.length) throw new AdapterDriftError(problems);
  return {tools, workspaceMethods, unexposed,
          table: {catalog: [...catalog.keys()], entries, extras}};
}

// ---- Generic runtime dispatch (browser shell + Node tests share this) ----

const b64encode = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768)
    s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
};
const b64decode = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

// Positional bridge arguments -> named MCP arguments, applying sentinels.
function convertArgs(entry, positional) {
  const named = {};
  entry.args.forEach((a, i) => {
    const v = positional[i];
    switch (a.sentinel) {
      case 'omit-falsy': case 'omit-empty': named[a.mcp] = v || undefined; break;
      case 'omit-negative': named[a.mcp] = v >= 0 ? v : undefined; break;
      case 'json': named[a.mcp] = JSON.parse(v); break;
      case 'json-empty-object': named[a.mcp] = v ? JSON.parse(v) : {}; break;
      default: named[a.mcp] = v;
    }
  });
  return named;
}

export async function createAdapter({table, mcpCall, mcpReset, mcpCatalog, onPreview = () => {}, onStatus = () => {}}) {
  const files = new Map(); // name -> Uint8Array (file-exchange store)
  let nextId = 0;
  const rpc = async (method, params) => {
    const reply = JSON.parse(await mcpCall(JSON.stringify({jsonrpc: '2.0', id: ++nextId, method, params})));
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  // One MCP tools/call; image content becomes the preview shape, everything
  // else returns structuredContent (or the parsed text content).
  // initialize is queued for the editor's next frame like every other MCP
  // message, so it must not block adapter startup: the host validates the
  // plugin in a hidden frame where eframe may not run frames at all. The
  // catalog export (no session access) covers the drift check at startup;
  // initialize runs lazily before the first tool call, in the same frame
  // batch as that call.
  let initPromise = null;
  const ensureInitialized = () => initPromise ??= rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: {name: 'wasm-agent', version: '0'}});
  const rawTool = async (name, args) => {
    await ensureInitialized();
    const clean = {};
    for (const [k, v] of Object.entries(args || {})) if (v !== undefined && v !== null) clean[k] = v;
    const result = await rpc('tools/call', {name, arguments: clean});
    const text = result.content?.find(c => c.type === 'text')?.text;
    if (result.isError) throw new Error(text || (name + ' failed'));
    const image = result.content?.find(c => c.type === 'image');
    if (image) {
      onPreview(image.data);
      return {pngBase64: image.data, byteLength: Math.floor(image.data.length * 3 / 4), note: text || ''};
    }
    return result.structuredContent ?? (text ? JSON.parse(text) : {});
  };
  // Generic MCP results cross the bridge as a JSON string in {resultJson};
  // the preview shape already fits the host schema and passes through.
  const tool = async (name, args) => {
    const value = await rawTool(name, args);
    return value && typeof value === 'object' && 'pngBase64' in value
      ? value
      : {resultJson: JSON.stringify(value)};
  };

  const dispatch = async (entry, positional) => {
    if (entry.kind === 'adapter') {
      switch (entry.action) {
        case 'mcp_call': return {response: await mcpCall(positional[0])};
        case 'reset':
          await mcpReset(); files.clear(); onPreview(null);
          return {reset: true};
        case 'file_put': {
          const [name, offset, data, eof] = positional;
          const chunk = b64decode(data || '');
          const existing = files.get(name) || new Uint8Array(0);
          const grown = new Uint8Array(Math.max(existing.length, offset + chunk.length));
          grown.set(existing); grown.set(chunk, offset);
          files.set(name, grown);
          return {name, stored: grown.length, eof: !!eof};
        }
        case 'file_get': {
          const [name, offset] = positional;
          const bytes = files.get(name);
          if (!bytes) throw new Error('no such exchanged file: ' + name);
          const chunk = bytes.subarray(offset, offset + 12288);
          return {data: b64encode(chunk), eof: offset + chunk.length >= bytes.length};
        }
        default: throw new Error('unknown adapter action: ' + entry.action);
      }
    }
    const named = convertArgs(entry, positional);
    if (entry.kind === 'composite' && entry.file?.mode === 'in') {
      const bytes = files.get(named.name);
      if (!bytes) throw new Error('no such exchanged file: ' + named.name + ' (send_file first)');
      named[entry.file.inject] = b64encode(bytes);
      return tool(entry.mcp, named);
    }
    if (entry.kind === 'composite' && entry.file?.mode === 'out') {
      const out = await rawTool(entry.mcp, named);
      files.set(named.name, b64decode(out.dataBase64));
      return {name: named.name, byteLength: out.byteLength, warnings: out.warnings};
    }
    return tool(entry.mcp, named);
  };

  // The table was generated from this catalog at build time; if the wasm
  // module was swapped afterwards, fail loudly instead of dispatching wrong.
  // Prefer the synchronous catalog export: initialize/tools-list queue for
  // an editor frame, which a hidden validation frame may never run.
  let serverInfo, liveTools;
  if (mcpCatalog) {
    const catalog = JSON.parse(mcpCatalog());
    serverInfo = catalog.serverInfo;
    liveTools = catalog.tools.map(t => t.name);
  } else {
    serverInfo = (await ensureInitialized()).serverInfo;
    liveTools = (await rpc('tools/list', {})).tools.map(t => t.name);
  }
  const drift = [
    ...table.catalog.filter(n => !liveTools.includes(n)).map(n => n + ' missing'),
    ...liveTools.filter(n => !table.catalog.includes(n)).map(n => n + ' unexpected'),
  ];
  if (drift.length)
    throw new Error('photocraft adapter table does not match wasm tools/list: ' + drift.join(', ') +
                    ' (rebuild the plugin)');

  const photocraft = {};
  for (const entry of [...table.entries, ...table.extras]) {
    photocraft[entry.method] = async (...positional) => {
      const out = await dispatch(entry, positional);
      if (!entry.quiet)
        onStatus(entry.method + ' ok\n' + JSON.stringify(out).slice(0, 600));
      return out;
    };
  }
  return {photocraft, serverInfo, toolNames: liveTools, files};
}
