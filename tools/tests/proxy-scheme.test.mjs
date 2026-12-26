// Exercises app/src-web/proxy-scheme.js: manifest validation, routing,
// destination authorization, redirect mapping, unregistered fail-closed,
// credential scope and streaming backpressure. No browser needed:
// run with `node --test tools/tests/proxy-scheme.test.mjs`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateProxySchemes, isProxySchemeUrl, setProxyPackagesProvider,
  registerProxyFrame, proxyFetch, proxyGrants, selectProxyScheme,
  pluginSchemeSettings, setPluginSchemeSettings,
} from '../../app/src-web/proxy-scheme.js';

const store = new Map();
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
};
globalThis.dispatchEvent = () => true;
let confirmAnswer = true;
const confirmTexts = [];
globalThis.confirm = text => { confirmTexts.push(text); return confirmAnswer; };

const invalid = () => Error('invalid');
const pkg = {id: 'tail_plugin', name: 'Tail', revision: 'rev1', enabled: true};
setProxyPackagesProvider(() => [pkg]);
// The binding is an independent user setting; nothing seeds it.
const bindTail = () => setPluginSchemeSettings(pkg.id, [{scheme: 'tail', targetScheme: 'https'}]);

// Fake frame port: handler receives the rewritten request and replies
// head/chunk/done honoring pull credits.
function registerFake(pkg, handler) {
  const port = fakeFrame(handler);
  const unregister = registerProxyFrame(pkg, port);
  port.onmessage({data: {op: 'ready', proxyHandler: true}});
  return unregister;
}
function fakeFrame(handler) {
  const port = {
    onmessage: null,
    sent: [],
    close() {},
    postMessage(message) {
      port.sent.push(message);
      queueMicrotask(() => handler(message, reply => port.onmessage?.({data: reply})));
    },
  };
  return port;
}
function echoHandler(requests, redirectStatus = 302) {
  const pending = new Map();
  return (message, reply) => {
    if (message.op === 'fetch') {
      requests.push(message.request);
      const url = message.request.url;
      if (url.endsWith('/redirect')) {
        reply({id: message.id, head: {status: redirectStatus, headers: [['location', 'https://nas.internal/landed']]}});
        pending.set(message.id, ['']);
      } else if (url.endsWith('/redirect-other')) {
        reply({id: message.id, head: {status: 302, headers: [['location', 'tail://other.internal/x']]}});
        pending.set(message.id, ['']);
      } else {
        reply({id: message.id, head: {status: 200, headers: [['content-type', 'text/plain']]}});
        pending.set(message.id, ['hello ', 'proxy']);
      }
    } else if (message.op === 'pull') {
      const chunks = pending.get(message.id) || [];
      if (chunks.length) {
        const chunk = new TextEncoder().encode(chunks.shift());
        reply({id: message.id, chunk: chunk.buffer});
      } else {
        pending.delete(message.id);
        reply({id: message.id, done: true});
      }
    } else if (message.op === 'cancel') {
      pending.delete(message.id);
    }
  };
}

test('manifest validation rejects reserved and malformed schemes', () => {
  assert.deepEqual(validateProxySchemes([{scheme: 'tail', targetScheme: 'https'}], invalid),
    [{scheme: 'tail', targetScheme: 'https'}]);
  assert.deepEqual(validateProxySchemes([{scheme: 'TAIL'}], invalid),
    [{scheme: 'tail', targetScheme: 'https'}]);
  for (const bad of [
    [{scheme: 'https'}], [{scheme: 'file'}], [{scheme: 'javascript'}],
    [{scheme: 'tail', targetScheme: 'ftp'}], [{scheme: '1tail'}],
    [{scheme: 'tail'}, {scheme: 'tail'}], [], 'tail',
    [{scheme: 'tail', extra: true}],
  ]) assert.throws(() => validateProxySchemes(bad, invalid), /invalid/);
  assert.equal(validateProxySchemes(undefined, invalid), undefined);
  assert.equal(isProxySchemeUrl('tail://nas.internal/x'), true);
  assert.equal(isProxySchemeUrl('https://example.com'), false);
  assert.equal(isProxySchemeUrl('file:///etc/passwd'), false);
});

