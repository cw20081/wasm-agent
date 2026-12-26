// Plugin uninstall/reinstall cleanup: removal must delete every per-plugin
// record (grants, vault state/launch/secret grants, cached binary,
// downloaded package) without touching other plugins, and residue from a
// previous incarnation must never resurrect on reinstall.
// Run: node --test tools/tests/plugin-removal.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const runtimeRow = (id, n) => ({
  manifestVersion: 1, id, name: id, version: '1.0.0',
  runtime: {type: 'extism', entry: 'https://example.com/p.wasm'},
  integrity: {sha256: 'a'.repeat(64)},
  interface: {profile: 'extism', export: 'run', name: 'run', description: 'x'},
  revision: uuid(n), artifact: uuid(n + 100), source: null, enabled: true,
});
const workspaceRow = (id, n) => ({
  manifestVersion: 2, id, name: id, version: '1.0.0', bridge: 'javascript',
  componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0', view: 'index.html',
  tools: [{name: 'js_run', description: 'x',
    inputSchema: {type: 'object', properties: {}}, outputSchema: {type: 'string'}}],
  workspaceManifest: `/workspace/wasm-plugin-downloads/${uuid(n)}/manifest.json`,
  workspaceIntegrity: 'b'.repeat(64), workspaceDownload: false,
  workspaceLaunchDefaults: {hostname: 'default'},
  revision: uuid(n + 200), source: null, enabled: true, sandbox: true,
});

function setup(seed = {}) {
  const store = new Map(Object.entries(seed));
  const calls = {grants: [], vault: [], binary: [], download: [], registryAtVault: []};
  const source = fs.readFileSync('app/src-web/tool-registry.js', 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/export /g, '');
  const sandbox = {
    console, URL, TextEncoder, TextDecoder, AbortSignal, Event, crypto: globalThis.crypto,
    document: {baseURI: 'http://localhost/', createElement: () => ({})},
    location: {origin: 'http://localhost'},
    confirm: () => true,
    dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {},
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    componentWorld: 'wasm-agent:ui-plugin/plugin@1.0.0',
    inspectPlugin: async () => {}, workspaceFile: async () => {},
    workspaceDirectory: async () => {}, fetchBytes: async () => new Uint8Array(),
    binaryManifest: value => ({runtime: value.runtime, integrity: value.integrity,
      interface: value.interface,
      tools: [{name: 'run', description: 'x',
        inputSchema: {type: 'object', properties: {}}, outputSchema: {type: 'string'}}]}),
    downloadBinary: async () => new ArrayBuffer(4),
    removeBinary: async id => { calls.binary.push(id); },
    runBinary: async () => {}, saveBinary: async () => {}, forgetBinaryState: () => {},
    connectToolFrame: () => ({close() {}, navigation() {}}),
    checkExchangeName: () => {}, receivePluginFile: async () => {}, sendPluginFile: async () => {},
    fetchPlugin: async () => { throw Error('no network in test'); }, maxPluginBytes: 1024,
    downloadWorkspacePlugin: async () => {},
    isWorkspaceDownload: path => /^\/workspace\/wasm-plugin-downloads\/[0-9a-f-]{36}\/manifest\.json$/.test(path || ''),
    isWorkspaceManifest: () => true, mountWorkspacePlugin: async () => {},
    pluginFrameBlobUrl: async () => 'blob:x', readWorkspacePlugin: async () => {},
    removeWorkspaceDownload: async path => { calls.download.push(path); },
    workspaceFrameUrl: () => 'http://localhost/plugin-frame.html',
    clearPluginGrants: id => { calls.grants.push(id); },
    clearProxyGrants: () => {}, clearProxySelection: () => {},
    clearPluginSchemeSettings: () => {}, pluginSchemeSettings: () => ({}),
    setProxyPackagesProvider: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source +
    '\nglobalThis.__api={schema:spec=>schema(JSON.parse(JSON.stringify(spec))),checkValue,packages,changePackage,bindPluginVault,installPackage};', sandbox);
  const client = (fail = false) => ({
    removePluginData(id) {
      calls.vault.push(id);
      calls.registryAtVault.push(store.get('wasm-agent-ui-tools-v1') || '[]');
      if (fail) throw Error('locked');
    },
  });
  return {api: sandbox.__api, store, calls, client};
}
const registry = rows => ({'wasm-agent-ui-tools-v1': JSON.stringify(rows)});

