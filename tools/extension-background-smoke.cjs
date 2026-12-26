// Real Chromium extension and PWA WASM, with no open document during inference.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {serviceWorkerFixture}=require('./service-worker-fixture.cjs');

const legacy=process.env.TEST_LEGACY_EXTENSION==='1';
const firefox=process.env.FIREFOX_EXECUTABLE;
const signedXpi=process.env.TEST_XPI_PATH || 'extension/web-ext-artifacts/abcb2baa45e84410a44f-0.5.2.xpi';
const assets=new Map([
 ...['chatgpt-plan.js','companion-manifest.js','proxy-client.js','pwa.js','oauth-identity.js','network-policy.js'].map(f=>[f,'app/js/'+f]),
 ...['background.js','job-queue.js','icon-192.png','network-policy.js'].map(f=>['pwa/'+f,'app/pwa/'+f]),
 ...['agent_runtime.js','agent_runtime_bg.wasm','locales/en.json','locales/zh-Hant.json'].map(f=>['runtime/'+f,'app/runtime/'+f]),
]);
const prefix='/local/wasm-agent/';
let requests=0;

// A mounted app offers a reload instead of interrupting an unlock in progress.
// Exercise that button when present and verify the new document is controlled.
function readyAfterInstall(release) {
 if (!navigator.serviceWorker.controller || typeof globalThis.wasmAgentProbeCompanions !== 'function') return false;
 if (!release || performance.getEntriesByType('navigation')[0]?.type === 'reload') return true;
 document.querySelector('.pwa-update-notice button')?.click();
 return false;
}

// Page-side: create a tier-A background job the way the unlocked broker
// does — a signed ticket plus a provision bundle for the custodian. The
// pre-ticket shape ({job:{provider,task}}) is refused with
// BG_TICKET_INVALID, and provider snapshots are forbidden outright.
const createBackgroundJob=async ({app,action,task,scheduleId,due})=>{
 const canonical=value=>{
  if(value===null||typeof value!=='object')return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  return '{'+Object.keys(value).sort()
   .map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
 };
 const b64=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
 let macKey=localStorage.getItem('bg-smoke-mac-key');
 if(!macKey){
  macKey=b64(crypto.getRandomValues(new Uint8Array(32)));
  localStorage.setItem('bg-smoke-mac-key',macKey);
 }
 const providerBase=app.replace('127.0.0.1','localhost')+'v1';
 const provider=JSON.stringify([{kind:'openai',base_url:providerBase,model:'test',
  requires_auth:true,extension_proxy:true,extension_id:'auto'},'background-test-key']);
 const ticket={v:2,ticketId:crypto.randomUUID(),issuedBy:'app',parentTicketId:null,
  providerRef:{profileId:'p1',credentialEpoch:'epoch1'},secret:true,tier:'A',
  scope:{tools:[],writePaths:[],readPaths:[],origins:[new URL(providerBase).origin],
   browserOrigins:[],browserActions:[],plugins:[],memory:'none'},
  budget:{maxTurns:64,maxWallMs:1800000,maxRuns:32,perRunDeadlineMs:60000},
  expiresAt:Date.now()+7*86400000,revokeEpoch:0};
 const key=await crypto.subtle.importKey('raw',
  Uint8Array.from(atob(macKey),c=>c.charCodeAt(0)),
  {name:'HMAC',hash:'SHA-256'},false,['sign']);
 ticket.mac=b64(await crypto.subtle.sign('HMAC',key,
  new TextEncoder().encode(canonical(ticket))));
 const request={action,ticket,
  provision:{macKey,credentials:[{providerRef:ticket.providerRef,provider,
   secret:true,extensionId:'auto'}]},
  payload:{task,readWorkspace:false}};
 if(scheduleId)request.schedule={id:scheduleId};
 if(due)request.due=due;
 return JSON.parse(await wasmAgentBackgroundRequest(JSON.stringify(request)));
};

