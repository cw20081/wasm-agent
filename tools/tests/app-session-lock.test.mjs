import test from 'node:test';
import assert from 'node:assert/strict';
import * as tabA from '../../app/src-web/app-session.mjs?tab=a';
import * as tabB from '../../app/src-web/app-session.mjs?tab=b';

// Independent module instances model two tabs (separate queues and snapshots).
// OPFS and Web Locks, unlike page JS, are shared across the origin.
function store() {
  const files = new Map();
  let failNext = false;
  function entry(name, { create = false } = {}) {
    if (!files.has(name)) {
      if (!create) throw new DOMException('missing', 'NotFoundError');
      files.set(name, '');
    }
    return {
      getFile: async () => new Blob([files.get(name)]),
      createWritable: async () => {
        let next;
        return {
          write: async (text) => { next = text; },
          close: async () => {
            if (failNext) { failNext = false; throw new Error('fixture storage error'); }
            files.set(name, next);
          },
          abort: async () => {},
        };
      },
    };
  }
  const dir = {
    getDirectoryHandle: async () => dir,
    getFileHandle: async (...args) => entry(...args),
    removeEntry: async (name) => {
      if (!files.delete(name)) throw new DOMException('missing', 'NotFoundError');
    },
  };
  const storage = { getDirectory: async () => dir };
  return { storage, files, fail: () => { failNext = true; } };
}
const client = {
  appSnapshot: (_key, _meta, value, seal) =>
    seal ? JSON.stringify([crypto.randomUUID(), value]) : JSON.parse(value)[1],
};
const definition = { files: { 'APP.md': '# Fixture' } };

test('transactions bind each handle to the last durable checkpoint', async (t) => {
  const db = store();
  const prev = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { value: db.storage, configurable: true });
  t.after(() => {
    if (prev) Object.defineProperty(navigator, 'storage', prev);
    else delete navigator.storage;
  });
  const id = 'transaction-test';
  const create = (tab) => tab.createRun(client, id, definition, { n: 0 });
  const results = await Promise.allSettled([create(tabA), create(tabB)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  const a = results.find(r => r.status === 'fulfilled').value;
  const b = await tabB.readRun(client, id);

  await a.save({ pending: 'submit' });
  await assert.rejects(b.save({ state: { n: 9 } }), /runConflict/);
  assert.deepEqual(b.progress.state, { n: 0 });
  assert.equal((await tabB.readRun(client, id)).progress.pending, 'submit');
  await assert.rejects(b.save({ pending: 'other' }), /runConflict/);

  db.fail();
  await assert.rejects(a.save({ pending: null }), /fixture storage error/);
  assert.equal(a.progress.pending, 'submit');
  await Promise.all([a.save({ state: { n: 1 } }), a.save({ output: 'done' })]);
  assert.deepEqual((await tabB.readRun(client, id)).progress,
    { revision: a.definition.revision, state: { n: 1 }, pending: 'submit', output: 'done' });

  await tabB.removeRun(id);
  await assert.rejects(a.save({ pending: null }), /runConflict/);
  assert.equal(await tabA.readRun(client, id), null);
  assert.equal(db.files.size, 0);
  await create(tabB);
  await assert.rejects(b.save({ pending: 'old run' }), /runConflict/);
  assert.equal((await tabA.readRun(client, id)).progress.pending, undefined);
});
