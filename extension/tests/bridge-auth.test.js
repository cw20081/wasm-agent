import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {normalizeAppOrigin} from '../origins.js';

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

test('options entries normalize to exact origins, HTTP only on loopback', () => {
  assert.equal(normalizeAppOrigin('https://agent.example.com'), 'https://agent.example.com');
  assert.equal(normalizeAppOrigin('https://agent.example.com:8443/'), 'https://agent.example.com:8443');
  assert.equal(normalizeAppOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeAppOrigin('http://127.0.0.1:9926'), 'http://127.0.0.1:9926');
  assert.equal(normalizeAppOrigin('http://[::1]:3000'), 'http://[::1]:3000');
  assert.equal(normalizeAppOrigin('http://example.com'), null);
  assert.equal(normalizeAppOrigin('https://agent.example.com/app'), null);
  assert.equal(normalizeAppOrigin('https://user:pass@agent.example.com'), null);
  assert.equal(normalizeAppOrigin('not a url'), null);
});

async function loadContent(origin, appOrigins = []) {
  const source = await readFile(new URL('../content.js', import.meta.url), 'utf8');
  let listener, connects = 0, background;
  const window = {addEventListener: (type, fn) => { if (type === 'message') listener = fn; }};
  const chrome = {
    runtime: {
      id: 'companion', lastError: undefined,
      connect() {
        connects++;
        background = {sent: [], disconnected: false,
          onMessage: {addListener: fn => { background.receive = fn; }},
          onDisconnect: {addListener: fn => { background.drop = fn; }},
          postMessage: message => background.sent.push(message),
          disconnect() { background.disconnected = true; }};
        return background;
      },
    },
    storage: {local: {get: async () => ({appOrigins})}},
  };
  vm.runInNewContext(source, {window, location: {origin}, chrome, URL});
  const page = {sent: [], closed: false, start() {}, close() { page.closed = true; },
    postMessage: message => page.sent.push(message)};
  listener({source: window, origin,
    data: {type: 'wasm-agent-plan-connect-v1', extensionId: 'auto'}, ports: [page]});
  await flush();
  return {page, connects: () => connects, background: () => background};
}

test('content script stays silent on unauthorized origins', async () => {
  for (const origin of ['http://127.0.0.1:9926', 'http://localhost:9999', 'https://evil.example']) {
    const {page, connects} = await loadContent(origin);
    assert.equal(connects(), 0, origin);
    assert.deepEqual(page.sent, [], origin);
  }
});

test('content script connects only on app origins and never answers connected itself', async () => {
  const def = await loadContent('http://localhost:8080');
  assert.equal(def.connects(), 1);
  assert.deepEqual(def.page.sent, []); // no handshake reply from the content script
  def.background().receive({type: 'connected'}); // background, after authorization
  assert.equal(JSON.stringify(def.page.sent), '[{"type":"connected"}]');
  def.background().drop();
  assert.equal(JSON.stringify(def.page.sent),
    '[{"type":"connected"},{"error":"auth.bridge.disconnected"}]');

  // A pre-connected disconnect (authorization failed in background) is silent.
  const denied = await loadContent('http://127.0.0.1:8080');
  denied.background().drop();
  assert.deepEqual(denied.page.sent, []);

  // Options-listed custom origins connect; unlisted ones do not.
  assert.equal((await loadContent('http://localhost:3000', ['http://localhost:3000'])).connects(), 1);
  assert.equal((await loadContent('https://agent.example.com', ['https://agent.example.com'])).connects(), 1);
  assert.equal((await loadContent('http://localhost:3000', [])).connects(), 0);
});

test('background authorizes before connected and silently drops other origins', async () => {
  let connect;
  const local = {appOrigins: []};
  const event = register => ({addListener: register});
  const storage = map => ({
    async get(key) { return key === null ? {...map} : {[key]: map[key]}; },
    async set(entries) { Object.assign(map, entries); },
    async remove(key) { for (const name of [key].flat()) delete map[name]; },
  });
  globalThis.chrome = {
    runtime: {id: 'companion', getURL: path => 'chrome-extension://companion/' + path,
      getManifest: () => ({}), onConnect: event(fn => { connect = fn; }),
      onStartup: event(() => {}), onInstalled: event(() => {})},
    webRequest: {onBeforeRequest: event(() => {})},
    alarms: {onAlarm: event(() => {})},
    notifications: {onClicked: event(() => {}), onClosed: event(() => {})},
    tabs: {onRemoved: event(() => {}), onUpdated: event(() => {}), query: async () => []},
    storage: {local: storage(local), session: storage({})},
  };
  try {
    await import('../background.js');
    const attempt = async (origin, frameId = 0, diagnostics) => {
      const messages = [];
      let receive, disconnected = false;
      connect({name: 'wasm-agent-plan-v1',
        sender: {id: 'companion', url: origin + '/', frameId, tab: {id: 2, windowId: 3}},
        onDisconnect: event(() => {}), onMessage: event(fn => { receive = fn; }),
        postMessage: message => messages.push(message),
        disconnect() { disconnected = true; }});
      receive?.({type: 'probe', payload: {}, diagnostics});
      await flush();
      return {messages, disconnected: () => disconnected};
    };

    // Loopback on a non-default port: no connected, no error, just dropped.
    for (const origin of ['http://127.0.0.1:9926', 'http://localhost:9999', 'https://evil.example']) {
      const result = await attempt(origin);
      assert.deepEqual(result.messages, [], origin);
      assert.equal(result.disconnected(), true, origin);
    }
    // Subframe sender is dropped even on a default origin.
    const framed = await attempt('http://localhost:8080', 1);
    assert.deepEqual(framed.messages, []);
    assert.equal(framed.disconnected(), true);

    // Default origins: connected first, then the probe result.
    for (const origin of ['http://localhost:8080', 'http://127.0.0.1:8080']) {
      const result = await attempt(origin);
      assert.deepEqual(result.messages[0], {type: 'connected'}, origin);
      assert.equal(result.messages[1].type, 'result', origin);
      assert.equal(result.messages[1].value.http, true, origin);
      assert.equal(result.disconnected(), false, origin);
    }

    // Only authorized, explicitly opted-in requests can return telemetry.
    assert.deepEqual((await attempt('https://evil.example',0,1)).messages, []);
    assert.deepEqual((await attempt('http://localhost:8080',1,1)).messages, []);
    const traced=(await attempt('http://localhost:8080',0,1)).messages;
    assert.deepEqual(traced.map(m=>m.type),['connected','diagnostic-v1','result']);
    assert.deepEqual(traced[1],{type:'diagnostic-v1',stage:'identity-check'});
    assert.deepEqual((await attempt('http://localhost:8080',0,true)).messages.map(m=>m.type),['connected','result']);
    // A custom loopback origin works only once listed in options.
    assert.deepEqual((await attempt('http://localhost:3000')).messages, []);
    local.appOrigins = ['http://localhost:3000', 'https://agent.example.com'];
    assert.deepEqual((await attempt('http://localhost:3000')).messages[0], {type: 'connected'});
    assert.deepEqual((await attempt('https://agent.example.com')).messages[0], {type: 'connected'});
  } finally { delete globalThis.chrome; }
});
