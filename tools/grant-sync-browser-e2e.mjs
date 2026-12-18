import http from 'node:http';import fs from 'node:fs';import path from 'node:path';
import {spawn} from 'node:child_process';
// Real-browser (Firefox headless, BiDi) E2E for grant-sync race,
// purpose separation, sync-failure surfacing and the companion gate.
// Prereq: app/dist built (trunk build --release).
// Usage: FIREFOX=/path/to/firefox node tools/grant-sync-browser-e2e.mjs
const REPO=path.join(path.dirname(new URL(import.meta.url).pathname),'..');
const MIME={'.html':'text/html','.js':'text/javascript','.wasm':'application/wasm','.css':'text/css','.json':'application/json','.png':'image/png','.svg':'image/svg+xml'};
const server=http.createServer((req,res)=>{
  let p=decodeURIComponent(new URL(req.url,'http://x').pathname);if(p==='/')p='/index.html';
  const file=path.join(REPO,'app/dist',p);
  if(!file.startsWith(path.join(REPO,'app/dist'))||!fs.existsSync(file)||fs.statSync(file).isDirectory()){res.writeHead(404);return res.end('nf');}
  res.writeHead(200,{'content-type':MIME[path.extname(file)]||'application/octet-stream','cache-control':'no-store'});
  fs.createReadStream(file).pipe(res);});
await new Promise(r=>server.listen(8080,'127.0.0.1',r));
const profile='/tmp/ff-e2e-profile';fs.rmSync(profile,{recursive:true,force:true});fs.mkdirSync(profile,{recursive:true});
const ff=spawn(process.env.FIREFOX||'firefox',
  ['--headless','--remote-debugging-port=19244','--profile',profile,'--no-remote','about:blank'],
  {stdio:['ignore','pipe','pipe']});
let ws;
for(let i=0;i<40;i++){try{ws=new WebSocket('ws://127.0.0.1:19244/session');
  await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j;});break;}catch{await new Promise(r=>setTimeout(r,750));}}
let id=0;const pending=new Map();
ws.onmessage=e=>{const m=JSON.parse(e.data);
  if(m.id!==undefined&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);
    m.type==='error'?p.rej(new Error(m.error+': '+m.message)):p.res(m.result);}};
const send=(method,params={})=>new Promise((res,rej)=>{const i=++id;pending.set(i,{res,rej});
  ws.send(JSON.stringify({id:i,method,params}));
  setTimeout(()=>{if(pending.has(i)){pending.delete(i);rej(new Error('timeout '+method));}},60000);});
await send('session.new',{capabilities:{alwaysMatch:{acceptInsecureCerts:true}}});
const tree=await send('browsingContext.getTree',{});
const ctx=tree.contexts[0].context;
const ev=async expr=>{const r=await send('script.evaluate',{expression:expr,target:{context:ctx},awaitPromise:true});
  if(r.type==='exception')throw new Error(JSON.stringify(r.exceptionDetails).slice(0,800));
  return r.result?.value;};
await send('browsingContext.navigate',{context:ctx,url:'http://localhost:8080/',wait:'complete'});
await new Promise(r=>setTimeout(r,4000));
const results=[];const check=(n,ok,d='')=>{results.push(ok);console.log(ok?'PASS':'FAIL',n,d);};
check('app page loads with grant policy',await ev('typeof wasmAgentBrowserOriginPolicy')==='object');
const race=JSON.parse(await ev(`(async()=>{
  const sent=[];let release;const gate=new Promise(r=>release=r);
  const orig=globalThis.wasmAgentBackgroundRequest;
  globalThis.wasmAgentBackgroundRequest=async s=>{await gate;sent.push(JSON.parse(s));return '{"ok":true}';};
  try{
    const p1=wasmAgentBrowserOriginPolicy.add('https://race.example');
    await new Promise(r=>setTimeout(r,50));
    const p2=wasmAgentBrowserOriginPolicy.remove('https://race.example');
    release();await Promise.all([p1,p2]);
    return JSON.stringify({last:sent.at(-1),browser:wasmAgentBrowserOriginPolicy.list(),
      network:wasmAgentNetworkPolicy.list(),version:wasmAgentOriginGrantsSnapshot().version});
  }finally{globalThis.wasmAgentBackgroundRequest=orig;}
})()`));
check('revocation during in-flight sync wins (real Firefox)',race.last.browser.length===0&&race.browser.length===0,JSON.stringify(race));
check('browser grant did not co-grant network (real Firefox)',race.network.length===0);
check('grant version monotonic',race.version>=2,String(race.version));
const scheme=await ev(`(()=>{try{wasmAgentNetworkPolicy.add('example.com');return 'accepted';}catch(e){return e.message;}})()`);
check('scheme-less origin rejected (real Firefox)',scheme==='Invalid network origin',scheme);
// sync failure surfaced
const syncErr=await ev(`(async()=>{
  const orig=globalThis.wasmAgentBackgroundRequest;
  globalThis.wasmAgentBackgroundRequest=async()=>{throw Error('BG_TIMEOUT');};
  let rejected=false;
  try{await wasmAgentBrowserOriginPolicy.add('https://syncfail.example');}catch{rejected=true;}
  const shown=wasmAgentOriginGrantsSyncError();
  globalThis.wasmAgentBackgroundRequest=orig;
  wasmAgentSyncOriginGrants();
  await new Promise(r=>setTimeout(r,1500));
  return JSON.stringify({rejected,shown,after:wasmAgentOriginGrantsSyncError()});
})()`);
const se=JSON.parse(syncErr);
check('sync failure surfaced then cleared on retry (real Firefox)',se.rejected&&!!se.shown&&se.after===null,syncErr);
// companion gate with simulated outdated status (gate code is the real page code)
const gate=await ev(`(async()=>{
  const saved=globalThis.wasmAgentCompanions;
  const savedLocal=globalThis.wasmAgentLocalDevelopment;
  globalThis.wasmAgentLocalDevelopment=()=>false;
  globalThis.wasmAgentCompanions={...saved,extensionStatus:'outdated',extensionDetected:true};
  const out={};
  for(const [name,op,payload] of [
    ['click','browser',{op:'action',request:{request:{action:{type:'click',node:'n1'}}}}],
    ['originGrants','background-job',{scope:location.href,request:{action:'origin-grants',browser:[],network:[],version:1}}],
  ]){
    try{await wasmAgentPlan('auto',op,JSON.stringify(payload));out[name]='allowed';}
    catch(e){out[name]=e.code||e.message;}
  }
  globalThis.wasmAgentCompanions=saved;
  globalThis.wasmAgentLocalDevelopment=savedLocal;
  return JSON.stringify(out);
})()`);
const g=JSON.parse(gate);
check('non-native click+origin-grants gated (real Firefox)',g.click==='COMPANION_NOT_NATIVE'&&g.originGrants==='COMPANION_NOT_NATIVE',gate);
ws.close();ff.kill();server.close();
console.log(results.filter(Boolean).length+'/'+results.length+' passed');
process.exit(results.every(Boolean)?0:1);