(async()=>{
 const serviceWorker=await serviceWorkerFixture({version:'proxy-smoke',assets:['./index.html',...Array.from(assets.keys(),key=>'./'+key)]});
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost'),key=url.pathname.slice(prefix.length);
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  assert(['GET','HEAD'].includes(req.method) || key==='v1/chat/completions','App host serves static files only');
  if(key==='v1/chat/completions'){
   let body='';for await(const chunk of req)body+=chunk;
   assert.equal(req.headers.authorization,'Bearer background-test-key');
   assert(JSON.parse(body).messages.some(m=>m.content?.includes?.('background-test')));
   requests++;
   res.setHeader('Content-Type','text/event-stream');
   const content= 'proxy background completed';
   return res.end('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  }
  if(process.env.BACKGROUND_DIST && url.pathname.startsWith(prefix)){
   const root=path.resolve(process.env.BACKGROUND_DIST);
   const file=path.resolve(root,key || 'index.html');
   if(!file.startsWith(root+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())return res.writeHead(404).end();
   const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css','.json':'application/json','.wasm':'application/wasm','.png':'image/png','.webmanifest':'application/manifest+json'};
   res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream');
   return fs.createReadStream(file).pipe(res);
  }
  if(key==='service-worker.js'){
   res.setHeader('Content-Type','text/javascript');
   return res.end(serviceWorker);
  }
  if(assets.has(key)){
   res.setHeader('Content-Type',key.endsWith('.js')?'text/javascript':key.endsWith('.wasm')?'application/wasm':key.endsWith('.json')?'application/json':'image/png');
   return res.end(fs.readFileSync(assets.get(key)));
  }
  if(url.pathname==='/controlled')return res.end('<!doctype html><title>Controller fixture</title><button>Test</button>');
  res.setHeader('Content-Type','text/html');
  res.end('<!doctype html><meta charset=utf-8><body><script src="network-policy.js"></script><script src="chatgpt-plan.js"></script><script src="companion-manifest.js"></script><script src="proxy-client.js"></script><script src="pwa.js"></script></body>');
 });
 let context,legacyDir,gecko;
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const app=origin+prefix;
 try{
  if(firefox){
   let xpi=path.resolve(signedXpi);
   if(!legacy){
    legacyDir=fs.mkdtempSync(path.join(os.tmpdir(),'wasm-agent-firefox-'));
    xpi=path.join(legacyDir,'addon.xpi');
    execFileSync('zip',['-q','-r',xpi,'.','-x','tests/*','web-ext-artifacts/*'],{cwd:path.resolve('extension')});
   }
   gecko=await require('./firefox-addon-driver.cjs').launchFirefox(process.env.GECKODRIVER || 'geckodriver',firefox,xpi);
   // The bridge only answers authorized app origins (defaults are the two
   // :8080 loopback origins); seed this run's random-port origin the way a
   // user would in the extension options.
   // Only the app origin itself: the controlled fixture lives on the
   // localhost alias and must stay a non-app origin or browser-open
   // refuses it.
   if(!legacy)await gecko.authorizeOrigins('wasm-agent@local',[origin]);
   await gecko.begin(app);
   if(process.env.BACKGROUND_DIST){
    let ready=false;
    for(let i=0;!ready && i<100;i++){
     ready=await gecko.evaluate(readyAfterInstall,true).catch(()=>false);
     if(!ready)await new Promise(r=>setTimeout(r,100));
    }
    assert(ready,'the first-load Service Worker reload must settle');
   }
   const capabilities=await gecko.evaluate(()=>wasmAgentProbeCompanions());
   if(!capabilities.extension) console.error(await gecko.evaluate(async()=>{
    try{return await wasmAgentPlan('auto','probe','{}');}catch(error){return [error.message,error.code];}
   }));
   assert.equal(capabilities.extension,true,JSON.stringify(capabilities));
   assert.equal(capabilities.extensionBrowser,true);
   if(!legacy)assert.equal(capabilities.extensionStatus,'native',JSON.stringify(capabilities));
   const controlled=await gecko.evaluate(async ({url,legacy})=>{
    const turn=crypto.randomUUID().replaceAll('-','');
    const call=async(op,request={})=>JSON.parse(await wasmAgentPlan('auto','browser',JSON.stringify({op,turn,session:'gecko-test',request})));
    const target=await call('open',{url});
    const snapshot=await call('snapshot');
    if(!legacy)await call('end');
    return {target,snapshot};
   },{url:origin.replace('127.0.0.1','localhost')+'/controlled',legacy});
   assert(Number.isInteger(controlled.target.tab_id));
   assert.match(JSON.stringify(controlled.snapshot),/Controller fixture|Test/);
   if(!legacy){
    await gecko.evaluate(async ({app})=>{
     for(let i=0;!navigator.serviceWorker.controller && i<150;i++)await new Promise(r=>setTimeout(r,100));
     await wasmAgentNetworkPolicy.add(app.replace('127.0.0.1','localhost'));
     await wasmAgentBackgroundRequest(JSON.stringify({action:'policy',enabled:true}));
    },{app});
    const job=await gecko.evaluate(createBackgroundJob,
     {app,action:'hold',task:'background-test gecko'});
    assert.equal(requests,0);
    await gecko.closeTab();
    for(let i=0;!requests && i<200;i++)await new Promise(r=>setTimeout(r,250));
    const requestsWhileClosed=requests;
    await gecko.begin(app);
    const result=await gecko.evaluate(async id=>{
     const query=()=>wasmAgentBackgroundRequest(JSON.stringify({action:'read',id})).then(JSON.parse);
     let result;
     for(let i=0;i<30;i++){
      result=await query();
      if(result)break;
      await new Promise(r=>setTimeout(r,100));
     }
     return result;
    },job.id);
    assert.equal(requestsWhileClosed,1,JSON.stringify(result));
    assert.equal(result.text,'proxy background completed');
    await gecko.evaluate(createBackgroundJob,{app,action:'schedule-create',
     scheduleId:'firefox-alarm',task:'background-test scheduled in Firefox',
     due:Date.now()+33000});
    await gecko.closeTab();
    for(let i=0;requests<2 && i<260;i++)await new Promise(r=>setTimeout(r,250));
    assert.equal(requests,2,'Firefox alarm runs a due schedule with the app closed');
   }
   console.log('PASS Firefox '+(legacy?'signed XPI foreground compatibility':'foreground controller, closed-app WASM and extension alarms'));
   return;
  }
  if(legacy){
   legacyDir=fs.mkdtempSync(path.join(os.tmpdir(),'wasm-agent-old-'));
   execFileSync('unzip',['-q',signedXpi,'-x','META-INF/*','-d',legacyDir]);
  }
  const extensionDir=legacyDir || process.env.EXTENSION_DIR || path.resolve('extension');
  const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
  context=await chromium.launchPersistentContext('',{ignoreDefaultArgs:['--disable-extensions'],headless:process.env.HEADLESS!=='0',executablePath:process.env.CHROMIUM_EXECUTABLE,args:[
   '--no-sandbox','--disable-extensions-except='+extensionDir,'--load-extension='+extensionDir,
  ]});
  context.on('page',p=>p.on('pageerror',e=>console.error('Page error:',e.message)));
  await context.grantPermissions(['notifications'],{origin});
  const extension=context.serviceWorkers().find(w=>w.url().startsWith('chrome-extension:'))||
   await context.waitForEvent('serviceworker',{predicate:w=>w.url().startsWith('chrome-extension:')});
  extension.on('console',message=>console.log('[extension]',message.text()));
  // Seed this run's random-port origin into the bridge allowlist (the
  // defaults are only the two :8080 loopback origins).
  if(!legacy)await extension.evaluate(origins=>chrome.storage.local.set({appOrigins:origins}),[origin]);
  let page=await context.newPage();
  await page.goto(app);
  await page.waitForFunction(readyAfterInstall, !!process.env.BACKGROUND_DIST);
  const capabilities=await page.evaluate(()=>wasmAgentProbeCompanions());
  if (!capabilities.extension) console.error(await page.evaluate(async()=>{
   const results=[];
   for(const [action,payload] of [['probe',{}],['browser',{op:'capabilities',turn:'0'.repeat(32),session:'diagnostics'}]]){
    try { results.push(await wasmAgentPlan('auto',action,JSON.stringify(payload))); }
    catch (error) { results.push([error.message,error.code]); }
   }
   return results;
  }));
  assert.equal(capabilities.extension,true,JSON.stringify(capabilities));
  assert.equal(capabilities.extensionBrowser,true);
  assert.equal(capabilities.userscript,false);
  assert.equal(capabilities.userscriptBrowser,false);
  if(!legacy)assert.equal(capabilities.extensionStatus,'native',JSON.stringify(capabilities));
  if(legacy){
   const result=await page.evaluate(async url=>{
    const turn=crypto.randomUUID().replaceAll('-','');
    const call=async(op,request={})=>JSON.parse(await wasmAgentPlan('auto','browser',JSON.stringify({op,turn,session:'legacy-smoke',request})));
    const target=await call('open',{url});
    const snapshot=await call('snapshot');
    return {tab:target.tab_id,snapshot};
   },origin.replace('127.0.0.1','localhost')+'/controlled');
   assert(Number.isInteger(result.tab));
   assert.match(JSON.stringify(result.snapshot),/Controller fixture|Test/);
   assert.notEqual(JSON.parse(await page.evaluate(()=>wasmAgentPlan('auto','probe','{}')).catch(()=>'{"background":0}')).background,3);
   console.log('PASS legacy XPI foreground detection, browser open/snapshot, background upgrade message');
   return;
  }
  for(const other of context.pages()) if(other!==page) await other.close();
  const call=(action,params={})=>page.evaluate(async p=>JSON.parse(await wasmAgentBackgroundRequest(JSON.stringify(p))),{action,...params});
  await page.evaluate(app=>wasmAgentNetworkPolicy.add(app.replace('127.0.0.1','localhost')),app);
  await call('policy',{enabled:true,notifications:true,locale:'en'});
  const holdStarted=Date.now();
  const job=await page.evaluate(createBackgroundJob,
   {app,action:'hold',task:'background-test'});
  console.log('hold create ms',Date.now()-holdStarted);
  assert.deepEqual(context.pages(),[page],'handoff did not open a helper');
  assert.equal(requests,0,'the held job waits until App closes');
  await page.close();
  assert.equal(context.pages().length,0);
  let notices=[];
  for(let i=0;i<160;i++){
   notices=await extension.evaluate(()=>chrome.notifications.getAll());
   if(Object.keys(notices).length)break;
   await new Promise(r=>setTimeout(r,250));
  }
  assert.equal(requests,1,JSON.stringify(notices));
  assert.equal(notices['wasm-agent-job:'+job.id.slice(4)],true);
  assert.equal(context.pages().length,0,'the app remained closed');
  assert(!JSON.stringify(notices).includes('background-test-key'));
  page=await context.newPage();
  await page.goto(app);
  await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  assert.equal((await call('read',{id:job.id})).text,'proxy background completed');
  await call('policy',{notifications:false});
  await extension.evaluate(async()=>{for(const id of Object.keys(await chrome.notifications.getAll()))await chrome.notifications.clear(id);});
  const scheduleStarted=Date.now();
  await page.evaluate(createBackgroundJob,{app,action:'schedule-create',
   scheduleId:'notifications-off',task:'background-test second',due:Date.now()+10000});
  const scheduleCreateMs=Date.now()-scheduleStarted;
  console.log('schedule create ms',scheduleCreateMs);
  // Regression: the first gated operation after reopening must not wait
  // for the absent userscript's probe timeout cycle (~16s).
  assert(scheduleCreateMs<8000,'schedule create stalled '+scheduleCreateMs+'ms');
  const standby = paused=>page.evaluate(async data=>{
   const send=action=>wasmAgentBackgroundExtension.request({action,data},{maintenance:true});
   await send('prepare');
   try { await send('cloud-pause'); } finally { await send('resume'); }
  },paused);
  await standby(true);
  await page.waitForTimeout(11000);
  await page.evaluate(()=>wasmAgentBackgroundExtension.request({action:'wake'}));
  assert.equal(requests,1,'a due extension job cannot run while the cloud session is on standby');
  await standby(false);
  await call('wake');
  let second;
  for(let i=0;i<320;i++){
   second=(await call('list')).find(row=>row.scheduleId==='notifications-off'&&row.state==='completed');
   if(second)break;
   await new Promise(r=>setTimeout(r,250));
  }
  assert.equal((await call('read',{id:second.id})).text,'proxy background completed');
  assert.deepEqual(await extension.evaluate(()=>chrome.notifications.getAll()),{});
  assert.equal(requests,2);
  console.log('PASS cloud standby blocks due extension jobs until resumed');
  const stored=await extension.evaluate(async scope=>{
   const readAll=async(name,store)=>{
    const db=await new Promise((resolve,reject)=>{const r=indexedDB.open(name);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
    try {
     return await new Promise(resolve=>{const r=db.transaction(store).objectStore(store).getAll();
      r.onsuccess=()=>resolve(r.result);});
    } finally { db.close(); }
   };
   const jobs=await readAll('wasm-agent-job:'+scope,'jobs');
   const custodian=await readAll('wasm-agent-job:custodian:'+scope,'custodian')
    .catch(()=>[]);
   const row=jobs.find(row=>row.state==='completed');
   return {json:JSON.stringify(jobs),custodianJson:JSON.stringify(custodian),
    payloadSealed:!!row.payload?.cipher,wrappedKey:!!row.wrappedKey?.cipher,
    resultRef:!!row.resultRef};
  },app);
  assert(!stored.json.includes('background-test-key'),'plaintext key in jobs DB');
  assert(!stored.custodianJson.includes('background-test-key'),'plaintext key in custodian DB');
  // Completed rows clear the sealed payload; the wrapped per-job key and
  // sealed result reference remain.
  assert(!stored.payloadSealed && stored.wrappedKey && stored.resultRef,
   JSON.stringify({payloadSealed:stored.payloadSealed,
    wrappedKey:stored.wrappedKey,resultRef:stored.resultRef}));
  const due=Date.now()+33000;
  await page.evaluate(createBackgroundJob,{app,action:'schedule-create',
   scheduleId:'static-alarm',task:'background-test scheduled',due});
  await page.close();
  assert.equal(context.pages().length,0);
  for(let i=0;requests<3 && i<240;i++)await new Promise(r=>setTimeout(r,250));
  assert.equal(requests,3,'extension alarm runs due schedule with zero tabs');
  assert.equal(context.pages().length,0);
  console.log('PASS static site, closed-page extension WASM, encrypted storage, alarms and notifications');
 }finally{
  await context?.close();
  await gecko?.close();
  if(legacyDir)fs.rmSync(legacyDir,{recursive:true,force:true});
  server.closeAllConnections();server.close();
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