test('routing rewrites scheme, authorizes destination, streams body', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const response = await proxyFetch({url: 'tail://nas.internal:8443/api', method: 'GET', headers: []});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'hello proxy');
    assert.equal(requests[0].url, 'https://nas.internal:8443/api');
    assert.equal(confirmTexts.length, 1);
    assert.match(confirmTexts[0], /tail:\/\/nas\.internal:8443/);
    assert.match(confirmTexts[0], /Tail/);
    assert.deepEqual(proxyGrants('tail_plugin'), ['tail://nas.internal:8443']);
    // Granted destination does not card again.
    const again = await proxyFetch({url: 'tail://nas.internal:8443/api', method: 'GET', headers: []});
    assert.equal(await again.text(), 'hello proxy');
    assert.equal(confirmTexts.length, 1);
    // Write method is a separate scope and cards again.
    await proxyFetch({url: 'tail://nas.internal:8443/api', method: 'POST', headers: [], body: new TextEncoder().encode('x')});
    assert.equal(confirmTexts.length, 2);
    // Credential-bearing request cards with the credential warning.
    await proxyFetch({url: 'tail://nas.internal:8443/api', method: 'POST',
      headers: [['authorization', 'Bearer k']], body: new TextEncoder().encode('x')});
    assert.equal(confirmTexts.length, 3);
    assert.match(confirmTexts[2], /credentials/);
  } finally { unregister(); }
});

test('denied destination never reaches the plugin', async () => {
  store.clear(); bindTail(); confirmAnswer = false;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    await assert.rejects(
      proxyFetch({url: 'tail://secret.internal/', method: 'GET', headers: []}),
      /permission denied/);
    assert.equal(requests.length, 0);
  } finally { unregister(); confirmAnswer = true; }
});

test('unregistered scheme fails closed, never downgrades', async () => {
  await assert.rejects(
    proxyFetch({url: 'onion://example.onion/', method: 'GET', headers: []}),
    error => error.code === 'scheme-unregistered' && /not sent directly/.test(error.message));
});

test('redirect in target-scheme form maps back to proxy scheme', async () => {
  store.clear(); bindTail(); confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const response = await proxyFetch({url: 'tail://nas.internal/redirect', method: 'GET', headers: []});
    assert.equal(await response.text(), 'hello proxy');
    assert.deepEqual(requests.map(r => r.url),
      ['https://nas.internal/redirect', 'https://nas.internal/landed']);
  } finally { unregister(); }
});

test('303 preserves HEAD and converts POST to GET', async () => {
  store.clear(); bindTail(); confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests, 303));
  try {
    for (const method of ['HEAD', 'POST']) {
      const response = await proxyFetch({url: 'tail://nas.internal/redirect', method});
      await response.text();
    }
    assert.deepEqual(requests.map(r => r.method), ['HEAD', 'HEAD', 'POST', 'GET']);
  } finally { unregister(); }
});

test('redirect to another proxy host re-authorizes', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const response = await proxyFetch({url: 'tail://nas.internal/redirect-other', method: 'GET', headers: []});
    assert.equal(await response.text(), 'hello proxy');
    assert.equal(confirmTexts.length, 2);
    assert.match(confirmTexts[1], /other\.internal/);
  } finally { unregister(); }
});

test('ambiguous scheme requires a carrier choice', async () => {
  const other = {...pkg, id: 'tail_two', name: 'Tail Two', revision: 'rev2'};
  store.clear(); bindTail();
  setPluginSchemeSettings(other.id, [{scheme: 'tail', targetScheme: 'https'}]);
  setProxyPackagesProvider(() => [pkg, other]);
  try {
    await assert.rejects(
      proxyFetch({url: 'tail://nas.internal/', method: 'GET', headers: []}),
      error => error.code === 'scheme-ambiguous');
    selectProxyScheme('tail', 'tail_plugin');
    const requests = [];
    const unregister = registerFake(pkg, echoHandler(requests));
    try {
      const response = await proxyFetch({url: 'tail://nas.internal/', method: 'GET', headers: []});
      assert.equal(await response.text(), 'hello proxy');
    } finally { unregister(); }
  } finally {
    setProxyPackagesProvider(() => [pkg]);
    selectProxyScheme('tail', null);
  }
});

test('proxy plugin cannot route through itself', async () => {
  await assert.rejects(
    proxyFetch({url: 'tail://nas.internal/', method: 'GET', headers: []},
      {callerPluginId: 'tail_plugin'}),
    error => error.code === 'proxy-recursion');
});

import {pluginNetworkFetch} from '../../app/src-web/plugin-network.js';
import {guestNetHandler} from '../../app/src-web/plugin-guest-net.js';

test('plugin consumer fetch routes through proxy', async () => {
  store.clear(); bindTail(); confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const result = await pluginNetworkFetch(
      {id: 'consumer_plugin', name: 'Consumer'},
      {url: 'tail://nas.internal/api', method: 'GET', headers: []}, undefined);
    assert.equal(result.status, 200);
    assert.equal(Buffer.from(result.data).toString(), 'hello proxy');
    assert.equal(requests[0].url, 'https://nas.internal/api');
  } finally { unregister(); }
});

