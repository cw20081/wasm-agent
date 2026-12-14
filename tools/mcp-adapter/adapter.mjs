// Generic typed adapter: any wasm module exposing an MCP tool surface
// (initialize / tools/list / tools/call over a JSON-RPC string channel)
// becomes a wasm-agent workspace plugin with named, typed js_* tools.
//
// This file is app-agnostic. A per-app integration supplies only:
//   1. the built wasm package (glue + wasm) whose exports include
//      mcp_call(jsonRpcString) -> replyString (sync or Promise),
//      optionally mcp_catalog() -> JSON string {serverInfo, tools}
//      (synchronous catalog, for startup drift checks in hidden frames)
//      and mcp_reset();
//   2. a shell index.html that loads the wasm and calls createAdapter();
//   3. a small config (namespace, display name, optional tool selection /
//      file-tool mapping) — see autoSpec() and build-plugin.mjs.
//
// Two ways to decide the named surface, both ending in the same spec shape:
//   - autoSpec(mcpTools, config): derive everything from tools/list.
//     Reserved adapter tools (js_mcp_call, js_reset, js_file_put/get) take
//     their slots first; MCP tools fill the remaining host budget in
//     config priority / catalog order; the rest stay reachable through
//     js_mcp_call and as unadvertised shell methods. Argument sentinels,
//     JSON-string encoding, description truncation and *_bytes file
//     composites are inferred from the schemas (rules below).
//   - an explicit spec (see tools/mcp-adapter/apps/photocraft/web/adapter.mjs): the app
//     pins which tools get slots, sentinel choices and omission reasons.
//     generateAdapter() then fails the build on any drift vs tools/list.
//
// Host constraints this adapts to (app/src-web/tool-registry.js):
// at most 16 tools per plugin, tool names are identifiers of at most 24
// chars (js_ prefix included), descriptions <= 300 chars, input schemas are
// closed objects with every property required and no free-form object type.
// So MCP-optional arguments cross with sentinels (0 / "" / -1 = default)
// and object/array arguments cross as JSON strings (params -> paramsJson);
// generic results cross as {resultJson}, image content as a preview shape.

export class AdapterDriftError extends Error {
  constructor(problems, displayName = 'MCP') {
    super(`${displayName} adapter drift vs MCP tools/list:\n  - ` + problems.join('\n  - '));
    this.name = 'AdapterDriftError';
    this.problems = problems;
  }
}

export const HOST_TOOL_LIMIT = 16;
export const HOST_TOOL_NAME_LIMIT = 24;
export const HOST_DESCRIPTION_LIMIT = 300;

export const obj = (properties, required = []) =>
  ({type: 'object', properties, required, additionalProperties: false});
// The host schema language has no free-form object type (object schemas are
// closed), so engine params and generic results cross as JSON strings.
export const RESULT_JSON = obj({resultJson: {type: 'string', maxLength: 4194304}}, ['resultJson']);
export const PREVIEW = obj(
  {pngBase64: {type: 'string', maxLength: 8388608}, byteLength: {type: 'integer'}, note: {type: 'string'}},
  ['pngBase64', 'byteLength']);
export const EXPORT_FILE = obj(
  {name: {type: 'string'}, byteLength: {type: 'integer'},
   warnings: {type: 'array', items: {type: 'string'}}},
  ['name', 'byteLength']);

// One MCP argument as exposed on the bridge, in positional order.
//   name     MCP property name (host name is the same, except JSON-string
//            arguments, which gain a Json suffix: params -> paramsJson)
//   type     expected MCP schema type ('any' for oneOf/anyOf/untyped);
//            a change upstream is drift in explicit-spec mode
//   sentinel how the host's all-required schema says "use the MCP default":
//            'pass'              forward as-is (required args, booleans)
//            'omit-falsy'        0 / "" omits the argument
//            'omit-empty'        "" omits the argument (strings)
//            'omit-negative'     index -1 (any negative) omits the argument
//            'json'              JSON string, parsed before the MCP call
//            'json-empty-object' JSON string; "" means {}
//            'json-empty-array'  JSON string; "" means [] / omit
//            'json-or-string'    "" omits; JSON-parsed when possible, else
//                                the raw string (oneOf integer|string etc.)
//   required expected MCP required-ness; a flip upstream is drift
export const arg = (name, type, sentinel = 'pass', extra = {}) =>
  ({name, type, sentinel, required: false, ...extra});
