const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const traceImport = require('node:url').pathToFileURL(path.join(__dirname,'../../app/src-web/debug-log.mjs')).href;

const source = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-fetch.js'));
const modulePromise = import('data:text/javascript;base64,' + source.toString('base64'));

test('plugin HEAD probes use the authorized socket host and preserve upstream status', async t => {
  const networkSource = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-network.js'),'utf8')
    .replace("'./debug-log.mjs'",JSON.stringify(traceImport))
    .replace("import {isProxySchemeUrl,proxyFetch} from './proxy-scheme.js';",
      'const isProxySchemeUrl = () => false; const proxyFetch = async () => { throw Error("no proxy in this test"); };');
  const {bindTraceSignal}=await import(traceImport);
  const {pluginNetworkFetch} = await import('data:text/javascript;base64,' + Buffer.from(networkSource).toString('base64'));
  const pkg = {id:'test',name:'Test plugin'};
  const url = 'https://relay.example/derp/probe';
  const sockets = ['wss://relay.example'];
  const signal = bindTraceSignal(new AbortController().signal,'private-head-trace');
  const bridge = t.mock.method(globalThis,'fetch',async (target,options) => {
    assert.equal(target,url);
    assert.equal(options.method,'HEAD');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    return new Response(null,{status:204,headers:{etag:'"probe"'}});
  });
  await assert.rejects(pluginNetworkFetch(pkg,{method:'HEAD',url},signal,[]),/not authorized/);
  // Merged broker also supports POST (text body, per-method grant); a POST
  // without a text body is rejected before any network call.
  await assert.rejects(pluginNetworkFetch(pkg,{method:'POST',url},signal,sockets),/must be text/);
  assert.equal(bridge.mock.callCount(),0);
  assert.equal((await pluginNetworkFetch(pkg,{method:'HEAD',url},signal,sockets)).status,204);

  let cancelled = false;
  globalThis.wasmAgentCompanions = {extension:true,extensionGuestHttp:true};
  globalThis.wasmAgentPlan = (transport,operation,input,_progress,_guard,trace) => {
    assert.equal(trace,'private-head-trace');assert(!input.includes(trace));
    assert.equal(transport,'auto');
    assert.equal(operation,'http');
    assert.deepEqual(JSON.parse(input),{route:'guest-http',method:'HEAD',url,headers:[]});
    return Object.assign(Promise.resolve({url,status:200,headers:[['etag','"probe"']]}),{
      cancel(){cancelled=true;},
    });
  };
  try {
    const result = await pluginNetworkFetch(pkg,{method:'HEAD',url},signal,sockets);
    assert.deepEqual(result.headers,[['etag','"probe"']]);
    assert.equal(result.data.byteLength,0);
    assert.equal(bridge.mock.callCount(),1);
    assert.equal(cancelled,true);
  } finally {
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentClassifyCompanion;
    delete globalThis.wasmAgentPlan;
  }
});

test('guest fetch sends POST bytes and streams the response', async () => {
  const {guestFetch} = await modulePromise;
  let options, callbacks, resolveRequest;
  const broker = {fetchStream(_url,cb,opts) {
    callbacks=cb; options=opts;
    const promise = new Promise(resolve => {resolveRequest=resolve;});
    queueMicrotask(() => callbacks.onHead({status:200,headers:[['content-type','text/plain']]}));
    return {promise,pull() {
      callbacks.onChunk(new TextEncoder().encode('ok'));
      resolveRequest();
    },cancel() {resolveRequest();}};
  }};
  const response = await guestFetch(broker,'https://example.test/',{method:'POST',body:'hello'});
  assert.equal(Buffer.from(options.bodyB64,'base64').toString(),'hello');
  assert.equal(await response.text(),'ok');
});

test('guest fetch rejects oversized POST and body on GET', async () => {
  const {guestFetch} = await modulePromise;
  const broker = {fetchStream() {throw Error('must not send');}};
  await assert.rejects(guestFetch(broker,'https://example.test/',{body:'data'}),/not allowed/);
  await assert.rejects(guestFetch(broker,'https://example.test/',{method:'POST',body:new Uint8Array(1024*1024+1)}),/exceeds/);
});

