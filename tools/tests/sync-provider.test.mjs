import assert from 'node:assert/strict';
import test from 'node:test';
import { connections } from '../../app/src-web/connections.mjs';

test('a workspace uses one sync provider while integrations coexist', () => {
  const data = new Map();
  globalThis.localStorage = {
    getItem: key => data.get(key),
    setItem: (key, value) => data.set(key, value),
  };
  const client = { openConnection: value => value, sealConnection: value => value };
  try {
    const manager = connections(client);
    manager.save('github', { token: 'fixture' });
    manager.save('documents', { token: 'fixture' });
    manager.save('drive', { id: 'first' });
    assert.equal(manager.canSync('drive'), true);
    assert.equal(manager.canSync('s3'), false);
    assert.throws(() => manager.save('s3', { endpoint: 'https://storage.example', bucket: 'second' }), /ui.sync.choose_one/);
    assert.throws(() => manager.assertSyncTarget('drive', {id: 'different'}), /ui.sync.choose_one/);
    manager.forget('drive');
    manager.save('s3', { endpoint: 'https://storage.example', bucket: 'second' });
    assert.throws(() => manager.save('drive', { id: 'first' }), /ui.sync.choose_one/);
    assert.throws(() => manager.assertSyncTarget('s3', {endpoint: 'https://storage.example', bucket: 'second', prefix: 'different'}), /ui.sync.choose_one/);
    assert.ok(manager.get('github'));
    assert.ok(manager.get('documents'));
  } finally {
    delete globalThis.localStorage;
  }
});