test('guest consumer fetch routes through proxy with pull backpressure', async () => {
  store.clear(); bindTail(); confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const messages = [];
    const handler = guestNetHandler({id: 'guest_plugin', name: 'Guest'},
      message => messages.push(message));
    handler.message({id: 1, op: 'fetch', url: 'tail://nas.internal/api', method: 'GET', pull: true});
    // Pull until done.
    for (let i = 0; i < 20 && !messages.some(m => m.done); i++) {
      await new Promise(r => setTimeout(r, 10));
      handler.message({id: 1, op: 'pull'});
    }
    const head = messages.find(m => m.head);
    assert.equal(head.head.status, 200);
    assert.equal(head.head.via, 'proxy');
    assert.equal(head.head.finalUrl, 'tail://nas.internal/api');
    const body = Buffer.concat(messages.filter(m => m.chunk).map(m => Buffer.from(m.chunk))).toString();
    assert.equal(body, 'hello proxy');
    assert.equal(requests[0].url, 'https://nas.internal/api');
    handler.close();
  } finally { unregister(); }
});

test('risk-filter words do not apply to proxy destinations or response bodies', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  // Response body full of filter words must pass through unscanned.
  const handler = (message, reply) => {
    if (message.op === 'fetch') {
      requests.push(message.request);
      reply({id: message.id, head: {status: 200, headers: [['content-type', 'text/plain']]}});
      handler.pending = ['checkout payment personal data 付款 個資'];
    } else if (message.op === 'pull') {
      const chunk = handler.pending?.shift();
      if (chunk) reply({id: message.id, chunk: new TextEncoder().encode(chunk).buffer});
      else reply({id: message.id, done: true});
    }
  };
  const unregister = registerFake(pkg, handler);
  try {
    // Destination host/path/query full of filter words: only the normal
    // stranger-destination card, no risk-filter review card.
    const body = await (await proxyFetch(
      {url: 'tail://checkout.internal/payment?email=a@b.example', method: 'GET', headers: []})).text();
    assert.equal(body, 'checkout payment personal data 付款 個資');
    assert.equal(confirmTexts.length, 1);
    assert.doesNotMatch(confirmTexts[0], /risk filter/i);
    // Granted destination never re-cards, even if a stray risk hook exists:
    // filter words are browser-controller only.
    globalThis.wasmAgentProxyRiskCheck = () => true;
    await (await proxyFetch(
      {url: 'tail://checkout.internal/payment?email=a@b.example', method: 'GET', headers: []})).text();
    assert.equal(confirmTexts.length, 1);
    assert.deepEqual(proxyGrants('tail_plugin'), ['tail://checkout.internal']);
  } finally {
    delete globalThis.wasmAgentProxyRiskCheck;
    unregister();
  }
});

test('binding lives in independent plugin settings: rename reroutes, old name fail-closed', async () => {
  store.clear(); confirmAnswer = true;
  // No manifest suggestion and no seeding: unbound until the user defines it.
  assert.deepEqual(pluginSchemeSettings(pkg), []);
  await assert.rejects(
    proxyFetch({url: 'tail://nas.internal/api', method: 'GET', headers: []}),
    /No plugin settings bind tail:\/\//);
  bindTail();
  assert.deepEqual(pluginSchemeSettings(pkg), [{scheme: 'tail', targetScheme: 'https'}]);
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    await (await proxyFetch({url: 'tail://nas.internal/api', method: 'GET', headers: []})).text();
    assert.equal(requests.at(-1).url, 'https://nas.internal/api');
    // User renames the binding in settings: routing follows immediately,
    // the plugin only ever sees the rewritten http(s) request.
    setPluginSchemeSettings(pkg.id, [{scheme: 'mesh', targetScheme: 'http'}]);
    await (await proxyFetch({url: 'mesh://nas.internal/api', method: 'GET', headers: []})).text();
    assert.equal(requests.at(-1).url, 'http://nas.internal/api');
    await assert.rejects(
      proxyFetch({url: 'tail://nas.internal/api', method: 'GET', headers: []}),
      /No plugin settings bind tail:\/\//);
    // Clearing the settings unbinds entirely; nothing resurrects it.
    setPluginSchemeSettings(pkg.id, []);
    assert.deepEqual(pluginSchemeSettings(pkg), []);
    await assert.rejects(
      proxyFetch({url: 'mesh://nas.internal/api', method: 'GET', headers: []}),
      /scheme-unregistered|No plugin settings bind/);
    assert.throws(() => setPluginSchemeSettings(pkg.id, [{scheme: 'https'}]), /Invalid/);
  } finally { unregister(); }
});
