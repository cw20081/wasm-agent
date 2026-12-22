import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {openRequest} from '../transport.js';
import {guestResponseHeaders} from '../guest-http.js';
import {allowedAppOrigin} from '../origins.js';

test('only exact authorized app origins can call the proxy', () => {
  // Default dev origins, exact port included.
  assert.equal(allowedAppOrigin('http://localhost:8080', []), true);
  assert.equal(allowedAppOrigin('http://127.0.0.1:8080', []), true);
  // Any other loopback port/host is not implicitly trusted.
  assert.equal(allowedAppOrigin('http://localhost:9999', []), false);
  assert.equal(allowedAppOrigin('http://127.0.0.1:9926', []), false);
  assert.equal(allowedAppOrigin('http://[::1]:8080', []), false);
  assert.equal(allowedAppOrigin('http://localhost', []), false);
  // Explicitly listed origins (extension options) are allowed.
  assert.equal(allowedAppOrigin('http://localhost:9999', ['http://localhost:9999']), true);
  assert.equal(allowedAppOrigin('http://[::1]:3000', ['http://[::1]:3000']), true);
  assert.equal(allowedAppOrigin('https://agent.example.com', ['https://agent.example.com']), true);
  assert.equal(allowedAppOrigin('https://other.example.com', ['https://agent.example.com']), false);
  // Listing cannot authorize non-loopback HTTP or a lookalike host.
  assert.equal(allowedAppOrigin('http://example.com', ['http://example.com']), false);
  assert.equal(allowedAppOrigin('https://agent.example.com.evil.test', ['https://agent.example.com']), false);
  assert.equal(allowedAppOrigin('http://localhost:8080/path', []), false);
});

test('Chrome and Firefox manifest share module implementation and content bridge', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.deepEqual(manifest.background.scripts, ['background.js']);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.browser_specific_settings.gecko.id, 'wasm-agent@local');
  assert.deepEqual(manifest.content_scripts[0].js, ['content.js', 'browser-page.js', 'browser-target.js']);
  // Popup guard is injected into controlled tabs only, never declared
  // for every page.
  assert.equal(manifest.content_scripts.length, 1);
  assert.equal(manifest.permissions.includes('scripting'), true);
  assert.equal(manifest.permissions.includes('declarativeNetRequest'), false);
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

test('decision API POST retains the complete JSON body through the extension', async () => {
  const saved = globalThis.fetch;
  const payload = {model:'clef-2', state:'A blue parcel', questions:{
    color:{type:'choice', criteria:{blue:'Blue',red:'Red'}}
  }};
  let observed;
  globalThis.fetch = async (url, options) => {
    observed = {url, options};
    return new Response('{"success":true,"result":{}}');
  };
  try {
    await openRequest({route:'provider', url:'https://api.cloudflare.com/client/v4/accounts/example/ai/run/@cf/cloudflare/clef-2',
      method:'POST', headers:[['Content-Type','application/json'],['Authorization','Bearer test']],
      body:JSON.stringify(payload), stream:false});
    assert.equal(observed.options.method, 'POST');
    assert.deepEqual(JSON.parse(observed.options.body), payload);
  } finally {
    globalThis.fetch = saved;
  }
});

