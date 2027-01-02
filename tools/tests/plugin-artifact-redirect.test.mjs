import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {openRequest} from '../../extension/transport.js';
import {bindTraceSignal} from '../../app/src-web/debug-log.mjs';
import {fetchPlugin} from '../../app/src-web/plugin-fetch.js';
import fs from 'node:fs';
import vm from 'node:vm';

// Exercise the real host and extension paths with two isolated loopback
// services. The denied second origin must receive zero requests.
test('artifact route requests the next hop only after authorization',async()=>{
 const hits=[];
 let dest;
 const target=http.createServer((req,res)=>{
   hits.push('target');assert.equal(req.headers.authorization,undefined);assert.equal(req.headers.cookie,undefined);
   res.end('package bytes');
 });
 const origin=http.createServer((req,res)=>{
   hits.push('source');res.writeHead(302,{Location:dest});res.end();
 });
 await Promise.all([target,origin].map(server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))));
 dest='http://127.0.0.1:'+target.address().port+'/download';
 const source='http://127.0.0.1:'+origin.address().port+'/plugin.json';
 let approved=false;
 const steps=[];
 globalThis.location=new URL('http://127.0.0.1:8080');
 globalThis.wasmAgentCompanions={extension:true,userscript:true};
 globalThis.wasmAgentAuthorizeNetwork=async url=>{
   steps.push('auth:'+url);
   if(url===dest&&!approved)throw Object.assign(Error('denied'),{code:'NETWORK_PERMISSION_DENIED'});
 };
 const signal=bindTraceSignal(new AbortController().signal,'test-host-trace');
 globalThis.wasmAgentPlan=async (transport,operation,json,_progress,_check,trace)=>{
   assert.equal(trace,'test-host-trace');
   assert(!json.includes(trace));
   const payload=JSON.parse(json);
   assert.equal(payload.route,'artifact-v2');steps.push('request:'+payload.url);
   const response=await openRequest(payload);
   return {url:response.url,status:response.status,headers:[...response.headers],reader:response.body?.getReader()??{read:async()=>({done:true})}};
 };
 try {
   await assert.rejects(fetchPlugin(source,{signal}),e=>e.code==='NETWORK_PERMISSION_DENIED');
   assert.deepEqual(hits,['source']);assert.deepEqual(steps,['auth:'+source,'request:'+source,'auth:'+dest]);
   approved=true;hits.length=steps.length=0;
   assert.equal(await (await fetchPlugin(source,{signal})).text(),'package bytes');
   assert.deepEqual(hits,['source','target']);
   assert.deepEqual(steps,['auth:'+source,'request:'+source,'auth:'+dest,'request:'+dest]);
   // The legacy companion API never follows, even if an older app asks.
   hits.length=0;await assert.rejects(openRequest({route:'artifact',url:source}),/artifact_redirect/);
   assert.deepEqual(hits,['source']);
   // Direct/manual path preserves the same origin-before-hop check.
   approved=false;hits.length=0;delete globalThis.wasmAgentPlan;
   await assert.rejects(fetchPlugin(source,{signal}),e=>e.code==='NETWORK_PERMISSION_DENIED');
   assert.deepEqual(hits,['source']);
 } finally {
   delete globalThis.location;delete globalThis.wasmAgentCompanions;delete globalThis.wasmAgentAuthorizeNetwork;delete globalThis.wasmAgentPlan;
   target.closeAllConnections();origin.closeAllConnections();target.close();origin.close();
 }
});

test('extension opaque manual redirect exposes exactly one validated Location via its own webRequest event', async()=>{
 const saved=globalThis.fetch;
 const own='chrome-extension://fixture/';
 const listeners=new Set();
 const onHeadersReceived={addListener(fn){listeners.add(fn)},removeListener(fn){listeners.delete(fn)}};
 globalThis.chrome={runtime:{getURL:()=>own},webRequest:{onHeadersReceived}};
 const initial='https://github.com/owner/repo/releases/download/v1/package.zip';
 let location='https://release-assets.githubusercontent.com/file?signed=fixture';
 let ambiguous=false;
 globalThis.fetch=async (url,options)=>{
   assert.equal(url,initial);assert.equal(options.redirect,'manual');
   assert.equal(options.credentials,'omit');assert.equal(options.referrerPolicy,'no-referrer');
   for(const fn of listeners){
    fn({url,method:'GET',statusCode:302,initiator:'https://stranger.example',responseHeaders:[{name:'Location',value:'https://wrong.example/'}]});
    fn({url,method:'GET',statusCode:302,initiator:own,responseHeaders:[{name:'Location',value:location}]});
    if(ambiguous)fn({url,method:'GET',statusCode:302,initiator:own,responseHeaders:[{name:'Location',value:'https://second.example/'}]});
   }
   return {type:'opaqueredirect',status:0,body:null,headers:new Headers()};
 };
 try {
   let response=await openRequest({route:'artifact-v2',url:initial});
   assert.equal(response.status,307);assert.equal(response.headers.get('x-agent-redirect'),location);
   location='http://127.0.0.1/';await assert.rejects(openRequest({route:'artifact-v2',url:initial}),/artifact_redirect/);
   location='https://user:secret@host.test/';await assert.rejects(openRequest({route:'artifact-v2',url:initial}),/artifact_redirect/);
   location='https://release-assets.example/';ambiguous=true;await assert.rejects(openRequest({route:'artifact-v2',url:initial}),/artifact_redirect/);
   assert.equal(listeners.size,0);
 } finally {globalThis.fetch=saved;delete globalThis.chrome;}
});

