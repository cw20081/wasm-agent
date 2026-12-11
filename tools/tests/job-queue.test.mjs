// Exercises app/pwa/job-queue.js reminder (notifyOnly) jobs with a minimal
// in-memory IndexedDB shim: a reminder needs no provider snapshot, fires a
// notification carrying its text, and never loads the agent runtime.
// No browser needed: run with `node --test tools/tests/job-queue.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createJobQueue} from '../../app/pwa/job-queue.js';

Object.defineProperty(globalThis, 'navigator', {value: {onLine: true}, configurable: true});

// Minimal fake IndexedDB: enough for createJobQueue's transact() usage.
// A real transaction completes only after its requests settle, so oncomplete
// fires on a later timer while getAll() resolves via microtask.
class FakeStore {
  constructor() { this.rows = new Map(); }
  getAll() {
    const req = {};
    queueMicrotask(() => { req.result = [...this.rows.values()]; req.onsuccess?.(); });
    return req;
  }
  add(row) { this.rows.set(row.id, {...row}); }
  put(row) { this.rows.set(row.id, {...row}); }
  delete(id) { this.rows.delete(id); }
}
class FakeTx {
  constructor(store) {
    this.store = store;
    setTimeout(() => { this.oncomplete?.(); }, 0);
  }
  objectStore() { return this.store; }
}
const dbs = new Map();
globalThis.indexedDB = {
  open(name) {
    const req = {};
    queueMicrotask(() => {
      if (!dbs.has(name)) {
        dbs.set(name, new FakeStore());
        req.result = {createObjectStore: () => {}};
        req.onupgradeneeded?.();
      }
      req.result = {
        transaction: () => new FakeTx(dbs.get(name)),
        close: () => {},
      };
      req.onsuccess?.();
    });
    return req;
  },
};

test('notify-only reminder schedules fire notifications without a provider', async () => {
  const notifications = [];
  const queue = createJobQueue({
    database: 'test-db',
    owners: async () => new Set(),
    loadRuntime: async () => { throw new Error('runtime must not load for reminders'); },
    onNotify: async (job, state, policy, message) => { notifications.push({state, message}); },
    onDue: async () => {},
    onEnqueue: async () => {},
  });

  await queue.handle({action: 'policy', enabled: true, notifications: true}, 'owner-1', () => {});

  let created;
  await queue.handle({action: 'schedule-create',
    schedule: {id: 'rem-1', repeatMs: null},
    job: {task: '喝水：該起來走走了', due: Date.now() + 50, source: 'schedule', notifyOnly: true},
  }, 'owner-1', (row) => { created = row; });
  assert.equal(created?.state, 'scheduled');

  await assert.rejects(
    queue.handle({action: 'schedule-create',
      schedule: {id: 'bad-1', repeatMs: null},
      job: {task: 'x', due: Date.now() + 60000, source: 'schedule'},
    }, 'owner-1', () => {}),
    (e) => e.message === 'BG_INVALID');

  await new Promise((r) => setTimeout(r, 150));
  await queue.wake();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].state, 'completed');
  assert.equal(notifications[0].message, '喝水：該起來走走了');

  let listed;
  await queue.handle({action: 'schedule-list'}, 'owner-1', (rows) => { listed = rows; });
  assert.deepEqual(listed, []);

  await queue.handle({action: 'schedule-create',
    schedule: {id: 'rem-2', repeatMs: 60000},
    job: {task: '每小時提醒', due: Date.now() + 50, source: 'schedule', notifyOnly: true},
  }, 'owner-1', () => {});
  notifications.length = 0;
  await new Promise((r) => setTimeout(r, 150));
  await queue.wake();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].message, '每小時提醒');
  await queue.handle({action: 'schedule-list'}, 'owner-1', (rows) => { listed = rows; });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].scheduleId, 'rem-2');
  await queue.handle({action: 'schedule-remove', id: 'rem-2'}, 'owner-1', () => {});
});

test('provider snapshots expire after 30 days and invalidate on demand; reminders survive', async () => {
  const queue = createJobQueue({
    database: 'test-db-snapshot',
    owners: async () => new Set(),
    loadRuntime: async () => { throw new Error('runtime must not load'); },
    onNotify: async () => {},
    onDue: async () => {},
    onEnqueue: async () => {},
  });
  await queue.handle({action: 'policy', enabled: true}, 'owner-1', () => {});
  const future = Date.now() + 3600000;
  await queue.handle({action: 'schedule-create',
    schedule: {id: 'snap-1', repeatMs: 60000},
    job: {task: 'recipe', due: future, source: 'schedule', provider: '["cfg","key"]'},
  }, 'owner-1', () => {});
  await queue.handle({action: 'schedule-create',
    schedule: {id: 'rem-keep', repeatMs: 60000},
    job: {task: 'reminder', due: future, source: 'schedule', notifyOnly: true},
  }, 'owner-1', () => {});
  let listed;
  await queue.handle({action: 'schedule-list'}, 'owner-1', (rows) => { listed = rows; });
  assert.equal(listed.find(r => r.scheduleId === 'snap-1')?.snapshot, true);
  assert.equal(listed.find(r => r.scheduleId === 'rem-keep')?.snapshot, false);

  // Age the snapshot row past the 30-day cap: it must disappear from the
  // schedule list (and never run), while the reminder stays.
  const store = dbs.get('test-db-snapshot');
  for (const row of store.rows.values()) {
    if (row.scheduleId === 'snap-1') row.created = Date.now() - 31 * 86400000;
  }
  await queue.handle({action: 'schedule-list'}, 'owner-1', (rows) => { listed = rows; });
  assert.deepEqual(listed.map(r => r.scheduleId), ['rem-keep']);

  // Fresh snapshot + explicit invalidation (provider/profile change).
  await queue.handle({action: 'schedule-create',
    schedule: {id: 'snap-2', repeatMs: null},
    job: {task: 'recipe', due: future, source: 'schedule', provider: '["cfg","key"]'},
  }, 'owner-1', () => {});
  let removed;
  await queue.handle({action: 'invalidate-snapshots'}, 'owner-1', (n) => { removed = n; });
  assert.equal(removed, 1);
  await queue.handle({action: 'schedule-list'}, 'owner-1', (rows) => { listed = rows; });
  assert.deepEqual(listed.map(r => r.scheduleId), ['rem-keep']);
});