test('removal clears grants, vault data, binary and download folder only for that plugin', async () => {
  const target = workspaceRow('target_plugin', 1);
  const other = runtimeRow('other_plugin', 2);
  const {api, store, calls, client} = setup(registry([target, other]));
  api.bindPluginVault(client());
  await api.changePackage('target_plugin', null);
  assert.deepEqual(calls.grants, ['target_plugin']);
  assert.deepEqual(calls.vault, ['target_plugin']);
  // workspaceDownload flag is false, but the path shape still identifies a
  // downloaded package folder that must be deleted.
  assert.deepEqual(calls.download, [target.workspaceManifest]);
  assert.deepEqual(JSON.parse(store.get('wasm-agent-ui-tools-v1')).map(r => r.id),
    ['other_plugin']);
  assert.equal(store.get('wasm-agent-plugin-removed-v1'), undefined);
});

test('removal without a bound vault client queues a tombstone flushed after reinstall', async () => {
  const target = runtimeRow('target_plugin', 1);
  const other = runtimeRow('other_plugin', 2);
  const {api, store, calls, client} = setup(registry([target, other]));
  // No bindPluginVault: agent-tool uninstall in a fresh session.
  await api.changePackage('target_plugin', null);
  assert.deepEqual(calls.vault, []);
  assert.deepEqual(JSON.parse(store.get('wasm-agent-plugin-removed-v1')), ['target_plugin']);
  // Reinstall the same id before settings/panel ever bind the vault.
  store.set('wasm-agent-ui-tools-v1', JSON.stringify([other, runtimeRow('target_plugin', 3)]));
  api.bindPluginVault(client());
  // The tombstone must delete the previous incarnation's vault data even
  // though the plugin is installed again (regression: it was dropped).
  assert.deepEqual(calls.vault, ['target_plugin']);
  assert.equal(store.get('wasm-agent-plugin-removed-v1'), undefined);
});

test('vault cleanup failure is surfaced and queued for retry', async () => {
  const target = runtimeRow('target_plugin', 1);
  const other = runtimeRow('other_plugin', 2);
  const {api, store, calls, client} = setup(registry([target, other]));
  api.bindPluginVault(client(true));
  await assert.rejects(() => api.changePackage('target_plugin', null),
    /cleanup was incomplete: locked/);
  assert.deepEqual(calls.grants, ['target_plugin']);
  assert.deepEqual(calls.binary, [target.artifact]);
  assert.deepEqual(JSON.parse(store.get('wasm-agent-plugin-removed-v1')), ['target_plugin']);
  assert.deepEqual(JSON.parse(store.get('wasm-agent-ui-tools-v1')).map(r => r.id),
    ['other_plugin']);
});

const manifestFile = id => {
  const text = JSON.stringify({manifestVersion: 1, id, name: id, version: '1.0.0',
    runtime: {type: 'extism', entry: 'https://example.com/p.wasm'},
    integrity: {sha256: 'a'.repeat(64)},
    interface: {profile: 'extism', export: 'run', name: 'run', description: 'x'}});
  return {size: text.length, text: async () => text};
};

test('fresh install clears stale per-plugin data before registering', async () => {
  const other = runtimeRow('other_plugin', 2);
  const {api, store, calls, client} = setup(registry([other]));
  api.bindPluginVault(client());
  await api.installPackage({file: manifestFile('new_plugin')});
  assert.deepEqual(calls.grants, ['new_plugin']);
  assert.deepEqual(calls.vault, ['new_plugin']);
  assert.ok(!calls.registryAtVault[0].includes('new_plugin'),
    'stale data cleared before the new row is registered');
  assert.deepEqual(JSON.parse(store.get('wasm-agent-ui-tools-v1')).map(r => r.id).sort(),
    ['new_plugin', 'other_plugin']);
});

test('fresh install without a bound client queues residue deletion for next bind', async () => {
  const {api, store, calls, client} = setup(registry([]));
  await api.installPackage({file: manifestFile('new_plugin')});
  assert.deepEqual(calls.vault, []);
  assert.deepEqual(JSON.parse(store.get('wasm-agent-plugin-removed-v1')), ['new_plugin']);
  api.bindPluginVault(client());
  assert.deepEqual(calls.vault, ['new_plugin']);
  assert.equal(store.get('wasm-agent-plugin-removed-v1'), undefined);
});

test('update install keeps existing per-plugin data', async () => {
  const target = runtimeRow('target_plugin', 1);
  const {api, calls, client} = setup(registry([target]));
  api.bindPluginVault(client());
  await api.installPackage({file: manifestFile('target_plugin'), update: 'target_plugin'});
  assert.deepEqual(calls.vault, []);
  assert.deepEqual(calls.grants, []);
});

test('tool registry preserves string choices and rejects invalid operations before dispatch', () => {
  const {api} = setup();
  const rule = api.schema({type:'string',enum:['wait','poll','cancel']});
  assert.equal(api.checkValue(rule,'unknown'),false);
  assert.equal(api.checkValue(rule,'wait'),true);
  assert.deepEqual([...rule.enum],['wait','poll','cancel']);
  for (const values of [[],[false],['a',42],'wait']) {
    assert.throws(()=>api.schema({type:'string',enum:values}));
  }
});
