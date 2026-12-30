import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginCalls } from '../../app/src-web/plugin-calls.mjs';

const pkg = (id) => ({ id, revision: id + '-v1' });
const signal = () => new AbortController().signal;
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { resolve, promise };
};

test('a plugin shares one lane, different headless plugins overlap, and only one panel is revealed', async () => {
  const calls = createPluginCalls();
  for (const same of [true, false]) {
    const first = deferred(),
      gate = deferred(),
      order = [];
    const a = calls.run(pkg('a'), !same, signal(), async () => {
      order.push(1);
      first.resolve();
      await gate.promise;
      order.push(3);
    });
    await first.promise;
    const b = calls.run(pkg(same ? 'a' : 'b'), !same, signal(), async () => order.push(4));
    await calls.run(pkg('c'), false, signal(), async () => order.push(2));
    gate.resolve();
    await Promise.all([a, b]);
    assert.deepEqual(order, [1, 2, 3, 4]);
  }
});
test('queued cancellation, in-flight cancellation, failure and retry never deliver another caller’s result', async () => {
  const calls = createPluginCalls(),
    active = new AbortController(),
    waiting = new AbortController();
  const entered = deferred();
  const a = calls.run(pkg('plugin'), false, active.signal, async (signal) => {
    entered.resolve();
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    return 'must not leak';
  });
  await entered.promise;
  const b = calls.run(pkg('plugin'), false, waiting.signal, () =>
    assert.fail('cancelled while waiting'),
  );
  const c = calls.run(pkg('plugin'), false, signal(), () => {
    throw Error('failure');
  });
  const d = calls.run(pkg('plugin'), false, signal(), () => 42);
  const done = Promise.allSettled([a, b, c, d]);
  waiting.abort();
  active.abort();
  const results = await done;
  assert.deepEqual(
    results.map((r) => r.reason?.message ?? r.value),
    ['ui.tools.cancelled', 'ui.tools.cancelled', 'failure', 42],
  );
});
test('force-close cancels the active revision and its waiters without cancelling unrelated work', async () => {
  const calls = createPluginCalls(),
    entered = deferred();
  const active = calls.run(pkg('x'), false, signal(), async (s) => {
    entered.resolve();
    await new Promise((resolve) => s.addEventListener('abort', resolve, { once: true }));
  });
  await entered.promise;
  const queued = calls.run(pkg('x'), false, signal(), () => assert.fail());
  const other = calls.run(pkg('y'), false, signal(), () => 123);
  const done = Promise.allSettled([active, queued, other]);
  calls.cancel('x-v1');
  assert.deepEqual(
    (await done).map((r) => r.reason?.message ?? r.value),
    ['ui.tools.cancelled', 'ui.tools.cancelled', 123],
  );
});

import { frameStorage, applyPluginState } from '../../app/src-web/plugin-storage.mjs';
import { canonicalJson, sha256Hex } from '../../app/pwa/job-queue.js';

test('background replay, replacement installs and stale frames cannot overwrite newer vault settings', async () => {
  let raw = '{}',
    conflicts = 0;
  const current = () => true;
  const client = {
    pluginState: () => raw,
    savePluginState: (_, value) => {
      raw = value;
    },
  };
  const pkg = {
    id: 'palette',
    revision: 'v1',
    workspaceStorage: 'vault',
    workspaceStorageDefaults: { color: 'blue' },
  };
  const guard = { revision: 'v1', bases: [await sha256Hex(canonicalJson({ color: 'blue' }))] };
  const old = frameStorage(client, pkg, signal(), current, () => conflicts++);
  const write = () => applyPluginState(client, pkg, { color: 'red' }, guard, current);
  assert.equal(await write(), true);
  old.save('{"color":"green"}');
  assert.equal(conflicts, 1);
  assert.equal(raw, '{"color":"red"}');
  const active = frameStorage(client, pkg, signal(), current, () => assert.fail());
  active.save('{"color":"yellow"}');
  active.save('{"color":"orange"}');
  assert.equal(await write(), false);
  assert.equal(raw, '{"color":"orange"}');
  raw = '{}';
  const pending = write();
  raw = '{"color":"pink"}';
  assert.equal(await pending, false);
  raw = '{}';
  pkg.revision = 'v2';
  assert.equal(await write(), false);
  assert.equal(raw, '{}');
});