export const omit = (name, type, reason, extra = {}) =>
  ({name, type, reason, required: false, ...extra});

const JSON_SENTINELS = new Set(['json', 'json-empty-object', 'json-empty-array']);
const hostName = a => JSON_SENTINELS.has(a.sentinel) ? a.name + 'Json' : a.name;

// ---- autoSpec: derive a spec from tools/list + a small config ----

const INDEX_LIKE = /(^|_)(index|slide|page|frame)$/i;

function inferArg(name, prop, required) {
  const type = prop?.type || 'any';
  const itemsType = prop?.items?.type;
  const extra = {required, ...(itemsType ? {itemsType} : {})};
  if (type === 'any') return arg(name, 'any', 'json-or-string', extra);
  if (type === 'object') return arg(name, type, required ? 'json' : 'json-empty-object', extra);
  if (type === 'array') return arg(name, type, required ? 'json' : 'json-empty-array', extra);
  if (required) return arg(name, type, 'pass', extra);
  if (type === 'string') return arg(name, type, 'omit-empty', extra);
  if (type === 'integer' || type === 'number')
    return arg(name, type, INDEX_LIKE.test(name) ? 'omit-negative' : 'omit-falsy', extra);
  return arg(name, type, 'pass', extra); // boolean and anything else
}

function inferArgs(mcpTool, skip = new Set(), argOrder = null) {
  const props = mcpTool.inputSchema?.properties || {};
  const required = new Set(mcpTool.inputSchema?.required || []);
  // Required arguments first, then optional, each in schema order. Schema
  // order itself depends on the server: serde_json without preserve_order
  // sorts property names alphabetically, so config.argOrder can pin a
  // friendlier positional order per tool. (Agents call by name; order only
  // fixes the internal positional bridge mapping.)
  const names = Object.keys(props).filter(name => !skip.has(name));
  const rank = name => {
    const pinned = argOrder?.indexOf(name);
    if (pinned !== undefined && pinned >= 0) return pinned;
    return 1000 + (required.has(name) ? 0 : 100) + names.indexOf(name);
  };
  return names.sort((a, b) => rank(a) - rank(b))
    .map(name => inferArg(name, props[name], required.has(name)));
}

const BASE64_PROPS = ['dataBase64', 'data_base64', 'base64', 'data'];

