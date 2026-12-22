import {test} from 'node:test';
import assert from 'node:assert/strict';

test('popup seal blocks new-tab requests from controlled host and closes child tabs', async () => {
  const session = {};
  const ruleUpdates = [];
  const removed = [];
  let onCreated;
  const storage = {
    async get(key) { return {[key]: session[key]}; },
    async set(entries) { Object.assign(session, entries); },
  };
  globalThis.chrome = {
    storage: {session: storage},
    declarativeNetRequest: {
      async updateSessionRules(update) { ruleUpdates.push(update); },
    },
    tabs: {
      onCreated: {addListener(fn) { onCreated = fn; }},
      onUpdated: {addListener() {}},
      onRemoved: {addListener() {}},
      async remove(id) { removed.push(id); },
    },
  };
  try {
    const {protectBrowserTab, unprotectBrowserTab} = await import('../popup-block.js');
    await protectBrowserTab(10, 'https://site.example/page');
    await protectBrowserTab(11, 'https://site.example/other');
    const last = ruleUpdates.at(-1);
    assert.equal(last.addRules.length, 1);
    assert.deepEqual(last.addRules[0].condition, {
      resourceTypes: ['main_frame'],
      initiatorDomains: ['site.example'],
      excludedTabIds: [10, 11],
    });
    assert.equal(last.addRules[0].action.type, 'block');

    // A popup child of a controlled tab is closed; an unrelated tab is not.
    onCreated({id: 12, openerTabId: 10});
    onCreated({id: 13, openerTabId: 99});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12]);

    // IP-literal hosts cannot be initiatorDomains: no rule, but the
    // child-tab close still applies.
    await protectBrowserTab(20, 'https://127.0.0.1:8443/page');
    assert.equal(ruleUpdates.at(-1).addRules.length, 1);
    onCreated({id: 21, openerTabId: 20});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12, 21]);

    await unprotectBrowserTab(10);
    await unprotectBrowserTab(11);
    await unprotectBrowserTab(20);
    assert.deepEqual(ruleUpdates.at(-1).addRules, []);
    onCreated({id: 22, openerTabId: 10});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(removed, [12, 21]);
  } finally {
    delete globalThis.chrome;
  }
});
