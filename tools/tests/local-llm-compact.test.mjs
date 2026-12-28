// Tool-definition compaction for the local-LLM plugin: a realistic
// 35-tool catalogue must shrink materially, keep every name/required/
// enum, and progressively disclose on a 4,096-context model.
// Run: node tools/tests/local-llm-compact.test.mjs
import assert from 'node:assert/strict';
import { compactTools, estimateTokens } from '../../examples/local-llm/app.js';

const names = ['read_file', 'write_file', 'export_document', 'str_replace',
  'list_dir', 'delete_file', 'grep', 'todo_write', 'task_plan', 'todo_read',
  'glob', 'file_info', 'delegate', 'propose_memory', 'run_javascript',
  'manage_schedule', 'system_one_decision', 'mcp_list_tools',
  'browser_capabilities', 'browser_open', 'browser_snapshot', 'browser_action',
  'goose_settings_read', 'goose_settings_write', 'goose_remote_settings',
  'goose_settings_mcp_read', 'goose_settings_mcp_write', 'remember',
  'retrieve', 'knowledge_search', 'knowledge_write', 'forget', 'chatrecall',
  'list_skills', 'load_skill'];
const tools = names.map(name => ({
  type: 'function',
  function: {
    name,
    description: `Use ${name} for its documented purpose in the workspace. `
      + 'Long guidance follows: check preconditions, respect approval cards, '
      + 'never retry a reviewed denial, and report the outcome plainly to the user. '
      + 'Additional caveats about scope, paths, origins and failure modes apply here.',
    parameters: {
      type: 'object',
      description: 'Arguments object with annotated fields.',
      properties: {
        path: { type: 'string', description: 'Workspace-relative path, never absolute.' },
        action: { type: 'string', enum: ['create', 'list', 'remove'], default: 'list' },
        scope: { type: 'object', description: 'Nested scope.', properties: {
          tools: { type: 'array', items: { type: 'string' }, examples: [['read_file']] },
        } },
      },
      required: ['path'],
    },
  },
}));

const before = estimateTokens(tools);
const full = compactTools(tools, [{ role: 'user', content: 'delegate procurement verdict' }], 16384);
const after = estimateTokens(full);
assert.equal(full.length, 35, 'large context keeps full catalogue');
assert.deepEqual(full.map(t => t.function.name), names, 'names preserved');
assert.deepEqual(full[0].function.parameters.required, ['path'], 'required preserved');
assert.deepEqual(full[0].function.parameters.properties.action.enum,
  ['create', 'list', 'remove'], 'enum preserved');
assert.ok(!JSON.stringify(full).includes('Long guidance'), 'prose shortened');
assert.ok(after < before * 0.6, `compaction shrinks: ${before} -> ${after}`);

const small = compactTools(tools,
  [{ role: 'user', content: 'Call the delegate tool for a procurement verdict, reply only JSON' }], 4096);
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

console.log(`compact tools: ${before} -> ${after} est tokens (full, 35 tools); `
  + `small-context disclosed ${small.length} tools / ${smallTokens} est tokens`);
console.log('local-llm compact tests passed');

const { explicitToolChoice } = await import('../../examples/local-llm/app.js');
assert.deepEqual(
  explicitToolChoice(small, [{ role: 'user', content: 'Call the delegate tool exactly once' }]),
  { type: 'function', function: { name: 'delegate' } });
assert.equal(explicitToolChoice(small,
  [{ role: 'user', content: 'what does delegate mean?' }]), null);
console.log('explicit tool choice tests passed');