test('guest fetch preserves methods and request bodies', async () => {
  const {guestFetch} = await modulePromise;
  for (const method of ['PUT','PATCH','DELETE','OPTIONS']) {
    let sent;
    const broker = {fetchStream(_url,cb,opts) {
      sent=opts;
      const promise=new Promise(resolve=>queueMicrotask(()=>{
        cb.onHead({status:204,headers:[]}); resolve();
      }));
      return {promise,pull(){},cancel(){}};
    }};
    const response=await guestFetch(broker,'https://example.test/',{method,body:'payload'});
    assert.equal(response.status,204);
    assert.equal(sent.method,method);
    assert.equal(Buffer.from(sent.bodyB64,'base64').toString(),'payload');
  }
});

test('extension guest HTTP validates methods and retains their bodies', async () => {
  const source=fs.readFileSync(path.join(__dirname,'../../extension/guest-http.js'));
  const {guestRequest}=await import('data:text/javascript;base64,'+source.toString('base64'));
  for (const method of ['PUT','PATCH','DELETE','OPTIONS','PROPFIND']) {
    const request=guestRequest({url:'https://example.test/',method,headers:[],bodyB64:'aGVsbG8='});
    assert.equal(request.method,method);
    assert.equal(Buffer.from(request.body).toString(),'hello');
  }
  for (const method of ['CONNECT','TRACE','TRACK','BAD METHOD'])
    assert.throws(()=>guestRequest({url:'https://example.test/',method,headers:[]}));
  assert.throws(()=>guestRequest({url:'https://example.test/',method:'GET',headers:[],bodyB64:'aGVsbG8='}));
});

test('guest network retries a negative probe and never uses page fetch when the broker is denied', async () => {
  const source = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-net.js'),'utf8')
    .replace("'./debug-log.mjs'",JSON.stringify(traceImport))
    .replace("import {isProxySchemeUrl,proxyFetchWithMeta} from './proxy-scheme.js';",
      'const isProxySchemeUrl = () => false; const proxyFetchWithMeta = async () => { throw Error("no proxy in this test"); };')
    .replace("import {authorizePluginOrigin,isPrivateOrigin} from './plugin-network.js';",
      'const authorizePluginOrigin = async () => {}; const isPrivateOrigin = () => false;');
  const {guestNetHandler} = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const {bindTraceSignal}=await import(traceImport);
  const hostSignal=bindTraceSignal(new AbortController().signal,'private-guest-trace');
  const previousFetch = globalThis.fetch;
  const calls = [];
  let denied = true;
  globalThis.fetch = async () => { throw Error('Unexpected page fetch'); };
  globalThis.wasmAgentCompanions = {extensionGuestHttp:false};
  globalThis.wasmAgentClassifyCompanion = () => 'native';
  globalThis.wasmAgentPlan = async (_transport, operation, raw,_progress,_guard,trace) => {
    assert.equal(trace,'private-guest-trace');assert(!raw.includes(trace));
    const payload = JSON.parse(raw);
    calls.push([operation,payload]);
    if (operation === 'probe') {
      if (denied) throw Object.assign(Error('Extension origin denied'), {code:'auth.bridge.origin_denied'});
      return JSON.stringify({guestHttp:true});
    }
    return {url:payload.url,status:200,headers:[],reader:{async read() {return {done:true};}}};
  };
  try {
    const message = data => new Promise(resolve => {
      const handler = guestNetHandler({id:'test',name:'test'}, reply => {
        if (reply.error || reply.done) { handler.close(); resolve(reply); }
      },hostSignal);
      handler.message({id:1,...data});
    });
    const request = {op:'fetch',url:'https://no-cors-policy.example/',method:'POST',bodyB64:'aGVsbG8='};
    assert.equal((await message(request)).error,'Extension origin denied');
    denied = false;
    assert.equal((await message(request)).via,'extension');
    assert.deepEqual(calls,[['probe',{}],['probe',{}],['http',{
      route:'guest-http',url:request.url,method:'POST',bodyB64:'aGVsbG8=',headers:[],
    }]]);
  } finally {
    globalThis.fetch = previousFetch;
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentClassifyCompanion;
    delete globalThis.wasmAgentPlan;
  }
});

