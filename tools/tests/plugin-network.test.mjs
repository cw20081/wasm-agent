// Exercises app/src-web/plugin-network.js pluginNetworkFetch against a local
// echo server: GET/POST forwarding, header allowlist, body limits, grants.
// No browser needed: run with `node --test tools/tests/plugin-network.test.mjs`.
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeClipboardRead,authorizePluginOrigin,clearPluginGrants,clipboardGranted,isPrivateOrigin,networkGrants,pluginNetworkFetch} from '../../app/src-web/plugin-network.js';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, v),
  removeItem: (k) => store.delete(k),
};
globalThis.confirm = () => true;
globalThis.dispatchEvent = () => true;

test('plugin network broker forwards GET and POST', async () => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(200, {'Content-Type': 'application/json', 'X-Echo': 'yes'});
      res.end(JSON.stringify({method: req.method, headers: req.headers, body}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pkg = {id: 'test_plugin', name: 'Test'};
  try {
    const get = await pluginNetworkFetch(pkg, {url: base + '/echo', method: 'GET'}, undefined);
    const getBody = JSON.parse(Buffer.from(get.data).toString());
    assert.equal(get.status, 200);
    assert.equal(getBody.method, 'GET');
    assert.ok(get.headers.some(([k]) => k.toLowerCase() === 'x-echo'));

    const post = await pluginNetworkFetch(pkg, {
      url: base + '/echo', method: 'POST',
      headers: [['Content-Type', 'application/json'], ['X-Api-Key', 'secret-key'], ['Accept', 'application/json']],
      body: JSON.stringify({q: 'dune'}),
    }, undefined);
    const postBody = JSON.parse(Buffer.from(post.data).toString());
    assert.equal(post.status, 200);
    assert.equal(postBody.method, 'POST');
    assert.equal(postBody.headers['x-api-key'], 'secret-key');
    assert.equal(postBody.headers['content-type'], 'application/json');
    assert.equal(postBody.body, JSON.stringify({q: 'dune'}));

    for (const [label, req, want] of [
      ['PUT rejected', {url: base + '/echo', method: 'PUT'}, 'GET, HEAD and POST only'],
      ['disallowed header rejected', {url: base + '/echo', method: 'POST', headers: [['X-Custom', 'x']], body: '{}'}, 'header not allowed'],
      ['non-string body rejected', {url: base + '/echo', method: 'POST', headers: [], body: 42}, 'must be text'],
      ['oversized body rejected', {url: base + '/echo', method: 'POST', headers: [], body: 'x'.repeat(1024 * 1024 + 1)}, 'exceeds 1 MiB'],
    ]) {
      await assert.rejects(pluginNetworkFetch(pkg, req, undefined), (e) => {
        assert.match(String(e.message), new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label);
        return true;
      });
    }
    const grants = JSON.parse(store.get('wasm-agent-plugin-network-grants-v1'));
    assert.ok(grants.test_plugin.includes(base), 'GET grant stored');
    assert.ok(grants.test_plugin.includes(base + ' POST'), 'POST grant stored separately');
  } finally {
    server.close();
  }
});

test('grant scopes separate methods and warn on private origins', async () => {
  const prompts = [];
  globalThis.confirm = (text) => { prompts.push(text); return true; };
  await authorizePluginOrigin('scoped','Scoped','https://api.example.test',undefined,'GET');
  await authorizePluginOrigin('scoped','Scoped','https://api.example.test',undefined,'HEAD');
  assert.equal(prompts.length,1,'HEAD shares the GET read grant');
  await authorizePluginOrigin('scoped','Scoped','https://api.example.test',undefined,'DELETE');
  assert.equal(prompts.length,2,'DELETE needs its own grant');
  assert.match(prompts[1],/DELETE/);
  assert.deepEqual(networkGrants('scoped').sort(),
    ['https://api.example.test','https://api.example.test DELETE']);
  await authorizePluginOrigin('scoped','Scoped','http://127.0.0.1:9000',undefined,'POST');
  assert.match(prompts[2],/loopback\/private/);
  for (const origin of ['http://localhost:1','http://127.5.0.1','http://10.0.0.2',
    'http://172.16.0.1','http://192.168.1.1','http://[::1]:8080','http://[fd00::1]'])
    assert.equal(isPrivateOrigin(origin),true,origin);
  for (const origin of ['https://example.com','http://172.32.0.1','http://8.8.8.8'])
    assert.equal(isPrivateOrigin(origin),false,origin);
});

test('clipboard read grant is per-plugin and cleared on uninstall', () => {
  let prompts = 0;
  globalThis.confirm = () => { prompts++; return true; };
  authorizeClipboardRead('clip','Clip');
  authorizeClipboardRead('clip','Clip');
  assert.equal(prompts,1,'second read reuses the recorded grant');
  assert.equal(clipboardGranted('clip'),true);
  clearPluginGrants('clip');
  assert.equal(clipboardGranted('clip'),false);
  assert.deepEqual(networkGrants('clip'),[]);
});

test('clearing grants on uninstall preserves other plugins', () => {
  store.set('wasm-agent-plugin-network-grants-v1',JSON.stringify({
    gone:['https://a.example'],kept:['https://b.example']}));
  store.set('wasm-agent-plugin-clipboard-grants-v1',JSON.stringify({gone:true,kept:true}));
  clearPluginGrants('gone');
  assert.deepEqual(networkGrants('gone'),[]);
  assert.deepEqual(networkGrants('kept'),['https://b.example']);
  assert.equal(clipboardGranted('gone'),false);
  assert.equal(clipboardGranted('kept'),true);
});

test('corrupt grants storage fails visibly instead of wiping other plugins', () => {
  store.set('wasm-agent-plugin-network-grants-v1','{corrupt');
  store.set('wasm-agent-plugin-clipboard-grants-v1',JSON.stringify({kept:true}));
  assert.throws(()=>clearPluginGrants('gone'));
  assert.equal(store.get('wasm-agent-plugin-network-grants-v1'),'{corrupt');
  assert.equal(clipboardGranted('kept'),true);
});

test('private-origin classification does not flag fc/fd hostnames', () => {
  assert.equal(isPrivateOrigin('https://fc.example.com'), false);
  assert.equal(isPrivateOrigin('https://fd.example.com'), false);
  assert.equal(isPrivateOrigin('https://fe80.example.com'), false);
  assert.equal(isPrivateOrigin('http://[fd00::1]'), true);
  assert.equal(isPrivateOrigin('http://[fe80::1]'), true);
  assert.equal(isPrivateOrigin('http://[fc00::1]'), true);
  // Trailing-dot localhost and IPv4-mapped IPv6 are still loopback.
  assert.equal(isPrivateOrigin('http://localhost.:8080'), true);
  assert.equal(isPrivateOrigin('http://[::ffff:127.0.0.1]:8080'), true);
  assert.equal(isPrivateOrigin('http://[::ffff:8.8.8.8]'), false);
});

test('plugin artifact download re-authorizes the redirect final origin', async () => {
  const {fetchPlugin} = await import('../../app/src-web/plugin-fetch.js');
  globalThis.location = {href:'https://app.example/', origin:'https://app.example'};
  const authorized = [];
  globalThis.wasmAgentAuthorizeNetwork = async url => { authorized.push(new URL(url).origin); };
  delete globalThis.wasmAgentPlan;
  const realFetch = globalThis.fetch;
  const requested=[];
  globalThis.fetch = async (url,options) => {
    assert.equal(options.redirect,'manual'); requested.push(url);
    return url==='https://known.example/pkg.zip'
      ? new Response(null,{status:302,headers:{location:'https://stranger.example/pkg.zip'}})
      : new Response('pkg');
  };
  try {
    await fetchPlugin('https://known.example/pkg.zip');
    assert.deepEqual(authorized, ['https://known.example','https://stranger.example'],
      'known origin redirecting to a stranger must confirm the final origin');
    // Denial of the redirect origin stops before requesting it.
    requested.length=0;
    globalThis.wasmAgentAuthorizeNetwork = async url => {
      if (new URL(url).origin === 'https://stranger.example') throw Error('denied');
    };
    await assert.rejects(fetchPlugin('https://known.example/pkg.zip'), /denied/);
    assert.deepEqual(requested,['https://known.example/pkg.zip']);
  } finally {
    globalThis.fetch = realFetch;
    delete globalThis.location;
    delete globalThis.wasmAgentAuthorizeNetwork;
  }
});

test('companion provider route preserves upstream status for plugin fetch', async () => {
  globalThis.confirm = () => true;
  globalThis.wasmAgentCompanions = {extension: true, extensionGuestHttp: false};
  let payload;
  globalThis.wasmAgentPlan = (id, op, json) => {
    payload = JSON.parse(json);
    const bytes = new TextEncoder().encode('{"error":"missing"}');
    let sent = false;
    const promise = Promise.resolve({status: 404,
      headers: [['content-type', 'application/json']],
      reader: {read: async () => sent ? {done: true} : (sent = true, {done: false, value: bytes})}});
    promise.cancel = () => {};
    return promise;
  };
  try {
    const result = await pluginNetworkFetch({id: 'status_plugin', name: 'Status'},
      {url: 'https://api.example.test/missing', method: 'GET'}, undefined);
    assert.equal(payload.preserve_status, true);
    assert.equal(result.status, 404);
    assert.deepEqual(result.headers, [['content-type', 'application/json']]);
    assert.equal(Buffer.from(result.data).toString(), '{"error":"missing"}');
  } finally {
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentPlan;
  }
});

test('permission denial refuses and stores no grant', async () => {
  globalThis.confirm = () => false;
  await assert.rejects(
    authorizePluginOrigin('denied_plugin', 'Denied', 'https://api.example.test', undefined, 'GET'),
    /Plugin network permission denied/);
  assert.deepEqual(networkGrants('denied_plugin'), []);
  await assert.rejects(pluginNetworkFetch({id: 'denied_plugin', name: 'Denied'},
    {url: 'https://api.example.test/x', method: 'POST', headers: [], body: '{}'}, undefined),
    /Plugin network permission denied/);
  assert.deepEqual(networkGrants('denied_plugin'), []);
});

test('auto mode suppresses the clipboard consent prompt but keeps domain prompts', async () => {
  let confirms = 0;
  globalThis.confirm = () => { confirms++; return false; };
  globalThis.wasmAgentAutoAllow = true;
  try {
    authorizeClipboardRead('auto_clip', 'Auto Clip');
    assert.equal(clipboardGranted('auto_clip'), true);
    assert.equal(confirms, 0, 'no clipboard confirm in Auto mode');
    // Stranger-domain authorization is the one retained prompt.
    await assert.rejects(
      authorizePluginOrigin('auto_clip', 'Auto Clip', 'https://stranger.example.test', undefined, 'GET'),
      /Plugin network permission denied/);
    assert.equal(confirms, 1, 'stranger domain still asks in Auto mode');
  } finally {
    delete globalThis.wasmAgentAutoAllow;
    globalThis.confirm = () => true;
  }
});

test('plugin download denial aborts instead of trying the next transport', async () => {
  const {fetchPlugin} = await import('../../app/src-web/plugin-fetch.js');
  globalThis.location = {href:'https://app.example/', origin:'https://app.example'};
  let asks = 0;
  globalThis.wasmAgentAuthorizeNetwork = async url => {
    if (new URL(url).origin === 'https://stranger.example') {
      asks++;
      const denied = Error('Agent network permission denied');
      denied.code = 'NETWORK_PERMISSION_DENIED';
      throw denied;
    }
  };
  globalThis.wasmAgentCompanions = {extension: true, userscript: true};
  let downloads = 0;
  globalThis.wasmAgentPlan = () => {
    downloads++;
    const bytes = new TextEncoder().encode('pkg');
    let sent = false;
    const promise = Promise.resolve({url: 'https://known.example/pkg.zip',status:307,
      headers:[['x-agent-redirect','https://stranger.example/pkg.zip']],
      reader: {read: async () => {throw Error('must not read redirect');}}});
    promise.cancel = () => {};
    return promise;
  };
  try {
    await assert.rejects(fetchPlugin('https://known.example/pkg.zip'),
      e => e.code === 'NETWORK_PERMISSION_DENIED');
    assert.equal(downloads, 1, 'second transport must not re-download');
    assert.equal(asks, 1, 'user must not be re-asked after denying');
  } finally {
    delete globalThis.location;
    delete globalThis.wasmAgentAuthorizeNetwork;
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentPlan;
  }
});
