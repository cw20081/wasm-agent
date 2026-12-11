const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const MANIFESTS = [
  'examples/unkernel-workspace/manifest.json',
  'examples/unkernel-workspace/manifest.base.json',
  'examples/unkernel-workspace/manifest.guest-http.json',
  'examples/unkernel-workspace/manifest.tailscale.json',
  'examples/unkernel-workspace/manifest.tailscale-base.json',
];

for (const path of MANIFESTS) {
  test(`${path} exposes js_execute that appends Enter`, () => {
    const manifest = JSON.parse(fs.readFileSync(path, 'utf8'));
    const methods = manifest.workspaceMethods;
    const toolNames = manifest.tools.map(tool => tool.name);
    // Host validation requires one declared method per tool.
    assert.deepEqual(Object.keys(methods).sort(), [...toolNames].sort());
    // Regression: agent-typed commands sat on the prompt line unexecuted
    // because only raw js_write existed. js_execute must append Enter.
    assert.deepEqual(methods.js_execute, {
      path: ['terminal', 'write'],
      arguments: ['text'],
      append: '\n',
    });
    // Raw write stays raw: no implicit Enter for control input.
    assert.equal(methods.js_write.append, undefined);
    const execute = manifest.tools.find(tool => tool.name === 'js_execute');
    assert.deepEqual(execute.inputSchema.required, ['text']);
    assert.match(execute.description, /Enter/);
    // Host manifest validation rejects descriptions over 300 chars.
    for (const tool of manifest.tools) assert.ok(tool.description.length <= 300, tool.name);
    const write = manifest.tools.find(tool => tool.name === 'js_write');
    assert.match(write.description, /does NOT press Enter/);
  });
}