test('guest HTTP preserves upstream status, ranges, and binary request bodies', async () => {
  const saved = globalThis.fetch, calls = [];
  globalThis.fetch = async (url,options) => {
    calls.push({url,options});
    if (options.method === 'HEAD')
      return new Response(null,{status:404,headers:{'set-cookie':'private=1','etag':'"test"'}});
    return new Response(new TextEncoder().encode('part'),{status:206,headers:{'content-range':'bytes 0-3/8'}});
  };
  try {
    const url='http://packages.example.invalid/file';
    const payload={route:'guest-http',url,method:'HEAD',headers:[]};
    const missing=await openRequest(payload);
    assert.equal(missing.status,404);
    assert.deepEqual(guestResponseHeaders(missing),[['etag','"test"']]);
    const partial=await openRequest({...payload,method:'GET',headers:[['range','bytes=0-3']]});
    assert.equal(partial.status,206);
    assert.deepEqual(guestResponseHeaders(partial),[['content-range','bytes 0-3/8']]);
    await openRequest({...payload,method:'POST',bodyB64:'AP8='});
    assert.deepEqual(calls[2].options.body,Uint8Array.of(0,255));
    assert.equal(calls[1].options.headers.get('range'),'bytes=0-3');
    for(const call of calls) {
      assert.equal(call.url,url);
      assert.equal(call.options.redirect,'manual');
      assert.equal(call.options.credentials,'omit');
    }
    await assert.rejects(openRequest({...payload,headers:[['authorization','secret']]}));
    await assert.rejects(openRequest({...payload,headers:[['cookie','private=1']]}));
    await assert.rejects(openRequest({...payload,bodyB64:'AP8='}));
    await assert.rejects(openRequest({...payload,url:'http://user:password@packages.example.invalid/'}));
    assert.equal(calls.length,3);
  } finally {globalThis.fetch=saved;}
});

test('guest HTTP reports a redirect without requesting its destination', async () => {
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url,options) => {
    calls++;
    assert.equal(options.redirect,'manual');
    return {type:'opaqueredirect',status:0,body:null};
  };
  try {
    await assert.rejects(openRequest({route:'guest-http',url:'https://source.example/',method:'GET',headers:[]}),
      /auth\.proxy\.guest_redirect/);
    assert.equal(calls,1);
  } finally {globalThis.fetch = saved;}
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

test('guest HTTP validation errors are clean codes, not raw exceptions', async () => {
  const base = {route:'guest-http', url:'https://packages.example.invalid/file', headers:[]};
  // Lowercase 'get' must not slip a body past the GET/HEAD rule.
  await assert.rejects(openRequest({...base, method:'get', bodyB64:'eA=='}),
    /auth\.provider\.invalid_request/);
  await assert.rejects(openRequest({...base, method:'POST', bodyB64:'!!!not-b64!!!'}),
    /auth\.provider\.invalid_request/);
  await assert.rejects(openRequest({...base, method:'GET', headers:[['accept','a\r\nInjected: 1']]}),
    /auth\.provider\.invalid_header/);
  await assert.rejects(openRequest({...base, method:'GET', url:'not a url'}),
    /auth\.provider\.invalid_url/);
  await assert.rejects(openRequest({route:'guest-http'}),
    /auth\.provider\.invalid_url/);
  await assert.rejects(openRequest({...base, method:'trace'}),
    /auth\.provider\.invalid_request/);
});

test('provider route preserve_status returns upstream error status and body', async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = async () => new Response('{"error":"missing"}',
    {status:404, headers:{'content-type':'application/json'}});
  try {
    const request = {route:'provider', url:'https://api.example.test/v1', method:'GET',
      headers:[], body:'', stream:true};
    await assert.rejects(openRequest(request, undefined));
    const response = await openRequest({...request, preserve_status:true}, undefined);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), '{"error":"missing"}');
  } finally { globalThis.fetch = saved; }
});

test('ACP and MCP RPC streams preserve session headers and keep provider restrictions', async () => {
  const fetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({url, options});
    return new Response(null, {status: 204});
  };
  const request = {
    route: 'agent-rpc', url: 'https://agent.example.test/rpc', body: '',
    headers: [['Acp-Connection-Id', 'connection'], ['Mcp-Session-Id', 'session']],
  };
  try {
    for (const method of ['GET', 'POST', 'DELETE']) {
      assert.equal((await openRequest({...request, method})).status, 204);
      const {options} = calls.at(-1);
      assert.equal(options.method, method);
      assert.equal(options.headers['Acp-Connection-Id'], 'connection');
      assert.equal(options.headers['Mcp-Session-Id'], 'session');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
    }
    await assert.rejects(openRequest({...request, method:'POST', headers:[['Cookie', 'secret']]}));
    await assert.rejects(openRequest({...request, route:'provider', method:'DELETE'}));
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = fetch;
  }
});