// config: {
//   namespace, displayName,          // shell global + human name
//   fileExchange = true,             // reserve js_file_put/js_file_get
//   reset = true,                    // reserve js_reset (needs mcp_reset)
//   priority = [],                   // MCP names first, in this order
//   exclude = [],                    // MCP names never given a named tool
//   previewTools = null,             // names returning image content
//                                    // (default: /preview|render|screenshot/)
//   fileTools = {},                  // mcp name -> {mode:'in'|'out', tool?,
//                                    //   method?, inject?, keyArg?, out?,
//                                    //   description?}
//   notes = {},                      // mcp name -> description suffix
//   toolNames = {},                  // mcp name -> host js_* name override
//                                    // (host identifiers are <= 24 chars,
//                                    // so long MCP names need a short alias)
//   argOrder = {},                   // mcp name -> pinned argument order
//   maxTools = HOST_TOOL_LIMIT,
// }
export function autoSpec(mcpTools, config = {}) {
  const {
    namespace = 'mcp', displayName = namespace,
    fileExchange = true, reset = true,
    priority = [], exclude = [], previewTools = null,
    fileTools = {}, notes = {}, toolNames = {}, argOrder = {}, maxTools = HOST_TOOL_LIMIT,
  } = config;
  const isPreview = name => previewTools
    ? previewTools.includes(name)
    : /(preview|render|screenshot)/i.test(name);

  const tools = [
    {tool: 'js_mcp_call', method: 'mcp_call', kind: 'adapter', action: 'mcp_call',
     description: `Raw MCP JSON-RPC to the ${displayName} wasm module; reply returned. Prefer the semantic js_* tools; use this for initialize, tools/list, resources/read, unnamed tools.`,
     args: [{name: 'request', type: 'string'}],
     output: obj({response: {type: 'string', maxLength: 4194304}}, ['response'])},
  ];
  if (reset) tools.push(
    {tool: 'js_reset', method: 'reset', kind: 'adapter', action: 'reset',
     description: `Reset the ${displayName} session in the live editor to empty.`,
     args: [], output: obj({reset: {type: 'boolean'}}, ['reset'])});
  const fileSlots = fileExchange ? 2 : 0;
  const budget = Math.max(0, maxTools - tools.length - fileSlots);

  const byName = new Map(mcpTools.map(t => [t.name, t]));
  const ordered = [
    ...priority.filter(n => byName.has(n)),
    ...mcpTools.map(t => t.name).filter(n => !priority.includes(n)),
  ].filter(n => !exclude.includes(n));

  const unexposed = [];
  let named = 0;
  for (const name of ordered) {
    const mcpTool = byName.get(name);
    // File composite: configured, or auto-detected *_bytes with a required
    // base64 payload and a name argument to key the file store by.
    let file = fileTools[name] || null;
    if (!file && fileExchange && /_bytes$/.test(name)) {
      const props = mcpTool.inputSchema?.properties || {};
      const required = new Set(mcpTool.inputSchema?.required || []);
      const inject = BASE64_PROPS.find(p => props[p]?.type === 'string' && required.has(p));
      if (inject && props.name?.type === 'string')
        file = {mode: 'in', inject, injectType: 'string', injectRequired: true};
    }
    if (named >= budget) {
      unexposed.push({mcp: name,
        reason: `host ${maxTools}-tool budget; reachable via js_mcp_call`,
        extra: {method: name, args: inferArgs(mcpTool, new Set(), argOrder[name])}});
      continue;
    }
    named++;
    if (file) {
      const base = name.replace(/_bytes$/, '');
      tools.push({
        tool: file.tool || toolNames[name] || `js_${base}_file`, method: file.method || `${base}_file`,
        kind: 'composite', mcp: name, truncateDescription: true,
        description: file.description ||
          `${mcpTool.description || name} File bytes move through the file exchange (send_file first). Returns JSON.`,
        file: {mode: file.mode, inject: file.inject || null,
               injectType: file.injectType || 'string',
               injectRequired: !!file.injectRequired,
               keyArg: file.keyArg || 'name', out: file.out || null},
        ...(file.mode === 'out' ? {output: EXPORT_FILE} : {}),
        args: inferArgs(mcpTool, new Set(file.inject ? [file.inject] : []), argOrder[name]),
      });
    } else {
      tools.push({
        tool: toolNames[name] || `js_${name}`, method: name, kind: 'direct', mcp: name,
        truncateDescription: true,
        note: notes[name] || (isPreview(name)
          ? ' Returns an image preview block with byteLength and note.'
          : ' Returns JSON.'),
        ...(isPreview(name) ? {output: PREVIEW} : {}),
        args: inferArgs(mcpTool, new Set(), argOrder[name]),
      });
    }
  }
  for (const name of exclude) {
    if (!byName.has(name)) continue;
    unexposed.push({mcp: name, reason: 'excluded by adapter config; reachable via js_mcp_call',
                    extra: {method: name, args: inferArgs(byName.get(name), new Set(), argOrder[name])}});
  }
  if (fileExchange) tools.push(
    {tool: 'js_file_put', method: 'file_put', kind: 'adapter', action: 'file_put', quiet: true,
     description: 'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
     args: [{name: 'name', type: 'string', maxLength: 255}, {name: 'offset', type: 'integer'},
            {name: 'data', type: 'string', maxLength: 16384}, {name: 'eof', type: 'boolean'}],
     output: obj({name: {type: 'string'}, stored: {type: 'integer'}, eof: {type: 'boolean'}},
                 ['name', 'stored'])},
    {tool: 'js_file_get', method: 'file_get', kind: 'adapter', action: 'file_get', quiet: true,
     description: 'File exchange protocol. Prefer the plugin management send_file and receive_file tools for workspace paths.',
     args: [{name: 'name', type: 'string', maxLength: 255}, {name: 'offset', type: 'integer'}],
     output: obj({data: {type: 'string', maxLength: 16384}, eof: {type: 'boolean'}}, ['data', 'eof'])});
  return {namespace, displayName, tools, unexposed};
}

