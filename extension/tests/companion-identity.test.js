import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

// Load the app-side manifest + proxy-client in a sandbox with a fake bridge.
async function loadApp(probeValue, hostname = 'example.com', probeFn = null) {
  const manifest = await readFile(new URL('../../app/js/companion-manifest.js', import.meta.url), 'utf8');
  const proxy = await readFile(new URL('../../app/js/proxy-client.js', import.meta.url), 'utf8');
  const calls = [];
  const context = {
    console, setInterval: () => {}, dispatchEvent: () => {}, CustomEvent: class {},
    addEventListener: () => {}, crypto: globalThis.crypto, location: {hostname},
  };
  context.globalThis = context;
  context.wasmAgentPlan = (id, operation, json) => {
    calls.push({id, operation, json});
    const promise = probeFn
      ? probeFn(id, operation, json)
      : Promise.resolve(JSON.stringify(probeValue));
    promise.cancel = () => {};
    return promise;
  };
  vm.runInNewContext(manifest, context);
  vm.runInNewContext(proxy, context);
  return {context, calls, manifest: context.wasmAgentCompanionManifest};
}

test('classification: native / outdated / unknown / unverified', async () => {
  const {context, manifest} = await loadApp({});
  const classify = context.wasmAgentClassifyCompanion;
  const ext = manifest.extension;
  const native = {http: true, identity: {kind: 'extension', version: ext.version,
    buildHash: ext.buildHash, protocol: 1, integrity: true}};
  assert.equal(classify('extension', native), 'native');
  assert.equal(classify('extension', {http: true, identity: {
    ...native.identity, buildHash: ext.variants.chrome.buildHash}}), 'native');
  // Signed 0.7.4 (and any probe-capable pre-identity build): outdated.
  assert.equal(classify('extension', {http: true, guestHttp: true}), 'outdated');
  assert.equal(classify('userscript', {http: true}), 'outdated');
  // Older version with an identity: outdated.
  assert.equal(classify('extension', {identity: {...native.identity, version: '0.7.4'}}), 'outdated');
  // Tampered file: integrity false even though version/hash strings match.
  assert.equal(classify('extension', {identity: {...native.identity, integrity: false}}), 'unknown');
  // Same version, different build: unknown. Newer than the app knows: unknown.
  assert.equal(classify('extension', {identity: {...native.identity, buildHash: 'f'.repeat(64)}}), 'unknown');
  assert.equal(classify('extension', {identity: {...native.identity, version: '99.0.0'}}), 'unknown');
  // Pre-probe 0.5.2 legacy fallback: unverified, degraded but not refused.
  assert.equal(classify('extension', {http: true, browser: true}, true), 'unverified');
  assert.equal(classify('extension', null), 'unknown');
});

test('buildHash covers canonical source files only, not runtime artifacts', async () => {
  // Regression: runtime/agent_runtime.* bytes differ between builds, and
  // CI regenerates the app manifest after rebuilding them. When buildHash
  // included runtime/, the deployed app pinned a hash no source-tree
  // extension (Load unpacked) could report -> unknown. The hash must be
  // recomputable from the repo source files alone.
  const {createHash} = await import('node:crypto');
  const {context, manifest} = await loadApp({});
  const ext = manifest.extension;
  const sourceFiles = ext.files.filter(entry => !entry.path.startsWith('runtime/') && entry.path !== 'companion-identity.js');
  const identityPin = ext.files.find(entry => entry.path === 'companion-identity.js');
  const identityBytes = await readFile(new URL('../companion-identity.js', import.meta.url));
  assert.equal(identityPin.sha256, createHash('sha256').update(identityBytes).digest('hex'));
  assert.ok(sourceFiles.length > 0);
  assert.ok(ext.files.some(entry => entry.path.startsWith('runtime/')),
    'app manifest still pins runtime files for the pre-install verifier');
  const canonical = sourceFiles.map(e => `${e.path}:${e.size}:${e.sha256}\n`).join('');
  assert.equal(createHash('sha256').update(canonical).digest('hex'), ext.buildHash);
  // The identity embedded in the source tree reports the same hash and
  // its self-integrity list contains no runtime/ paths.
  const identity = await readFile(new URL('../companion-identity.js', import.meta.url), 'utf8');
  assert.ok(identity.includes(`buildHash: '${ext.buildHash}'`));
  assert.ok(!identity.includes('"path": "runtime/'));
  // A source-tree extension whose runtime was built differently still
  // classifies native (integrity covers source files only).
  const value = {http: true, identity: {kind: 'extension', version: ext.version,
    buildHash: ext.buildHash, protocol: 1, integrity: true}};
  assert.equal(context.wasmAgentClassifyCompanion('extension', value), 'native');
});