test('old companion does not get legacy artifact route and opaque page redirect fails closed',async()=>{
 globalThis.location=new URL('https://app.example/');
 globalThis.wasmAgentAuthorizeNetwork=async()=>{};
 globalThis.wasmAgentCompanions={extension:true,userscript:true};
 const calls=[];
 globalThis.wasmAgentPlan=async(_,operation,json)=>{
  const payload=JSON.parse(json);calls.push(payload.route);
  throw Object.assign(Error('old'),{code:'auth.provider.unknown_route'});
 };
 const saved=globalThis.fetch;
 globalThis.fetch=async(url,options)=>{
   calls.push('direct');assert.equal(options.redirect,'manual');
   return {type:'opaqueredirect',status:0,url:'',body:null,headers:new Headers()};
 };
 try{
   await assert.rejects(fetchPlugin('https://source.example/asset'),e=>e.code==='auth.proxy.artifact_redirect');
   assert.deepEqual(calls,['artifact-v2','artifact-v2','direct']);
 }finally{globalThis.fetch=saved;delete globalThis.location;delete globalThis.wasmAgentAuthorizeNetwork;delete globalThis.wasmAgentCompanions;delete globalThis.wasmAgentPlan;}
});

test('userscript artifact request gate and manual redirect handling execute real source function with GM shim',()=>{
 // OpenHttp is encapsulated in the userscript. Extract the complete
 // function, exercising its actual route branch without browser startup.
 const source=fs.readFileSync(new URL('../../userscript/provider-source.js',import.meta.url),'utf8');
 const start=source.indexOf('  function openHttp(');
 assert.notEqual(start,-1);
 const stop=source.indexOf('\n  connectHandler',start);
 // use balanced last boundary before the connection handler
 const text=source.slice(start,stop);
 const end=text.lastIndexOf('\n  }');
 const executable=text.slice(0,end+4);
 const run=(safe,reply,route='artifact-v2')=>{
   const calls=[],messages=[];
   const context=vm.createContext({URL,ArrayBuffer,Uint8Array,TextEncoder,
      guestRedirectSafe:safe,finalUrlOf:r=>r.finalUrl,bridgeXHR(options){calls.push(options);options.onload(reply);return {abort(){}};}});
   vm.runInContext(executable+'\nthis.openHttp=openHttp;',context);
   try{context.openHttp({route,url:'https://source.example/pkg'},value=>messages.push(value),{});}
   catch(error){messages.push({error:error.message});}
   return {calls,messages:JSON.parse(JSON.stringify(messages))};
 };
 let result=run(false,{});assert.equal(result.calls.length,0);assert.equal(result.messages[0].error,'auth.proxy.artifact_unsupported');
 result=run(true,{status:302,responseHeaders:'Location: https://dest.example/package\r\n'});
 assert.equal(result.calls.length,1);assert.equal(result.calls[0].redirect,'manual');assert.equal(result.calls[0].anonymous,true);
 assert.deepEqual(result.messages,[{type:'ready',url:'https://source.example/pkg',status:307,headers:[['x-agent-redirect','https://dest.example/package']]}]);
 result=run(true,{status:302,responseHeaders:'Location: https://dest.example/package'},'artifact');
 assert.equal(result.messages[0].error,'auth.proxy.artifact_redirect');
 result=run(true,{status:302,responseHeaders:'Location: http://dest.example/package'});
 assert.equal(result.messages[0].error,'auth.proxy.artifact_redirect');
 result=run(true,{status:200,finalUrl:'https://source.example/pkg',response:new ArrayBuffer(3)});
 assert.equal(result.messages[0].status,200);assert.equal(result.messages[0].url,'https://source.example/pkg');
});
