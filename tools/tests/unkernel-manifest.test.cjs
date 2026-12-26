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

test('network profiles embed the display and preserve terminal mounting', () => {
  require('node:child_process').execFileSync(process.execPath, [
    'tools/build-unkernel-gui.cjs',
    '--check',
  ]);
  for (const file of MANIFESTS.slice(2)) {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (file.includes('guest-http')) {
      assert.equal(pkg.workspaceLaunchDefaults.packageHttpRoutes, undefined);
      assert.ok(
        pkg.workspaceAssets.some((a) => a.path.endsWith('guest_tls_bg.wasm')),
      );
    }
    assert.equal(pkg.canvasSelector, '#guest-display');
    assert.equal(pkg.canvas, true);
    assert.ok(pkg.headless);
    assert.deepEqual(pkg.workspaceLaunchDefaults.display, {
      width: 800,
      height: 600,
    });
    for (const asset of pkg.workspaceAssets.filter((a) => a.base64)) {
      assert.ok(asset.base64.length <= 65536);
      assert.equal(
        require('node:crypto')
          .createHash('sha256')
          .update(Buffer.from(asset.base64, 'base64'))
          .digest('hex'),
        asset.sha256,
      );
    }
  }
});

for (const path of MANIFESTS) {
  test(`${path} exposes js_execute that appends Enter`, () => {
    const manifest = JSON.parse(fs.readFileSync(path, 'utf8'));
    const methods = manifest.workspaceMethods;
    assert.deepEqual(methods.js_start.arguments, ['command', 'stdin']);
    assert.deepEqual(methods.js_jobs.arguments, []);
    for (const name of ['js_exec', 'js_start']) {
      const args = manifest.tools.find((t) => t.name === name).inputSchema
        .properties;
      assert.equal(args.command.maxLength, 16000);
      assert.equal(args.stdin.maxLength, 48000);
    }
    assert.deepEqual(methods.js_job.arguments, ['id', 'action']);
    assert.ok(manifest.workspaceAssets.some((a) => a.path === 'jobs.mjs'));
    const toolNames = manifest.tools.map((tool) => tool.name);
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
    const execute = manifest.tools.find((tool) => tool.name === 'js_execute');
    assert.deepEqual(execute.inputSchema.required, ['text']);
    assert.match(execute.description, /Enter/);
    // Host manifest validation rejects descriptions over 300 chars.
    for (const tool of manifest.tools)
      assert.ok(tool.description.length <= 300, tool.name);
    const write = manifest.tools.find((tool) => tool.name === 'js_write');
    assert.match(write.description, /does NOT press Enter/);
  });
}

test('jobs are mount-local, bounded and cancellable while waiting for the guest', async () => {
  const src = fs.readFileSync('examples/unkernel-workspace/jobs.js');
  const { jobTools } = await import(
    'data:text/javascript;base64,' + src.toString('base64')
  );
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  let spawns = 0;
  const vm = {
    spawn() {
      spawns++;
      throw Error('guest offline');
    },
  };
  const tools = jobTools(vm, ready);
  assert.throws(() => tools.start('', ''));
  const ids = Array.from({ length: 4 }, () => tools.start('echo test', '').id);
  assert.deepEqual(
    tools.jobs(),
    ids.map((id) => ({ id, state: 'running' })),
  );
  assert.throws(() => tools.start('echo more', ''), /Four jobs/);
  await assert.rejects(jobTools(vm, ready).job(ids[0], 'poll'), /Unknown job/);
  const pending = ids.map((id) => tools.job(id, 'cancel'));
  release();
  for (const r of await Promise.all(pending))
    assert.equal(r.state, 'cancelled');
  assert.equal(spawns, 0);
  for (let i = 0; i < 16; i++) {
    const r = await tools.job(tools.start('echo failed', '').id, 'poll');
    assert.equal(r.state, 'failed');
    assert.equal(r.error, 'guest offline');
  }
  await assert.rejects(tools.job(ids[3], 'poll'), /Unknown job/);
  assert.equal(spawns, 16);
  assert.equal(tools.jobs().length, 16);
  assert.ok(
    tools
      .jobs()
      .every((j) => j.state === 'failed' && Object.keys(j).length === 2),
  );
});