test('honest ceiling: a fake companion copying the identity strings passes classification', async () => {
  // This is a documented limitation, not a bug: runtime self-report cannot
  // prove authenticity. Damage is bounded by exact-origin bridge binding and
  // capability gating for non-native companions; real verification is the
  // pre-install file verifier / store signature.
  const {context, manifest} = await loadApp({});
  const ext = manifest.extension;
  const fake = {http: true, identity: {kind: 'extension', version: ext.version,
    buildHash: ext.buildHash, protocol: 1, integrity: true}};
  assert.equal(context.wasmAgentClassifyCompanion('extension', fake), 'native');
});

test('sensitive capabilities are gated for non-native companions', async () => {
  const {context, calls} = await loadApp({http: true}); // outdated: no identity
  await context.wasmAgentProbeCompanions();
  assert.equal(context.wasmAgentCompanions.extensionStatus, 'outdated');
  assert.equal(context.wasmAgentCompanions.extensionGuestHttp, false);
  const plan = context.wasmAgentPlan;
  await assert.rejects(plan('auto', 'background-job',
    JSON.stringify({request: {action: 'enqueue'}})), /native/);
  await assert.rejects(plan('auto', 'http',
    JSON.stringify({route: 'guest-http', url: 'https://example.com/'})), /native/);
  // Real browser payload shape: {op, request:{request:{action}, approved_risk}}.
  await assert.rejects(plan('auto', 'browser',
    JSON.stringify({op: 'action', request: {request: {action: {type: 'submit'}}}})), /native/);
  await assert.rejects(plan('auto', 'background-job',
    JSON.stringify({request: {action: 'provision'}})), /native/);
  // http/login and read-only background actions still go through (with warning).
  await plan('auto', 'http', JSON.stringify({route: 'provider'}));
  await plan('auto', 'background-job', JSON.stringify({request: {action: 'list'}}));
  assert.ok(calls.some(call => call.operation === 'http'));
});

test('native companion passes the gate', async () => {
  const probe = {};
  const {context, manifest} = await loadApp(probe);
  Object.assign(probe, {http: true, guestHttp: true, identity: {kind: 'extension',
    version: manifest.extension.version, buildHash: manifest.extension.buildHash,
    protocol: 1, integrity: true}});
  await context.wasmAgentProbeCompanions();
  assert.equal(context.wasmAgentCompanions.extensionStatus, 'native');
  assert.equal(context.wasmAgentCompanions.extensionGuestHttp, true);
  await context.wasmAgentPlan('auto', 'background-job',
    JSON.stringify({request: {action: 'enqueue'}}));
});

test('gate waits only for its own kind; concurrent probes dedupe', async () => {
  // Regression: the first sensitive operation after page load waited for
  // BOTH companions to probe. An absent userscript takes the full
  // connect-timeout/retry cycle (~16s) to report not_found, stalling an
  // extension background-job provision behind it (near-term schedules
  // then failed BG_SCHEDULE_PAST). The gate must await only its kind,
  // and overlapping refresh/gate probes must share one in-flight probe.
  let releaseUserscript;
  const userscriptProbe = new Promise(resolve => { releaseUserscript = resolve; });
  const {context, calls, manifest} = await loadApp(null, 'example.com',
    (id, operation) => {
      if (operation === 'probe' && id === 'userscript')
        return userscriptProbe.then(() => { throw Error('auth.bridge.not_found'); });
      if (operation === 'probe')
        return Promise.resolve(JSON.stringify({http: true, guestHttp: true,
          identity: {kind: 'extension', version: manifestRef.extension.version,
            buildHash: manifestRef.extension.buildHash, protocol: 1,
            integrity: true}}));
      return Promise.resolve('{}');
    });
  const manifestRef = manifest;
  // Refresh (both kinds) and the gated operation start together; the
  // operation must complete while the userscript probe is still pending.
  const refresh = context.wasmAgentProbeCompanions();
  const refreshAgain = context.wasmAgentProbeCompanions();
  await context.wasmAgentPlan('auto', 'background-job',
    JSON.stringify({request: {action: 'provision'}}));
  assert.equal(context.wasmAgentCompanions.extensionStatus, 'native');
  assert.equal(calls.filter(c => c.operation === 'probe' && c.id === 'auto').length, 1,
    'concurrent extension probes share one in-flight probe');
  assert.equal(calls.filter(c => c.operation === 'probe' && c.id === 'userscript').length, 1,
    'concurrent userscript probes share one in-flight probe');
  releaseUserscript();
  await Promise.all([refresh, refreshAgain]);
  assert.equal(context.wasmAgentCompanions.userscriptStatus, 'unknown');
  assert.equal(context.wasmAgentCompanions.extensionStatus, 'native');
});

test('loopback development permits an unknown companion without marking it native', async () => {
  for (const hostname of ['localhost', 'localhost.', '127.0.0.1', '[::1]']) {
    const {context, calls} = await loadApp({http:true, guestHttp:true,
      identity:{kind:'extension', protocol:1, version:'99.0.0', integrity:false}}, hostname);
    await context.wasmAgentProbeCompanions();
    assert.equal(context.wasmAgentCompanions.extensionStatus, 'unknown');
    assert.equal(context.wasmAgentCompanions.extensionGuestHttp, true);
    await context.wasmAgentPlan('auto', 'background-job', JSON.stringify({request:{action:'enqueue'}}));
    await context.wasmAgentPlan('auto', 'http', JSON.stringify({route:'guest-http'}));
    await context.wasmAgentPlan('auto', 'browser', JSON.stringify({request:{action:{type:'submit'}}}));
    assert.ok(calls.some(call => call.operation === 'browser'));
  }
});

