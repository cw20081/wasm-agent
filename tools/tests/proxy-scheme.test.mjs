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

test('URL query authentication requires a separate credential authorization before dispatch', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  const key = 'L1-TEST-CANARY-NOT-A-REAL-KEY';
  const publicUrl = 'tail://nas.internal/api';
  const secretUrl = publicUrl + '?api_key=' + key;
  try {
    await (await proxyFetch({url: publicUrl})).text();
    assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal']);
    confirmAnswer = false;
    // Do not allow an existing non-credential grant to silently authorize
    // API-key query traffic; a user denial must prevent frame dispatch.
    let rejected = false;
    try { await (await proxyFetch({url: secretUrl})).text(); }
    catch (error) { rejected = error.code === 'NETWORK_PERMISSION_DENIED'; }
    assert.equal(rejected, true,
      'query credential must re-card and reject without dispatch');
    assert.equal(requests.length, 1);
    assert.equal(confirmTexts.length, 2);
    assert.match(confirmTexts.at(-1), /credentials/);
    assert(!confirmTexts.at(-1).includes(key));
    confirmAnswer = true;
    await (await proxyFetch({url: secretUrl})).text();
    assert.equal(requests.at(-1).url, 'https://nas.internal/api?api_key=' + key);
    assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal', 'tail://nas.internal credential']);
    assert(!JSON.stringify([...store]).includes(key));
  } finally { unregister(); confirmAnswer = true; }
});

test('query classification decodes names once, folds case and uses an exact allowlist', async () => {
  const key = 'L1-TEST-CANARY-NOT-A-REAL-KEY';
  const examples = [
    ['KEY=' + key, true], // Google/Gemini-style query auth
    ['%61Pi_%6BEy=' + key, true],
    ['api-key=' + key, true],
    ['apiKey=' + key, true],
    ['Access_Token=' + key, true],
    ['X-Amz-Signature=' + key, true],
    ['api_key=&%41PI_KEY=' + key, true],
    ['api_key=', false],
    ['nextPageToken=' + key, false], // cursor, not an access token
    ['monkey=' + key, false],
    ['api_key_hint=' + key, false],
    ['q=api_key%3D' + key, false],
  ];
  for (const [query, credential] of examples) {
    store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
    const requests = [];
    const unregister = registerFake(pkg, echoHandler(requests));
    try {
      const url = 'tail://nas.internal/api?' + query;
      await (await proxyFetch({url, method: 'HEAD'})).text();
      assert.equal(requests.length, 1);
      assert.equal(confirmTexts.length, 1);
      assert.equal(confirmTexts[0].includes('Warning:'), credential, 'query ' + query);
      assert(!confirmTexts[0].includes(key));
      assert(!JSON.stringify([...store]).includes(key));
      assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal' + (credential ? ' credential' : '')]);
    } finally { unregister(); }
  }
});

function redirectHandler(requests, location) {
  const handler = echoHandler(requests);
  return (message, reply) => {
    if (message.op === 'fetch' && new URL(message.request.url).pathname === '/start') {
      requests.push(message.request);
      reply({id: message.id, head: {status: 302, headers: [['location', location]]}});
    } else handler(message, reply);
  };
}

test('redirect-introduced query credential is authorized before dispatch even to an already granted host', async () => {
  const key = 'L1-REDIRECT-TEST-CANARY';
  for (const host of ['nas.internal', 'other.internal']) {
    store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
    const requests = [];
    const landing = 'https://' + host + '/landed?%61PI_KEY=' + key;
    const unregister = registerFake(pkg, redirectHandler(requests, landing));
    try {
      await (await proxyFetch({url: 'tail://nas.internal/public'})).text();
      if (host !== 'nas.internal')
        await (await proxyFetch({url: 'tail://' + host + '/public'})).text();
      const priorRequests = requests.length;
      const priorPrompts = confirmTexts.length;
      confirmAnswer = false;
      await assert.rejects(
        proxyFetch({url: 'tail://nas.internal/start'}),
        error => error.code === 'NETWORK_PERMISSION_DENIED' && !error.message.includes(key));
      // Only the already granted first hop reached the carrier.
      assert.equal(requests.length, priorRequests + 1);
      assert.equal(confirmTexts.length, priorPrompts + 1);
      assert.match(confirmTexts.at(-1), /credentials/);
      assert(confirmTexts.at(-1).includes('tail://' + host));
      assert(!confirmTexts.at(-1).includes(key));
      confirmAnswer = true;
      await (await proxyFetch({url: 'tail://nas.internal/start'})).text();
      assert.equal(requests.at(-1).url, landing);
      assert(proxyGrants(pkg.id).includes('tail://' + host + ' credential'));
      assert(!JSON.stringify([...store]).includes(key));
    } finally { unregister(); confirmAnswer = true; }
  }
});

