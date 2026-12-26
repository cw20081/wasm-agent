// Executable design experiment only. The outer record is a test wire format.
// The encrypted inner head and file objects use the existing sync implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64, bytes, newKey, synchronize } from '../../app/src-web/sync-store.mjs';

function storage(emptyDrive = false) {
  const objects = new Map();
  if (emptyDrive) objects.set('head', { tag: '""', data: new Uint8Array(), empty: true });
  return async (name, data, tag) => {
    const current = objects.get(name);
    if (!data) return current;
    if (current?.tag !== tag) throw Error('stale');
    // Identical bytes give the same ETag, exposing ABA bugs in release logic.
    objects.set(name, { tag: '"' + b64(data) + '"', data });
  };
}

async function read(store) {
  const head = await store('head');
  const record = !head || head.empty
    ? { owner: null, index: null }
    : JSON.parse(new TextDecoder().decode(head.data));
  return { ...record, tag: head?.tag };
}

async function transition(store, before, owner, index = before.index) {
  const operation = crypto.randomUUID();
  const data = new TextEncoder().encode(JSON.stringify({ owner, index, operation }));
  let failure;
  try {
    await store('head', data, before.tag);
  } catch (error) {
    failure = error;
  }
  const after = await read(store);
  if (after.operation !== operation) throw failure ?? Error('unconfirmed');
  return after;
}

async function acquire(store) {
  const before = await read(store);
  if (before.owner) throw Error('busy');
  const owner = crypto.randomUUID();
  let state = await transition(store, before, owner);
  let closing = false;
  const pending = new Set();

  async function guarded(name, data, tag) {
    if (name !== 'head') return store(name, data, tag);
    if (!data) return { tag: state.tag, empty: !state.index, data: bytes(state.index ?? '') };
    if (tag !== state.tag) throw Error('stale');
    state = await transition(store, state, owner, b64(data));
  }

  return {
    async run(action) {
      if (closing) throw Error('closing');
      const job = Promise.resolve().then(() => action(guarded));
      pending.add(job);
      try {
        return await job;
      } finally {
        pending.delete(job);
      }
    },
    async release(flush = async () => {}) {
      closing = true;
      await Promise.allSettled(pending);
      await flush(guarded);
      await transition(store, state, null);
    },
  };
}

for (const drive of [false, true]) {
  test((drive ? 'empty Drive' : 'missing S3') + ' head grants one contender over 20 handoffs', async () => {
    const store = storage(drive);
    for (let i = 0; i < 20; i++) {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquire(store)));
      const winners = results.filter((r) => r.status === 'fulfilled');
      assert.equal(winners.length, 1);
      await winners[0].value.release();
    }
  });
}

test('handoff drains running work, rejects new work and preserves the checkpoint', async () => {
  const store = storage();
  const key = newKey();
  const files = new Map([['workspace/test', btoa('saved')]]);
  const a = await acquire(store);
  const gate = Promise.withResolvers();
  const job = a.run(async (locked) => {
    await gate.promise;
    return synchronize(locked, key, files, undefined, () => true);
  });
  const closing = a.release();
  await assert.rejects(a.run(() => assert.fail()), /closing/);
  await assert.rejects(acquire(store), /busy/);
  gate.resolve();
  const { checkpoint } = await job;
  await closing;
  const b = await acquire(store);
  await assert.rejects(a.release(), /stale/);
  const result = await b.run((locked) => synchronize(locked, key, files, checkpoint, () => true));
  assert.deepEqual(result.result, files);
  await b.release();
});

test('suspended owner stays exclusive until explicit recovery fences its delayed writes', async (t) => {
  const store = storage();
  t.mock.timers.enable({ apis: ['Date'] });
  const a = await acquire(store);
  t.mock.timers.tick(86400000);
  await assert.rejects(acquire(store), /busy/);
  const abandoned = await read(store);
  await transition(store, abandoned, null);
  const b = await acquire(store);
  await assert.rejects(a.run((locked) => synchronize(locked, newKey(), new Map(), undefined, () => true)), /stale/);
  await assert.rejects(a.release(), /stale/);
  await assert.rejects(transition(store, abandoned, null), /stale/);
  await b.release();
});

test('lost acknowledgements are reconciled, failed releases remain locked until retried', async () => {
  const store = storage();
  let offline = false;
  const unreliable = async (...args) => {
    if (offline) throw Error('offline');
    const result = await store(...args);
    if (args[1]) throw Error('lost response');
    return result;
  };
  const a = await acquire(unreliable);
  offline = true;
  await assert.rejects(a.release(), /offline/);
  await assert.rejects(acquire(store), /busy/);
  offline = false;
  await a.release();
  assert.equal((await read(store)).owner, null);
});

test('a delayed acquisition cannot reuse the previous free ETag', async () => {
  const store = storage();
  await (await acquire(store)).release();
  const free = await read(store);
  await (await acquire(store)).release();
  await assert.rejects(transition(store, free, crypto.randomUUID()), /stale/);
});

test('failed final sync retains ownership and allows a safe retry after a task error', async () => {
  const store = storage();
  const a = await acquire(store);
  const job = a.run(async () => { throw Error('task failed'); });
  const closing = a.release(async () => { throw Error('flush failed'); });
  await assert.rejects(job, /task failed/);
  await assert.rejects(closing, /flush failed/);
  await assert.rejects(acquire(store), /busy/);
  await a.release((locked) => synchronize(locked, newKey(), new Map(), undefined, () => true));
  assert.equal((await read(store)).owner, null);
  assert.ok((await read(store)).index);
});