// ---- generateAdapter: spec + tools/list -> manifest fragments + table ----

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
    if (type !== 'any' && prop.type !== type)
      problems.push(`${where}: ${mcpTool.name}.${name} type is "${prop.type}", spec expects "${type}"`);
    if (itemsType && prop.items?.type !== itemsType)
      problems.push(`${where}: ${mcpTool.name}.${name} items type is "${prop.items?.type}", spec expects "${itemsType}"`);
    if (required.has(name) !== !!wantRequired)
      problems.push(`${where}: ${mcpTool.name}.${name} required=${required.has(name)}, spec expects ${!!wantRequired}`);
  };
  for (const a of entry.args || []) {
    checkProp(a.name, a.type, a.required, a.itemsType, 'exposed argument');
    if ((a.sentinel || 'pass').startsWith('omit-') && a.required)
      problems.push(`${where}: argument "${a.name}" omits on sentinel but is MCP-required`);
    if (JSON_SENTINELS.has(a.sentinel) && !['object', 'array'].includes(a.type))
      problems.push(`${where}: argument "${a.name}" is JSON-string encoded but MCP type is "${a.type}"`);
  }
  if (entry.file?.inject)
    checkProp(entry.file.inject, entry.file.injectType, entry.file.injectRequired, null, 'file-exchange injection');
  for (const o of entry.omit || []) checkProp(o.name, o.type, o.required, o.itemsType, 'omitted: ' + o.reason);
  for (const name of Object.keys(props))
    if (!accounted.has(name))
      problems.push(`${where}: MCP tool ${mcpTool.name} property "${name}" (${props[name].type}) is not exposed, injected, or omitted in the adapter spec`);
}

// Convert a validated spec entry into host inputSchema + dispatch-table row.
function convertEntry(entry, mcpTool) {
  const properties = {};
  const tableArgs = [];
  for (const a of entry.args || []) {
    const host = hostName(a);
    const mcpType = mcpTool?.inputSchema.properties[a.name]?.type ?? a.type;
    properties[host] = (JSON_SENTINELS.has(a.sentinel) || a.type === 'any' || !mcpType)
      ? {type: 'string', ...(a.maxLength ? {maxLength: a.maxLength} : {})}
      : {type: mcpType, ...(a.maxLength ? {maxLength: a.maxLength} : {})};
    tableArgs.push({host, mcp: a.name, sentinel: a.sentinel || 'pass'});
  }
  return {
    // Host language: every property required, sentinels say "default".
    inputSchema: obj(properties, Object.keys(properties)),
    tableArgs,
  };
}

