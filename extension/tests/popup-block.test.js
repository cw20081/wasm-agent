import {test} from 'node:test';
import assert from 'node:assert/strict';

test('popup seal is scoped to controlled tabs only and releases immediately', async () => {
  const session = {};
  const removed = [];
  const injections = [];
  let onCreated, onUpdated, onRemoved;
  globalThis.chrome = {
    storage: {session: {
      async get(key) { return {[key]: session[key]}; },
      async set(entries) { Object.assign(session, entries); },
    }},
    scripting: {
      async executeScript(call) { injections.push(call); },
    },
    tabs: {
      onCreated: {addListener(fn) { onCreated = fn; }},
      onUpdated: {addListener(fn) { onUpdated = fn; }},
      onRemoved: {addListener(fn) { onRemoved = fn; }},
      async remove(id) { removed.push(id); },
    },
  };
  try {
    const {protectBrowserTab, unprotectBrowserTab} = await import('../popup-block.js');
    await protectBrowserTab(10, 'https://site.example/page');
    // Guard injected into the controlled tab only, sealed.
    assert.equal(injections.length, 1);
    assert.deepEqual(injections[0].target, {tabId: 10});
    assert.equal(injections[0].world, 'MAIN');
    assert.deepEqual(injections[0].args, [true]);

    // Re-protecting on every operation does not re-inject.
    await protectBrowserTab(10, 'https://site.example/page');
    assert.equal(injections.length, 1);

    // The user's own tab of the same site loading a page: never injected.
    onUpdated(11, {status: 'loading', url: 'https://site.example/other'});
    onUpdated(11, {status: 'complete'});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(injections.length, 1);

    // Controlled tab loading a new document: guard re-sealed there.
    onUpdated(10, {status: 'loading', url: 'https://site.example/next'});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(injections.length, 2);
    assert.deepEqual(injections[1].target, {tabId: 10});
    assert.deepEqual(injections[1].args, [true]);

    // Popup child of the controlled tab is closed; a tab the user opened
    // from their own same-site tab is not.
    onCreated({id: 12, openerTabId: 10});
    onCreated({id: 13, openerTabId: 11});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12]);

    // Release unseals the live document immediately and stops child-tab
    // closing for that tab.
    await unprotectBrowserTab(10);
    assert.deepEqual(injections.at(-1).target, {tabId: 10});
    assert.deepEqual(injections.at(-1).args, [false]);
    onCreated({id: 14, openerTabId: 10});
    onUpdated(10, {status: 'loading', url: 'https://site.example/again'});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12]);
    assert.equal(injections.filter(c => c.target.tabId === 10 && c.args[0]).length, 2);

    // Closing a controlled tab drops it from the registry.
    await protectBrowserTab(20, 'https://127.0.0.1:8443/page');
    onRemoved(20);
    await new Promise(resolve => setTimeout(resolve, 20));
    onCreated({id: 21, openerTabId: 20});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12]);
  } finally {
    delete globalThis.chrome;
  }
});
