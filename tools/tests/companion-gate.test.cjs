// Companion classification matrix + sensitive-capability gate in
// app/js/proxy-client.js. Run: node --test tools/tests/companion-gate.test.cjs
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
function harness(hostname) {
  const calls = [];
  const ctx = {console, setInterval: () => 0, addEventListener: () => {},
    dispatchEvent: () => {}, CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } }};
  ctx.globalThis = ctx;
  if (hostname) ctx.location = {hostname};
  ctx.wasmAgentPlan = (id, op, json) => {
    calls.push([id, op, json]);
    const promise = Promise.resolve('{}');
    promise.cancel = () => {};
    return promise;
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'app/js/companion-manifest.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'app/js/proxy-client.js'), 'utf8'), ctx);
  return {ctx, calls, manifest: ctx.wasmAgentCompanionManifest};
}

test('classification: native/outdated/unknown/unverified matrix', () => {
  const {ctx, manifest} = harness();
  const classify = ctx.wasmAgentClassifyCompanion;
  const id = (over) => ({kind: 'extension', version: manifest.extension.version,
    buildHash: manifest.extension.buildHash, protocol: 1, integrity: true, ...over});
  const probe = (identity) => ({http: true, browser: true, guestHttp: true, identity});
  assert.equal(classify('extension', probe(id({}))), 'native');
  assert.equal(classify('extension', probe(id({integrity: false}))), 'unknown');
  assert.equal(classify('extension', probe(id({version: '0.7.6', buildHash: 'x'}))), 'outdated');
  assert.equal(classify('extension', probe(id({version: '9.9.9', buildHash: 'x'}))), 'unknown');
  assert.equal(classify('extension', probe(id({buildHash: '0'.repeat(64)}))), 'unknown');
  assert.equal(classify('extension', probe(id({protocol: 2}))), 'unknown');
  assert.equal(classify('extension', probe(id({kind: 'userscript'}))), 'unknown');
  assert.equal(classify('extension', probe(null)), 'outdated');
  assert.equal(classify('extension', probe(null), true), 'unverified');
  assert.equal(classify('extension', null), 'unknown');
  const us = manifest.userscript;
  assert.equal(classify('userscript', probe({kind: 'userscript', version: us.version,
    buildHash: us.buildHash, protocol: 1, integrity: null})), 'native');
  assert.equal(classify('userscript', probe({kind: 'userscript', version: '1.5.0',
    buildHash: 'x', protocol: 1, integrity: null})), 'outdated');
});

test('gate: non-native companion cannot submit, provision, guest-http or schedule', async () => {
  const {ctx, calls} = harness();
  ctx.wasmAgentCompanions = {extensionStatus: 'outdated', userscriptStatus: 'unknown',
    extensionDetected: true, userscriptDetected: true};
  const submit = JSON.stringify({transport: 'extension', op: 'action', turn: 'a'.repeat(32),
    session: 's', request: {request: {version: 1, request_id: 'r1',
      binding: {tab_id: 1, origin: 'https://x.example'},
      action: {type: 'submit', node: 'n1'}}, approved_risk: 'submission'}});
  await assert.rejects(ctx.wasmAgentPlan('auto', 'browser', submit),
    (e) => e.code === 'COMPANION_NOT_NATIVE');
  await assert.rejects(ctx.wasmAgentPlan('auto', 'http',
    JSON.stringify({route: 'guest-http', url: 'https://x.example/', method: 'GET', headers: []})),
    (e) => e.code === 'COMPANION_NOT_NATIVE');
  for (const action of ['enqueue', 'hold', 'schedule-create', 'provision']) {
    await assert.rejects(ctx.wasmAgentPlan('auto', 'background-job',
      JSON.stringify({scope: 'x', request: {action}})),
      (e) => e.code === 'COMPANION_NOT_NATIVE', action);
  }
  assert.deepEqual(calls, [], 'nothing reached the companion');
  // Non-sensitive operations still pass with a warning.
  await ctx.wasmAgentPlan('auto', 'probe', '{}');
  assert.equal(calls.length, 1);
  // Native companion passes the sensitive gate.
  ctx.wasmAgentCompanions.extensionStatus = 'native';
  await ctx.wasmAgentPlan('auto', 'browser', submit);
  assert.equal(calls.length, 2);
});

test('gate: non-native companion cannot click (submit-button bypass) or write origin grants', async () => {
  const {ctx, calls} = harness();
  ctx.wasmAgentCompanions = {extensionStatus: 'outdated', userscriptStatus: 'unknown',
    extensionDetected: true, userscriptDetected: true};
  const click = JSON.stringify({transport: 'extension', op: 'action',
    request: {request: {version: 1, request_id: 'r1',
      binding: {tab_id: 1, origin: 'https://x.example'},
      action: {type: 'click', node: 'n1'}}, approved_risk: 'submission'}});
  await assert.rejects(ctx.wasmAgentPlan('auto', 'browser', click),
    (e) => e.code === 'COMPANION_NOT_NATIVE');
  for (const action of ['origin-grants', 'network-policy']) {
    await assert.rejects(ctx.wasmAgentPlan('auto', 'background-job',
      JSON.stringify({scope: 'x', request: {action, browser: [], network: []}})),
      (e) => e.code === 'COMPANION_NOT_NATIVE', action);
  }
  assert.deepEqual(calls, [], 'nothing reached the companion');
  // Non-submit foreground actions still pass for a non-native companion.
  const scroll = JSON.stringify({op: 'action',
    request: {request: {action: {type: 'scroll', x: 0, y: 10}}}});
  await ctx.wasmAgentPlan('auto', 'browser', scroll);
  assert.equal(calls.length, 1);
});


test('gate: loopback development origin permits non-native sensitive capabilities', async () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
    const {ctx, calls} = harness(hostname);
    ctx.wasmAgentCompanions = {extensionStatus: 'outdated', extensionDetected: true};
    assert.equal(ctx.wasmAgentLocalDevelopment(), true, hostname);
    assert.equal(ctx.wasmAgentCompanionAllows('extension', 'guest-http'), true, hostname);
    await ctx.wasmAgentPlan('auto', 'http',
      JSON.stringify({route: 'guest-http', url: 'https://x.example/', method: 'GET', headers: []}));
    assert.equal(calls.length, 1, hostname);
  }
  const {ctx} = harness('cw20081.github.io');
  ctx.wasmAgentCompanions = {extensionStatus: 'outdated', extensionDetected: true};
  assert.equal(ctx.wasmAgentLocalDevelopment(), false);
  assert.equal(ctx.wasmAgentCompanionAllows('extension', 'guest-http'), false);
});

test('probe: completed probe is reused briefly, fresh bypasses', async () => {
  const {ctx, calls} = harness();
  await ctx.wasmAgentProbeCompanions();
  const afterFirst = calls.length;
  assert.ok(afterFirst > 0);
  await ctx.wasmAgentProbeCompanions();
  assert.equal(calls.length, afterFirst, 'second non-fresh probe must reuse the cached result');
  await ctx.wasmAgentProbeCompanions(true);
  assert.ok(calls.length > afterFirst, 'fresh probe must re-probe');
});