test('guest network authorizes the actual method and refuses private writes', async () => {
  const authorized = [];
  const source = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-net.js'),'utf8')
    .replace("'./debug-log.mjs'",JSON.stringify(traceImport))
    .replace("import {isProxySchemeUrl,proxyFetchWithMeta} from './proxy-scheme.js';",
      'const isProxySchemeUrl = () => false; const proxyFetchWithMeta = async () => { throw Error("no proxy in this test"); };')
    .replace("import {authorizePluginOrigin,isPrivateOrigin} from './plugin-network.js';",
      `const authorizePluginOrigin = async (id,name,origin,signal,method) => { globalThis.__authorized.push([origin,method]); };
       const isPrivateOrigin = origin => /127\\.0\\.0\\.1|localhost/.test(origin);`);
  const {guestNetHandler} = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  globalThis.__authorized = authorized;
  globalThis.wasmAgentCompanions = {extensionGuestHttp:true};
  globalThis.wasmAgentPlan = async (_transport, operation, raw) => {
    if (operation === 'probe') return JSON.stringify({guestHttp:true});
    const payload = JSON.parse(raw);
    return {url:payload.url,status:200,headers:[],reader:{async read() {return {done:true};}}};
  };
  try {
    const message = data => new Promise(resolve => {
      const handler = guestNetHandler({id:'test',name:'test'}, reply => {
        if (reply.error || reply.done) { handler.close(); resolve(reply); }
      });
      handler.message({id:1,...data});
    });
    // A DELETE is authorized as DELETE, not under the GET scope, and a
    // lowercase method is normalized before authorization.
    assert.equal((await message({op:'fetch',url:'https://api.example.test/item',method:'delete'})).done,true);
    assert.deepEqual(authorized,[['https://api.example.test','DELETE']]);
    // Writes to loopback are refused before any authorization prompt.
    const refused = await message({op:'fetch',url:'http://127.0.0.1:8080/admin',method:'PUT',bodyB64:'aGk='});
    assert.match(refused.error,/loopback\/private/);
    assert.equal(authorized.length,1);
    // Reads to loopback still go through the (warned) grant prompt.
    assert.equal((await message({op:'fetch',url:'http://localhost:8080/',method:'GET'})).done,true);
    assert.deepEqual(authorized[1],['http://localhost:8080','GET']);
  } finally {
    delete globalThis.__authorized;
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentClassifyCompanion;
    delete globalThis.wasmAgentPlan;
  }
});

test('guest network falls back to a native userscript companion', async () => {
  const source = fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-net.js'),'utf8')
    .replace("'./debug-log.mjs'",JSON.stringify(traceImport))
    .replace("import {isProxySchemeUrl,proxyFetchWithMeta} from './proxy-scheme.js';",
      'const isProxySchemeUrl = () => false; const proxyFetchWithMeta = async () => { throw Error("no proxy in this test"); };')
    .replace("import {authorizePluginOrigin,isPrivateOrigin} from './plugin-network.js';",
      'const authorizePluginOrigin = async () => {}; const isPrivateOrigin = () => false;');
  const {guestNetHandler} = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const calls = [];
  globalThis.wasmAgentCompanions = {extensionGuestHttp:false, userscriptGuestHttp:false};
  globalThis.wasmAgentClassifyCompanion = kind => kind === 'userscript' ? 'native' : 'unknown';
  globalThis.wasmAgentPlan = async (transport, operation, raw) => {
    const payload = JSON.parse(raw);
    calls.push([transport,operation]);
    if (operation === 'probe') {
      if (transport === 'auto') throw Object.assign(Error('not found'), {code:'auth.bridge.not_found'});
      return JSON.stringify({guestHttp:true});
    }
    return {url:payload.url,status:200,headers:[],reader:{async read() {return {done:true};}}};
  };
  try {
    const reply = await new Promise(resolve => {
      const handler = guestNetHandler({id:'test',name:'test'}, r => {
        if (r.error || r.done) { handler.close(); resolve(r); }
      });
      handler.message({id:1,op:'fetch',url:'https://api.example.test/',method:'GET'});
    });
    assert.equal(reply.via,'userscript');
    assert.deepEqual(calls,[['auto','probe'],['userscript','probe'],['userscript','http']]);
  } finally {
    delete globalThis.wasmAgentCompanions;
    delete globalThis.wasmAgentClassifyCompanion;
    delete globalThis.wasmAgentPlan;
  }
});