test('non-loopback hostnames cannot enable the development exception', async () => {
  for (const hostname of ['localhost.example.com', '127.0.0.1.example.com', '192.168.1.2']) {
    const {context} = await loadApp({http:true}, hostname);
    await context.wasmAgentProbeCompanions();
    assert.equal(context.wasmAgentLocalDevelopment(), false);
    await assert.rejects(context.wasmAgentPlan('auto', 'http', JSON.stringify({route:'guest-http'})), /native/);
  }
});

// Exercise the real extension background probe + self-integrity check with a
// mocked extension API and fetch backed by the shipped files.
async function probeExtension(tamperPath, transform) {
  const listeners = {};
  const event = {addListener() {}};
  globalThis.chrome = new Proxy({}, {get: (_target, key) => {
    if (key === 'runtime') return {id: 'test', getURL: path => 'ext://' + path,
      onConnect: {addListener: fn => { listeners.connect = fn; }},
      onInstalled: event, onStartup: event,
      getManifest: () => ({content_security_policy: {extension_pages: "script-src 'self'"}})};
    if (key === 'storage') return {local: {get: async () => ({}), set: async () => {}},
      session: {get: async () => ({}), set: async () => {}, remove: async () => {}}};
    return new Proxy({}, {get: () => event});
  }});
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = String(url).replace('ext://', '');
    let bytes = await readFile(new URL('../' + path, import.meta.url));
    if (path === tamperPath && transform) bytes = transform(bytes);
    else if (path === tamperPath) { bytes = Buffer.from(bytes); bytes[0] ^= 1; }
    return {ok: true, arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)};
  };
  try {
    await import('../background.js?probe=' + Math.random());
    const sent = [];
    let onMessage;
    const port = {name: 'wasm-agent-plan-v1',
      sender: {id: 'test', frameId: 0, tab: {id: 1}, url: 'http://localhost:8080/'},
      onMessage: {addListener: fn => { onMessage = fn; }},
      onDisconnect: event, postMessage: message => sent.push(message), disconnect() {}};
    listeners.connect(port);
    await new Promise(resolve => setTimeout(resolve, 50)); // authorized -> connected
    onMessage({type: 'probe'});
    for (let i = 0; i < 100 && !sent.some(m => m.type === 'result'); i++)
      await new Promise(resolve => setTimeout(resolve, 100));
    return sent.find(m => m.type === 'result')?.value;
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.chrome;
  }
}

test('extension probe reports native identity with integrity true', async () => {
  const value = await probeExtension(null);
  assert.equal(value.identity.kind, 'extension');
  assert.equal(value.identity.protocol, 1);
  assert.equal(value.identity.integrity, true);
  const {context} = await loadApp({});
  assert.equal(context.wasmAgentClassifyCompanion('extension', value), 'native');
});

test('one tampered byte in a shipped file flips integrity to false -> unknown', async () => {
  const value = await probeExtension('transport.js');
  assert.equal(value.identity.integrity, false);
  const {context} = await loadApp({});
  assert.equal(context.wasmAgentClassifyCompanion('extension', value), 'unknown');
});

test('manifest.json ships in AMO serialization form; byte changes fail', async () => {
  // Firefox packaging uses the AMO mechanism (web-ext build of the staged
  // shipped tree) and manifest.json ships as JSON.stringify(..., 2) with
  // no trailing newline -- the exact bytes AMO signing emits -- so the
  // signed package passes raw-byte self-integrity with no special case.
  // Any byte change after packaging, formatting or semantic, must fail.
  const shipped = await readFile(new URL('../manifest.json', import.meta.url), 'utf8');
  assert.equal(shipped, JSON.stringify(JSON.parse(shipped), null, 2));
  const value = await probeExtension('manifest.json', bytes =>
    Buffer.concat([bytes, Buffer.from('\n')]));
  assert.equal(value.identity.integrity, false);
  const {context} = await loadApp({});
  assert.equal(context.wasmAgentClassifyCompanion('extension', value), 'unknown');
});

test('semantic manifest.json change still fails self-integrity', async () => {
  // Adding a permission is a semantic change and must fail.
  const value = await probeExtension('manifest.json', bytes => {
    const manifest = JSON.parse(bytes.toString());
    manifest.permissions.push('cookies');
    return Buffer.from(JSON.stringify(manifest, null, 2));
  });
  assert.equal(value.identity.integrity, false);
  const {context} = await loadApp({});
  assert.equal(context.wasmAgentClassifyCompanion('extension', value), 'unknown');
});