test('a credential query is not copied from the first URL onto a credential-free redirect', async () => {
  const key = 'L1-FIRST-HOP-TEST-CANARY';
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, redirectHandler(requests, 'tail://other.internal/landing'));
  try {
    await (await proxyFetch({url: 'tail://nas.internal/start?api_key=' + key})).text();
    assert.equal(requests[0].url, 'https://nas.internal/start?api_key=' + key);
    assert.equal(requests[1].url, 'https://other.internal/landing');
    assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal credential', 'tail://other.internal']);
    assert(confirmTexts.every(text => !text.includes(key)));
  } finally { unregister(); }
});

test('malformed route or redirect errors do not echo raw URL query credentials', async () => {
  const key = 'L1-INVALID-TEST-CANARY';
  store.clear(); bindTail(); confirmAnswer = true;
  for (const url of ['https://example.com/?api_key=' + key, 'tail://user@nas.internal/?api_key=' + key]) {
    await assert.rejects(proxyFetch({url}), error =>
      error.code === 'proxy-error' && !error.message.includes(key));
  }
  const requests = [];
  const unregister = registerFake(pkg, redirectHandler(requests, 'tail://[/?api_key=' + key));
  try {
    await assert.rejects(proxyFetch({url: 'tail://nas.internal/start'}), error =>
      error.code === 'proxy-redirect' && !error.message.includes(key));
    assert.equal(requests.length, 1);
  } finally { unregister(); }
});

// Defense regressions: a regular destination grant must not be sufficient
// for requests containing recognized credential fields. All requests stay in
// the in-memory carrier, and all credential values are synthetic.
test('structured credential fields and conventional auth headers require the credential grant', async () => {
  const dummy = 'SYNTHETIC-TEST-VALUE';
  const url = 'tail://nas.internal/api';
  const json = value => ({headers: [['Content-Type', 'application/json; charset=UTF-8']],
    body: new TextEncoder().encode(JSON.stringify(value))});
  const form = value => ({headers: [['Content-Type', 'application/x-www-form-urlencoded']],
    body: new TextEncoder().encode(new URLSearchParams(value).toString())});
  const cases = [
    ...['secret', 'session_token', 'private_key'].map(name => ({url: url + '?' + name + '=' + dummy})),
    ...['X-Auth-Token', 'Api-Key'].map(name => ({headers: [[name, dummy]]})),
    json({api_key: dummy}),
    json({auth: {password: dummy}}),
    json({nested: [{sessionToken: dummy}]}),
    form({api_key: dummy}),
    form({password: dummy}),
    {...json({Api_Key: dummy}), headers: [['Content-Type', 'application/example+json']]},
  ];
  for (const request of cases) {
    store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
    const requests = [];
    const unregister = registerFake(pkg, echoHandler(requests));
    try {
      await (await proxyFetch({url, method: 'POST', ...json({model: 'local'})})).text();
      assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal POST']);
      confirmAnswer = false;
      await assert.rejects(proxyFetch({url, method: 'POST', ...request}),
        error => error.code === 'NETWORK_PERMISSION_DENIED');
      assert.equal(requests.length, 1);
      assert.equal(confirmTexts.length, 2);
      assert.match(confirmTexts.at(-1), /Warning:.*credentials/);
      assert(!confirmTexts.at(-1).includes(dummy));
      confirmAnswer = true;
      await (await proxyFetch({url, method: 'POST', ...request})).text();
      assert.equal(requests.length, 2);
      assert.deepEqual(proxyGrants(pkg.id),
        ['tail://nas.internal POST', 'tail://nas.internal POST credential']);
      assert(!JSON.stringify([...store]).includes(dummy));
    } finally { unregister(); confirmAnswer = true; }
  }
});

