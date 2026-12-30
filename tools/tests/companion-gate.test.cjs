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
    const promise = Promise.resolve(op === 'probe' && ctx.probeValue ? JSON.stringify(ctx.probeValue) : '{}');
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

// Issue #37: starting new work must require the same companion verification
// as provisioning it. This executes the production bridge and records actual
// calls to the companion endpoint (rather than relying on UI status).
test('gate: non-native companion cannot dispatch or enable queued background work', async () => {
  for (const status of ['outdated', 'unknown', 'unverified']) {
    const {ctx, calls} = harness('cw20081.github.io');
    ctx.wasmAgentCompanions = {extensionStatus: status, extensionDetected: true};
    const requests = [
      {action:'wake'}, {action:'release'}, {action:'policy', enabled:true},
      // Older queue implementations can call wake on a truthy malformed value.
      {action:'policy', enabled:'yes'}, {action:'future-executor'},
    ];
    const sent = [];
    for (const request of requests) {
      try {
        await ctx.wasmAgentPlan('auto','background-job',JSON.stringify({scope:'x', request}));
        sent.push(request);
      } catch (error) { assert.equal(error.code, 'COMPANION_NOT_NATIVE'); }
    }
    assert.deepEqual(sent, [], status + ' execution requests that reached the companion: ' + JSON.stringify(calls));
    assert.deepEqual(calls, [], 'no execution request reached the companion');
  }
});

test('gate: management remains available but import and unpause require native companion', async () => {
  const {ctx,calls} = harness('cw20081.github.io');
  ctx.wasmAgentCompanions = {extensionStatus:'outdated',extensionDetected:true};
  const send=(request,maintenance=false)=>ctx.wasmAgentPlan('auto','background-job',JSON.stringify({scope:'x',request,maintenance}));
  const normal = [
    'list','session-jobs','schedule-list','audit-list','audit-verify','read','finish',
    'remove','revoke','schedule-remove','invalidate-snapshots','snooze','acknowledge',
  ].map(action=>({action})).concat([{action:'policy'},{action:'policy',enabled:false},
    {action:'policy',notifications:false,locale:'zh-Hant'}]);
  const maintenance = ['prepare','resume','backup-export','backup-rollback','reset'].map(action=>({action}))
    .concat([{action:'cloud-pause',data:true}]);
  for (const request of normal) await send(request);
  for (const request of maintenance) await send(request,true);
  for(const request of [{action:'cloud-pause',data:false},{action:'backup-import',data:{schedules:[]}},
    {action:'future-maintenance'}]) {
    await assert.rejects(send(request,true),e=>e.code==='COMPANION_NOT_NATIVE');
  }
  assert.equal(calls.length,normal.length+maintenance.length,'only management reached the companion');
});

test('gate: native and local-development background execution and maintenance still work', async () => {
  for(const hostname of ['cw20081.github.io','127.0.0.1','localhost','[::1]']) {
    const {ctx,calls,manifest}=harness(hostname);
    const local=hostname!=='cw20081.github.io';
    ctx.wasmAgentCompanions={extensionStatus:local?'outdated':'native',extensionDetected:true};
    ctx.probeValue={identity:{kind:'extension',protocol:manifest.extension.protocol,
      version:manifest.extension.version,buildHash:manifest.extension.buildHash,integrity:true}};
    const messages=[
      {request:{action:'wake'}},{request:{action:'release'}},{request:{action:'policy',enabled:true}},
      {maintenance:true,request:{action:'cloud-pause',data:false}},
      {maintenance:true,request:{action:'backup-import',data:{schedules:[]}}},
    ];
    for(const message of messages)
      await ctx.wasmAgentPlan('auto','background-job',JSON.stringify(message));
    assert.equal(calls.filter(call=>call[1]==='background-job').length,messages.length,hostname);
    assert.equal(calls.filter(call=>call[1]==='probe').length,local?0:messages.length,hostname);
  }
});

test('gate: a former native status cannot wake a downgraded companion', async () => {
  const {ctx,calls}=harness('cw20081.github.io');
  ctx.wasmAgentCompanions={extensionStatus:'native',extensionDetected:true};
  ctx.probeValue={http:true}; // actual current probe identifies old companion
  await assert.rejects(ctx.wasmAgentPlan('auto','background-job',JSON.stringify({request:{action:'wake'}})),
    e=>e.code==='COMPANION_NOT_NATIVE');
  assert.equal(ctx.wasmAgentCompanions.extensionStatus,'outdated');
  assert.deepEqual(calls.map(call=>call[1]),['probe']);
});

test('gate: cancel while checking an execution wake prevents dispatch', async () => {
  const {ctx,calls}=harness('cw20081.github.io');
  ctx.wasmAgentCompanions={extensionStatus:'native',extensionDetected:true};
  let resume;
  ctx.wasmAgentProbeCompanion=()=>new Promise(resolve=>{resume=resolve;});
  const pending=ctx.wasmAgentPlan('auto','background-job',JSON.stringify({request:{action:'wake'}}));
  pending.cancel();
  resume();
  await assert.rejects(pending,e=>e.code==='CANCELLED');
  assert.deepEqual(calls,[]);
});

test('gate: one-hop artifact-v2 requires a native companion except local development', async () => {
  const request=JSON.stringify({route:'artifact-v2',url:'https://example.org/file'});
  for(const status of ['outdated','unknown','unverified']) {
    const {ctx,calls}=harness('app.example.org');
    ctx.wasmAgentCompanions={extensionStatus:status,extensionDetected:true};
    await assert.rejects(ctx.wasmAgentPlan('auto','http',request),e=>e.code==='COMPANION_NOT_NATIVE');
    assert.deepEqual(calls,[]);
  }
  const {ctx,calls}=harness('app.example.org');
  ctx.probeValue={http:true};
  await assert.rejects(ctx.wasmAgentPlan('auto','http',request),e=>e.code==='COMPANION_NOT_NATIVE');
  assert.deepEqual(calls.map(call=>call[1]),['probe']);
  ctx.wasmAgentCompanions.extensionStatus='native';
  await ctx.wasmAgentPlan('auto','http',request);
  assert.equal(calls.at(-1)[1],'http');
  const dev=harness('localhost');
  dev.ctx.wasmAgentCompanions={extensionStatus:'outdated',extensionDetected:true};
  await dev.ctx.wasmAgentPlan('auto','http',request);
  assert.equal(dev.calls.at(-1)[1],'http');
});
