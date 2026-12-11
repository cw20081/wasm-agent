// Exercises app/src-web/plugin-network.js pluginNetworkFetch against a local
// echo server: GET/POST forwarding, header allowlist, body limits, grants.
// No browser needed: run with `node --test tools/tests/plugin-network.test.mjs`.
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {pluginNetworkFetch} from '../../app/src-web/plugin-network.js';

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