test('ordinary local inference JSON and noncredential fields keep the normal POST grant', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const body = new TextEncoder().encode(JSON.stringify({
      model: 'local-model', max_tokens: 256, top_k: 10,
      messages: [{role: 'user', content: 'Explain password storage and what an API key is.'}],
      tools: [{function: {parameters: {type: 'object', properties: {password: {type: 'string', description: 'Password field'}}}}}],
      metadata: {nextPageToken: 'cursor', api_key_hint: 'hint', api_key: ''},
    }));
    const request = {url: 'tail://nas.internal/v1/chat/completions', method: 'POST',
      headers: [['Content-Type', 'application/json']], body};
    await (await proxyFetch(request)).text();
    await (await proxyFetch(request)).text();
    assert.equal(requests.length, 2);
    assert.equal(confirmTexts.length, 1);
    assert(!confirmTexts[0].includes('Warning:'));
    assert.deepEqual(proxyGrants(pkg.id), ['tail://nas.internal POST']);
  } finally { unregister(); }
});

test('unverified declared JSON uses conservative credential authorization without echoing content', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = false;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const body = new TextEncoder().encode('{broken synthetic body');
    await assert.rejects(proxyFetch({url: 'tail://nas.internal/api', method: 'POST',
      headers: [['Content-Type', 'application/json']], body}),
      error => error.code === 'NETWORK_PERMISSION_DENIED');
    assert.equal(requests.length, 0);
    assert.match(confirmTexts[0], /Warning:.*credentials/);
    assert(!confirmTexts[0].includes('broken synthetic body'));
  } finally { unregister(); confirmAnswer = true; }
});

test('credential body is checked again when a redirect preserves POST', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests, 307));
  try {
    const jsonHeaders = [['content-type', 'application/json']];
    const jsonBody = value => new TextEncoder().encode(JSON.stringify(value));
    // Enroll ordinary POST on the target, not its credential scope.
    await (await proxyFetch({url: 'tail://other.internal/x', method: 'POST',
      headers: jsonHeaders, body: jsonBody({model: 'local'})})).text();
    // First origin may carry credentials; redirect target needs its own
    // credential consent before the same body is forwarded.
    await (await proxyFetch({url: 'tail://nas.internal/api', method: 'POST',
      headers: jsonHeaders, body: jsonBody({password: 'DUMMY'})})).text();
    confirmAnswer = false;
    // Simulate a redirect which explicitly preserves POST and body.
    unregister();
    const redirectRequests = [];
    const handler = echoHandler(redirectRequests);
    const close = registerFake(pkg, (message, reply) => {
      if (message.op === 'fetch' && new URL(message.request.url).pathname === '/start') {
        redirectRequests.push(message.request);
        reply({id: message.id, head: {status: 307, headers: [['location', 'tail://other.internal/x']]}});
      } else handler(message, reply);
    });
    try {
      await assert.rejects(proxyFetch({url: 'tail://nas.internal/start', method: 'POST',
        headers: jsonHeaders, body: jsonBody({password: 'DUMMY'})}),
        error => error.code === 'NETWORK_PERMISSION_DENIED');
      assert.equal(redirectRequests.length, 1);
      assert.match(confirmTexts.at(-1), /Warning:.*credentials/);
      assert(!proxyGrants(pkg.id).includes('tail://other.internal POST credential'));
    } finally { close(); }
  } finally { unregister(); confirmAnswer = true; }
});

test('303 removes POST credential body and uses normal GET authorization after conversion', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = true;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests, 303));
  try {
    await (await proxyFetch({url: 'tail://nas.internal/redirect', method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode(JSON.stringify({password: 'DUMMY'}))})).text();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].method, 'GET');
    assert.deepEqual(proxyGrants(pkg.id),
      ['tail://nas.internal POST credential', 'tail://nas.internal']);
    assert.match(confirmTexts[0], /Warning:.*credentials/);
    assert(!confirmTexts[1].includes('Warning:'));
  } finally { unregister(); }
});

test('JSON inspection field budget falls back to credential authorization', async () => {
  store.clear(); bindTail(); confirmTexts.length = 0; confirmAnswer = false;
  const requests = [];
  const unregister = registerFake(pkg, echoHandler(requests));
  try {
    const body = new TextEncoder().encode(JSON.stringify(Array(100_001).fill(0)));
    await assert.rejects(proxyFetch({url: 'tail://nas.internal/api', method: 'POST',
      headers: [['content-type', 'application/json']], body}),
      error => error.code === 'NETWORK_PERMISSION_DENIED');
    assert.equal(requests.length, 0);
    assert.match(confirmTexts[0], /Warning:.*credentials/);
  } finally { unregister(); confirmAnswer = true; }
});