// mcpTools: the tools array from tools/list. spec: explicit spec or the
// result of autoSpec(). Returns the manifest fragments and the runtime
// dispatch table, or throws AdapterDriftError listing every mismatch.
export function generateAdapter(mcpTools, spec) {
  const displayName = spec.displayName || spec.namespace || 'MCP';
  const namespace = spec.namespace || 'mcp';
  const problems = [];
  if (!Array.isArray(mcpTools) || !mcpTools.length)
    throw new AdapterDriftError(['tools/list returned no tools'], displayName);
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
    if (!/^js_[a-z][a-z0-9_]*$/.test(entry.tool || '') ||
        entry.tool.length > HOST_TOOL_NAME_LIMIT || entry.tool.includes('__'))
      problems.push(`tool "${entry.tool}": host tool names must match /^js_[a-z][a-z0-9_]*$/, ` +
                    `be <= ${HOST_TOOL_NAME_LIMIT} chars and contain no "__" ` +
                    '(set spec.toolNames / fileTools tool to a short alias)');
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
      if (entry.kind === 'direct') description = (mcpTool.description || entry.mcp) + (entry.note || '');
    } else if (entry.kind !== 'adapter') {
      problems.push(`${entry.tool}: unknown kind "${entry.kind}"`);
      continue;
    }
    if (!description) problems.push(`${entry.tool}: no description`);
    else if (description.length > HOST_DESCRIPTION_LIMIT) {
      if (entry.truncateDescription)
        description = description.slice(0, HOST_DESCRIPTION_LIMIT - 1).trimEnd() + '…';
      else
        problems.push(`${entry.tool}: description is ${description.length} chars, host limit is ${HOST_DESCRIPTION_LIMIT}; shorten the spec note`);
    }

    const {inputSchema, tableArgs} = convertEntry(entry, mcpTool);
    tools.push({name: entry.tool, description, inputSchema,
                outputSchema: entry.output || RESULT_JSON});
    workspaceMethods[entry.tool] = {path: [namespace, entry.method],
                                    arguments: tableArgs.map(a => a.host)};
    entries.push({tool: entry.tool, method: entry.method, kind: entry.kind,
                  ...(entry.mcp ? {mcp: entry.mcp} : {}),
                  ...(entry.action ? {action: entry.action} : {}),
                  ...(entry.file ? {file: {mode: entry.file.mode,
                                            inject: entry.file.inject || null,
                                            keyArg: entry.file.keyArg || 'name',
                                            out: entry.file.out || null}} : {}),
                  ...(entry.quiet ? {quiet: true} : {}),
                  args: tableArgs});
  }

  const extras = [];
  const unexposed = [];
  for (const u of spec.unexposed || []) {
    referenced.add(u.mcp);
    const mcpTool = catalog.get(u.mcp);
    if (!mcpTool) {
      problems.push(`unexposed MCP tool "${u.mcp}" not in tools/list (renamed or removed upstream?); update the adapter spec`);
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
      problems.push(`MCP tool "${name}" is neither exposed nor listed as unexposed; decide (${HOST_TOOL_LIMIT}-tool budget) instead of silently dropping it`);

  if (problems.length) throw new AdapterDriftError(problems, displayName);
  return {tools, workspaceMethods, unexposed,
          table: {namespace, displayName, catalog: [...catalog.keys()], entries, extras}};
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
      case 'json-empty-array': named[a.mcp] = v ? JSON.parse(v) : undefined; break;
      case 'json-or-string': {
        if (v === '' || v === undefined || v === null) { named[a.mcp] = undefined; break; }
        try { named[a.mcp] = JSON.parse(v); } catch { named[a.mcp] = v; }
        break;
      }
      default: named[a.mcp] = v;
    }
  });
  return named;
}

// A registry-style result (command_list with no filter: 960 entries,
// 362k chars full / 70k compact) would be truncated by the host into
// uselessness while costing tens of thousands of tokens, resent every
// round. Summarize large id-bearing lists to a count, id-group histogram
// and a sample; a filtered/id query still returns full entries.
export function summarizeLargeList(value) {
  if (!Array.isArray(value) || value.length <= 120) return value;
  if (!value.every(item => item && typeof item.id === 'string')) return value;
  const groups = {};
  for (const item of value) {
    const group = item.id.split('.')[0];
    groups[group] = (groups[group] || 0) + 1;
  }
  return {
    count: value.length,
    truncated: true,
    note: 'List summarized to save context. Re-query with a filter or a ' +
      'specific id for full entries (labels, params, enabled state).',
    groups,
    sampleIds: value.slice(0, 50).map(item => item.id),
  };
}