test('registry authentication and digests reach the guest without cookies or redirects', async () => {
  const source = fs.readFileSync(path.join(__dirname,'../../extension/guest-http.js'));
  const {guestResponseHeaders} = await import('data:text/javascript;base64,'+source.toString('base64'));
  const allowed = {
    'docker-content-digest':'sha256:1234',
    'docker-distribution-api-version':'registry/2.0',
    'retry-after':'60',
    'www-authenticate':'Bearer realm="https://auth.example/token"',
  };
  const response = new Response(null,{status:401,headers:{
    ...allowed,'set-cookie':'sid=private',location:'https://other.example/',
  }});
  assert.deepEqual(Object.fromEntries(guestResponseHeaders(response)),allowed);
});

test('registry redirects reauthorize each origin and never forward the original bearer',async()=>{
 const source=fs.readFileSync(path.join(__dirname,'../../app/src-web/plugin-guest-net.js'),'utf8')
  .replace("'./debug-log.mjs'",JSON.stringify(traceImport))
    .replace("import {isProxySchemeUrl,proxyFetchWithMeta} from './proxy-scheme.js';",
   'const isProxySchemeUrl = () => false; const proxyFetchWithMeta = async () => { throw Error("no proxy in this test"); };')
  .replace("import {authorizePluginOrigin,isPrivateOrigin} from './plugin-network.js';",
   "const authorizePluginOrigin=async (id,name,origin)=>globalThis.approved.push(origin);const isPrivateOrigin=o=>o.includes('localhost');");
 const {guestNetHandler}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
 globalThis.wasmAgentCompanions={extensionGuestHttp:true};
 globalThis.approved=[];
 const requests=[];
 let dest='https://storage.example/file';
 globalThis.wasmAgentPlan=async(_,op,raw)=>{
  const req=JSON.parse(raw);requests.push(req);
  const redirect=req.url.startsWith('https://registry.example/');
  return {url:req.url,status:redirect?307:200,headers:redirect?[['x-agent-redirect',dest]]:[],reader:{async read(){return {done:true}},async cancel(){}}};
 };
 const call=()=>new Promise(resolve=>{
  const handler=guestNetHandler({id:'test',name:'test'},reply=>{
   if(reply.error||reply.done){handler.close();resolve(reply);}
  });
  handler.message({id:1,op:'fetch',url:'https://registry.example/v2/library/test/blobs/sha256:'+'a'.repeat(64),method:'GET',headers:[['authorization','Bearer fixture']]});
 });
 try{
  assert.equal((await call()).done,true);
  assert.deepEqual(globalThis.approved,['https://registry.example','https://storage.example']);
  assert.equal(new Headers(requests[1].headers).has('authorization'),false);
  dest='https://localhost/private';
  assert.match((await call()).error,/Unsafe/);
  assert.equal(requests.length,3);
  dest='https://registry.example/again';
  assert.match((await call()).error,/Unsafe/);
  assert.equal(requests.length,8);
 }finally{
  delete globalThis.approved;delete globalThis.wasmAgentPlan;delete globalThis.wasmAgentCompanions;
 }
});
