import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {openRequest} from '../transport.js';
import {allowedAppOrigin} from '../origins.js';

test('only authorized app origins and loopback can call the proxy', () => {
  assert.equal(allowedAppOrigin('http://localhost:9999', []), true);
  assert.equal(allowedAppOrigin('https://agent.example.com', ['https://agent.example.com']), true);
  assert.equal(allowedAppOrigin('https://other.example.com', ['https://agent.example.com']), false);
  assert.equal(allowedAppOrigin('http://example.com', ['http://example.com']), false);
  assert.equal(allowedAppOrigin('https://agent.example.com.evil.test', ['https://agent.example.com']), false);
});

test('Chrome and Firefox manifest share module implementation and content bridge', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.deepEqual(manifest.background.scripts, ['background.js']);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.browser_specific_settings.gecko.id, 'wasm-agent@local');
  assert.deepEqual(manifest.content_scripts[0].js, ['content.js', 'browser-page.js', 'browser-target.js']);
  assert.equal(manifest.permissions.includes('storage'), true);
});

test('generic provider requests enforce URL and header boundaries', async () => {
  const saved = globalThis.fetch, requests = [];
  globalThis.fetch = async (url, options) => { requests.push({url, options}); return new Response('{}'); };
  try {
    const request = {route:'provider', url:'https://api.groq.com/openai/v1/chat/completions', method:'POST', headers:[['authorization','Bearer secret'],['content-type','application/json']], body:'{}', stream:true};
    await openRequest(request, new AbortController().signal);
    assert.equal(requests[0].url, request.url);
    assert.equal(requests[0].options.redirect, 'error');
    await assert.rejects(openRequest({...request, url:'http://example.com/'}, undefined));
    await assert.rejects(openRequest({...request, url:'https://user:password@example.com/'}, undefined));
    await assert.rejects(openRequest({...request, headers:[['cookie','x']]}, undefined));
    await openRequest({...request, url:'http://localhost:11434/v1/models', method:'GET'}, undefined);
    assert.equal(requests.length, 2);
  } finally { globalThis.fetch = saved; }
});

test('proxy uses only fixed routes with omitted cookies and cache, and abort signal', async () => {
  const saved = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => { requests.push({url, options}); return new Response('{}', {status: 200}); };
  try {
    const abort = new AbortController();
    await openRequest({route: 'models', token: 'SECRET'}, abort.signal);
    assert.equal(requests[0].url, 'https://api.openai.com/v1/models');
    assert.equal(requests[0].options.credentials, 'omit');
    assert.equal(requests[0].options.cache, 'no-store');
    assert.equal(requests[0].options.redirect, 'error');
    assert.equal(requests[0].options.signal, abort.signal);
    await assert.rejects(openRequest({route: 'https://evil.test', token: 'SECRET'}));
    await assert.rejects(openRequest({route: '__proto__', token: 'SECRET'}));
    assert.equal(requests.length, 1);
    await openRequest({route:'chat',token:'API-KEY',body:'{"stream":true}'},abort.signal);
    assert.equal(requests[1].url,'https://api.openai.com/v1/chat/completions');
    assert.equal(requests[1].options.headers.Authorization,'Bearer API-KEY');
    assert.equal(requests[1].options.headers['Content-Type'],'application/json');
    await openRequest({route:'codex_models',token:'device-token',account_id:'account'},abort.signal);
    assert.match(requests[2].url,/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=0\.167\.1$/);
    assert.equal(requests[2].options.headers['ChatGPT-Account-Id'],'account');
    await assert.rejects(openRequest({route:'chat',token:'bad\r\nheader',body:'{}'},abort.signal));
  } finally { globalThis.fetch = saved; }
});
