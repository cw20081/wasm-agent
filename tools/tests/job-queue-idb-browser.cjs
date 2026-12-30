// Optional real Chromium / native IndexedDB regression for issue #37.
// Run from the checkout: CHROMIUM_EXECUTABLE=/usr/bin/chromium node tools/tests/job-queue-idb-browser.cjs
// Set CHROMIUM_SINGLE_PROCESS=1 only in constrained headless test containers.
// Optional arguments: path/to/baseline/job-queue.js report (prints reproduction without asserting the fix).
// Provider and browser callbacks are synthetic; no external URL is fetched.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const repo=path.resolve(__dirname,'../..');
const sourcePath=process.argv[2]?path.resolve(process.argv[2]):path.join(repo,'app/pwa/job-queue.js');
const assertFixed=process.argv[3]!=='report';
(async()=>{
 const server=http.createServer((req,res)=>{ if(req.url==='/queue.js'){res.setHeader('content-type','text/javascript');res.end(fs.readFileSync(sourcePath))}else{res.setHeader('content-type','text/html');res.end('<!doctype html><title>Queue native IDB regression</title>')} });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,args:[...(process.env.CHROMIUM_SINGLE_PROCESS?['--single-process','--disable-gpu']:[]),'--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
 try{
 const page=await browser.newPage();
 await page.goto('http://127.0.0.1:'+server.address().port+'/');
 const result=await page.evaluate(async()=>{
   const {createJobQueue,canonicalJson}=await import('/queue.js');
   const raw=crypto.getRandomValues(new Uint8Array(32)), b64=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
   const key=await crypto.subtle.importKey('raw',raw,{name:'HMAC',hash:'SHA-256'},false,['sign']);
   const scope={tools:['browser_open','manage_schedule'],origins:['https://api.example.com'],browserOrigins:['https://known.example'],browserActions:[],readPaths:[],writePaths:[],memory:'none'};
   const small={maxTurns:6,maxRuns:2,maxWallMs:10000,perRunDeadlineMs:1000};
   async function signed() {
     const data={v:2,ticketId:crypto.randomUUID(),issuedBy:'app',parentTicketId:null,
        providerRef:{profileId:'p1',credentialEpoch:'e1'},secret:true,tier:'A',scope,
        budget:{maxTurns:10,maxRuns:4,maxWallMs:100000,perRunDeadlineMs:1000},expiresAt:Date.now()+3600000,revokeEpoch:0};
     const mac=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(canonicalJson(data)));
     return {...data,mac:b64(mac)};
   }
   const make=(name,runtime,browserCall)=>createJobQueue({database:name,custodianDatabase:name+':custodian',tier:'A',
      owners:async()=>new Set(),loadRuntime:async()=>runtime,onNotify:async()=>{},onDue:async()=>{},browserCall});
   async function provision(q){await q.handle({action:'policy',enabled:true},'owner',()=>{});
      await q.handle({action:'provision',macKey:b64(raw),credentials:[{providerRef:{profileId:'p1',credentialEpoch:'e1'},provider:JSON.stringify([{kind:'openai'},'synthetic-test-key']),secret:true,kind:'OpenAi'}]},'owner',()=>{});
      await q.handle({action:'origin-grants',network:['https://api.example.com'],browser:['https://known.example']},'owner',()=>{});
   }
   const parent=await signed();
   let start,go;const began=new Promise(r=>start=r),wait=new Promise(r=>go=r);
   let observed={},browserCalls=0;
   const q=make('native-revoke',async(src,host)=>{
     start();await wait;
     for(const [k,fn] of Object.entries({network:()=>host.authorizeNetwork('https://api.example.com'),browser:()=>host.browser({op:'open',request:{url:'https://known.example/'}}),subticket:()=>host.createSubticket({task:'child',scope,budget:small,providerRef:'parent',due:Date.now()+60000,expiresAt:Date.now()+600000})})){
       try{await fn();observed[k]='ALLOWED'}catch(e){observed[k]=e.message}
     }
     return JSON.stringify({text:'done'});
   },async r=>{if(r.op!=='end')browserCalls++;return {ok:true}});
   await provision(q);
   const exec=q.handle({action:'enqueue',ticket:parent,payload:{task:'parent'}},'owner',()=>{});
   await began;
   let removed;
   // Independent queue object uses a separate connection to real IndexedDB.
   const other=make('native-revoke',async()=>JSON.stringify({text:'done'}));
   try{await other.handle({action:'revoke',ticketId:parent.ticketId},'owner',r=>removed=r)}finally{go()}
   await exec;
   let rows;
   await other.handle({action:'list'},'owner',r=>rows=r);
   let replay;try{await other.handle({action:'enqueue',ticket:parent,payload:{task:'replay'}},'owner',()=>{});replay='ALLOWED'}catch(e){replay=e.message}
   const h1={removed,observed,browserCalls,state:rows.find(r=>r.ticketId===parent.ticketId)?.state,replay};
   let issued;
   const p2=await signed(), q2=make('native-budget',async(_,host)=>{
      const children=await Promise.allSettled(Array.from({length:5},(_,i)=>host.createSubticket({task:'child-'+i,
         scope,budget:small,providerRef:'parent',due:Date.now()+60000,expiresAt:Date.now()+600000})));
      issued=children.filter(c=>c.status==='fulfilled').length;
      return JSON.stringify({text:'done'});
   });
   await provision(q2);await q2.handle({action:'enqueue',ticket:p2,payload:{task:'parent'}},'owner',()=>{});
   return {h1,m1:{issued,totalTurns:issued*small.maxTurns,totalRuns:issued*small.maxRuns}};
 });
 console.log(JSON.stringify(result));
 if(assertFixed){
   assert.deepEqual(result,{h1:{removed:1,observed:{network:'BG_TICKET_REVOKED',browser:'BG_TICKET_REVOKED',subticket:'BG_TICKET_REVOKED'},browserCalls:0,state:'cancelled',replay:'BG_TICKET_REVOKED'},m1:{issued:1,totalTurns:6,totalRuns:2}});
 }
 }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
