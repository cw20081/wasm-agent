// Tool-definition compaction for the local-LLM plugin, measured on the
// REAL built-in catalogue when available:
//   cargo run -q -p agent --example tool_catalog > /tmp/tool-catalog.json
//   TOOL_CATALOG_JSON=/tmp/tool-catalog.json node tools/tests/local-llm-compact.test.mjs
// Without the env var a synthetic 35-tool catalogue stands in so the
// test still runs anywhere; numbers printed say which was used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  compactTools, compactCatalogue, compactDescription, estimateTokens,
  explicitToolChoice, applyGenerationDefaults, undisclosedTools,
  requestedUndisclosedTool,
} from '../../examples/local-llm/app.js';

let tools;
let source = 'synthetic';
if (process.env.TOOL_CATALOG_JSON) {
  tools = JSON.parse(fs.readFileSync(process.env.TOOL_CATALOG_JSON, 'utf8'));
  source = `real catalogue (${tools.length} tools)`;
} else {
  const names = ['read_file', 'write_file', 'export_document', 'str_replace',
    'list_dir', 'delete_file', 'grep', 'todo_write', 'task_plan', 'todo_read',
    'glob', 'file_info', 'delegate', 'propose_memory', 'run_javascript',
    'manage_schedule', 'system_one_choose_tool', 'mcp_list_tools',
    'browser_capabilities', 'browser_open', 'browser_snapshot', 'browser_action',
    'goose_settings_read', 'goose_settings_write', 'goose_remote_settings',
    'goose_settings_mcp_read', 'goose_settings_mcp_write', 'remember',
    'retrieve', 'knowledge_search', 'knowledge_write', 'forget', 'chatrecall',
    'list_skills', 'load_skill'];
  tools = names.map(name => ({
    type: 'function',
    function: {
      name,
      description: `Use ${name} for its documented purpose in the workspace. `
        + 'Long guidance follows about scope and failure modes. '
        + 'A denied call must not be retried.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative path, never absolute.' },
          action: { type: 'string', enum: ['create', 'list', 'remove'], default: 'list' },
        },
        required: ['path'],
      },
    },
  }));
}
const names = tools.map(t => t.function.name);

const before = estimateTokens(tools);
const full = compactTools(tools, [{ role: 'user', content: 'delegate procurement verdict' }], 16384);
const after = estimateTokens(full);
assert.equal(full.length, tools.length, 'large context keeps full catalogue');
assert.deepEqual(full.map(t => t.function.name), names, 'names preserved');
for (let i = 0; i < tools.length; i++) {
  assert.deepEqual(full[i].function.parameters.required,
    tools[i].function.parameters.required, `required preserved: ${names[i]}`);
}
// Safety sentences survive compaction wherever the real catalogue has them.
const safetyKept = full.filter(t =>
  /must not be retried|never|approval/i.test(t.function.description)).length;
assert.ok(safetyKept > 0, 'safety sentences preserved');
assert.ok(after < before, `compaction shrinks: ${before} -> ${after}`);

const small = compactTools(tools,
  [{ role: 'user', content: 'Call the delegate tool for a procurement verdict' }], 4096);
const smallNames = small.map(t => t.function.name);
assert.ok(small.length <= 12, `small context discloses <=12, got ${small.length}`);
assert.ok(smallNames.includes('delegate'), 'delegate disclosed');
assert.ok(!smallNames.includes('browser_open'), 'unrelated browser tools withheld');
const smallTokens = estimateTokens(small);
assert.ok(smallTokens < 4096 * 0.35, `small catalogue fits budget: ${smallTokens}`);

const browser = compactTools(tools,
  [{ role: 'user', content: 'open the website in the browser tab' }], 4096);
assert.ok(browser.map(t => t.function.name).includes('browser_open'),
  'browser group disclosed when asked');
// A tool named in a recent tool result is disclosed next turn.
const followUp = compactTools(tools, [
  { role: 'user', content: 'check the schedule' },
  { role: 'tool', content: 'use knowledge_search for the decision' },
], 4096);
assert.ok(followUp.map(t => t.function.name).includes('knowledge_search'),
  'tool named in tool result disclosed');

console.log(`compact tools [${source}]: ${before} -> ${after} est tokens (full, ${tools.length} tools); `
  + `small-context disclosed ${small.length} tools / ${smallTokens} est tokens; `
  + `safety sentences kept on ${safetyKept} tools`);

// Safety-sentence preservation, directly.
assert.ok(compactDescription(
  'Run code. Some long explanation here. A denied call must not be retried. More prose.')
  .includes('must not be retried'));
assert.ok(!compactDescription('Run code. Some long explanation here.')
  .includes('long explanation'));

// Undisclosed-tool supply channel.
const undisclosed = undisclosedTools(compactCatalogue(tools), small);
assert.ok(undisclosed.includes('browser_open'), 'browser_open undisclosed on small context');
assert.equal(requestedUndisclosedTool(
  { choices: [{ message: { content: 'NEED_TOOL: browser_open' } }] }, undisclosed),
  'browser_open');
assert.equal(requestedUndisclosedTool(
  { choices: [{ message: { content: 'NEED_TOOL: not_a_tool' } }] }, undisclosed), null);
assert.equal(requestedUndisclosedTool(
  { choices: [{ message: { tool_calls: [{ function: { name: 'browser_open' } }] } }] },
  undisclosed), 'browser_open');
console.log('undisclosed-tool supply tests passed');

// Explicit tool choice, with negation guard.
assert.deepEqual(
  explicitToolChoice(small, [{ role: 'user', content: 'Call the delegate tool exactly once' }]),
  { type: 'function', function: { name: 'delegate' } });
assert.equal(explicitToolChoice(small,
  [{ role: 'user', content: 'what does delegate mean?' }]), null);
for (const negated of [
  'Do not call the delegate tool',
  "Don't use delegate for this",
  'Never invoke delegate here',
  'Answer directly without calling delegate',
  '不要呼叫 delegate 工具',
  '不用使用 delegate，直接回答',
]) {
  assert.equal(explicitToolChoice(small, [{ role: 'user', content: negated }]), null,
    `negation must not force tool: ${negated}`);
}
console.log('explicit tool choice + negation guard tests passed');

// Conditional generation defaults: structured/forced capped, open-ended not.
assert.equal(applyGenerationDefaults({}).max_tokens, undefined,
  'open-ended generation is not capped');
assert.equal(applyGenerationDefaults({ tools: small }).max_tokens, undefined,
  'tools alone do not cap a long synthesis');
assert.equal(applyGenerationDefaults(
  { tool_choice: { type: 'function', function: { name: 'delegate' } } }).max_tokens, 1024);
assert.equal(applyGenerationDefaults(
  { response_format: { type: 'json_schema' } }).max_tokens, 1024);
assert.equal(applyGenerationDefaults({ max_tokens: 8192 }).max_tokens, 8192,
  'caller limit wins');
console.log('conditional max_tokens tests passed');
console.log('local-llm compact tests passed');