export async function createAdapter({table, mcpCall, mcpReset, mcpCatalog,
                                     onPreview = () => {}, onStatus = () => {}}) {
  const files = new Map(); // name -> Uint8Array (file-exchange store)
  let nextId = 0;
  const rpc = async (method, params) => {
    const reply = JSON.parse(await mcpCall(JSON.stringify({jsonrpc: '2.0', id: ++nextId, method, params})));
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  // One MCP tools/call; image content becomes the preview shape, everything
  // else returns structuredContent (or the parsed text content).
  // initialize may be queued for the editor's next frame like every other
  // MCP message, so it must not block adapter startup: the host validates
  // the plugin in a hidden frame where the editor may not run frames at
  // all. The catalog export (no session access) covers the drift check at
  // startup; initialize runs lazily before the first tool call.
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
    if (result.structuredContent !== undefined) return result.structuredContent;
    if (!text) return {};
    try { return JSON.parse(text); } catch { return {text}; }
  };
  // Generic MCP results cross the bridge as a JSON string in {resultJson};
  // the preview shape already fits the host schema and passes through.
  const tool = async (name, args) => {
    const value = summarizeLargeList(await rawTool(name, args));
    return value && typeof value === 'object' && 'pngBase64' in value
      ? value
      : {resultJson: JSON.stringify(value)};
  };

  const dispatch = async (entry, positional) => {
    if (entry.kind === 'adapter') {
      switch (entry.action) {
        case 'mcp_call': return {response: await mcpCall(positional[0])};
        case 'reset': {
          if (!mcpReset) throw new Error('this module exports no mcp_reset');
          await mcpReset(); files.clear(); onPreview(null); initPromise = null;
          return {reset: true};
        }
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
      const key = named[entry.file.keyArg || 'name'];
      const bytes = files.get(key);
      if (!bytes) throw new Error('no such exchanged file: ' + key + ' (send_file first)');
      named[entry.file.inject] = b64encode(bytes);
      return tool(entry.mcp, named);
    }
    if (entry.kind === 'composite' && entry.file?.mode === 'out') {
      const key = named[entry.file.keyArg || 'name'];
      const out = await rawTool(entry.mcp, named);
      const fields = {data: 'dataBase64', byteLength: 'byteLength', warnings: 'warnings',
                      ...(entry.file.out || {})};
      if (typeof out?.[fields.data] !== 'string')
        throw new Error(`${entry.mcp} returned no ${fields.data} string for the file exchange`);
      const bytes = b64decode(out[fields.data]);
      files.set(key, bytes);
      return {name: key, byteLength: out[fields.byteLength] ?? bytes.length,
              warnings: out[fields.warnings]};
    }
    return tool(entry.mcp, named);
  };

  // The table was generated from this catalog at build time; if the wasm
  // module was swapped afterwards, fail loudly instead of dispatching wrong.
  // Prefer the synchronous catalog export: initialize/tools-list may queue
  // for an editor frame, which a hidden validation frame may never run.
  let serverInfo, liveTools;
  if (mcpCatalog) {
    const catalog = JSON.parse(await mcpCatalog());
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
    throw new Error(`${table.displayName || table.namespace} adapter table does not match wasm tools/list: ` +
                    drift.join(', ') + ' (rebuild the plugin)');

  const methods = {};
  for (const entry of [...table.entries, ...table.extras]) {
    methods[entry.method] = async (...positional) => {
      const out = await dispatch(entry, positional);
      if (!entry.quiet)
        onStatus(entry.method + ' ok\n' + JSON.stringify(out).slice(0, 600));
      return out;
    };
  }
  return {methods, [table.namespace]: methods, serverInfo, toolNames: liveTools, files};
}
