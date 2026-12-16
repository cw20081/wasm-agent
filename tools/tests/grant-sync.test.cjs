// Grant sync race regression tests for app/js/network-policy.js.
// Run: node --test tools/tests/grant-sync.test.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');

function harness() {
  const store = new Map();
  const events = [];
  const sent = [];
  let gate = null; // when set, background sync waits on it
  let failNext = false;
  const ctx = {
    console, URL, Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o?.detail; } },
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    location: {href: 'https://app.example/', origin: 'https://app.example'},
    document: {baseURI: 'https://app.example/'},
    dispatchEvent: e => { events.push(e.type); return true; },
    addEventListener: () => {},
    confirm: () => true,
  };
  ctx.globalThis = ctx;
  ctx.wasmAgentBackgroundRequest = async source => {
    const request = JSON.parse(source);
    if (gate) await gate;
    if (failNext) { failNext = false; throw Error('BG_TIMEOUT'); }
    sent.push(request);
    return JSON.stringify({ok: true});
  };
  // The module dynamically imports the service-worker grant writer;
  // substitute a no-op so the sync logic itself is what is tested.
  const source = fs.readFileSync(path.join(root, 'app/js/network-policy.js'), 'utf8')
    .replace("const {writeAgentNetworkGrants}=await import(new URL('pwa/network-policy.js',document.baseURI));",
      'const writeAgentNetworkGrants=async()=>{};');
  vm.runInNewContext(source, ctx);
  return {ctx, store, events, sent,
    hold: () => { let release; gate = new Promise(r => { release = r; });
      return () => { gate = null; release(); }; },
    failNextSync: () => { failNext = true; }};
}
const tick = () => new Promise(r => setTimeout(r, 10));

test('revocation during an in-flight sync is not resurrected', async () => {
  const h = harness();
  await tick(); // initial sync
  h.sent.length = 0;
  const release = h.hold();
  const granting = h.ctx.wasmAgentBrowserOriginPolicy.add('https://a.example');
  await tick();
  // Revoke while the grant sync is still in flight, then let it land.
  const revoking = h.ctx.wasmAgentBrowserOriginPolicy.remove('https://a.example');
  release();
  await Promise.all([granting, revoking]);
  const last = h.sent.at(-1);
  assert.deepEqual([...last.browser], [], 'custodian must end with the revocation');
  assert.ok(last.version >= 2, 'version bumped per change');
  // No stale snapshot after the revocation re-adds the origin.
  const revokeIndex = h.sent.findIndex(r => r.browser.length === 0);
  assert.ok(h.sent.slice(revokeIndex).every(r => r.browser.length === 0));
});

test('grant -> revoke -> grant again while syncing is not deduped away', async () => {
  const h = harness();
  await tick();
  h.sent.length = 0;
  const release = h.hold();
  const p1 = h.ctx.wasmAgentBrowserOriginPolicy.add('https://a.example');
  await tick();
  const p2 = h.ctx.wasmAgentBrowserOriginPolicy.remove('https://a.example');
  const p3 = h.ctx.wasmAgentBrowserOriginPolicy.add('https://a.example');
  release();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual([...h.sent.at(-1).browser], ['https://a.example']);
});

test('sync failure is surfaced and retried on next wake', async () => {
  const h = harness();
  await tick();
  h.failNextSync();
  await assert.rejects(
    h.ctx.wasmAgentBrowserOriginPolicy.remove('https://a.example'));
  assert.ok(h.events.includes('wasm-agent-network-grants-sync-error'));
  assert.ok(h.ctx.wasmAgentOriginGrantsSyncError());
  h.sent.length = 0;
  h.ctx.wasmAgentSyncOriginGrants(); // wake retry, lists unchanged
  await tick();
  assert.equal(h.sent.length, 1, 'retry actually re-sent');
  assert.equal(h.ctx.wasmAgentOriginGrantsSyncError(), null);
  assert.ok(h.events.includes('wasm-agent-network-grants-sync-ok'));
});

test('browser grant does not co-grant network; scheme is required', async () => {
  const h = harness();
  await tick();
  await h.ctx.wasmAgentBrowserOriginPolicy.add('https://a.example');
  assert.deepEqual([...h.ctx.wasmAgentBrowserOriginPolicy.list()], ['https://a.example']);
  assert.deepEqual([...h.ctx.wasmAgentNetworkPolicy.list()], [],
    'browsing approval must not write the network list');
  assert.throws(() => h.ctx.wasmAgentNetworkPolicy.add('example.com'),
    /Invalid network origin/, 'no scheme must not resolve to the app origin');
  assert.throws(() => h.ctx.wasmAgentBrowserOriginPolicy.add('example.com'),
    /Invalid network origin/);
  // RPC purpose separation.
  const rpc = h.ctx.wasmAgentBrowserOrigins;
  rpc(JSON.stringify({action: 'add', origin: 'https://b.example', purpose: 'network'}));
  assert.deepEqual(JSON.parse(rpc(JSON.stringify({action: 'list', purpose: 'network'}))),
    ['https://b.example']);
  assert.deepEqual(JSON.parse(rpc(JSON.stringify({action: 'list'}))), ['https://a.example']);
});

test('network denial carries a machine-readable code', async () => {
  const h = harness();
  h.ctx.confirm = () => false;
  await assert.rejects(h.ctx.wasmAgentAuthorizeNetwork('https://a.example/x'),
    e => e.code === 'NETWORK_PERMISSION_DENIED');
});
