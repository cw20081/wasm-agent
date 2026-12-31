const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const http=require('http'), fs=require('fs'), assert=require('assert/strict');
(async()=>{
 let injection;
 const server=http.createServer((req,res)=>{
   if(req.url==='/driver.js'){res.setHeader('Content-Type','application/javascript');res.end(injection);return;}
   if(req.url.startsWith('/redirect')||req.url.startsWith('/disallowed')){const host=req.url.startsWith('/disallowed')?'evil.localhost':'www.localhost';res.writeHead(302,{location:`http://${host}:${server.address().port}/final`});res.end();return;}res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});res.end('<!doctype html><script src="/driver.js"></script><title>Browser target</title><body><button>Search</button></body>');});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin=`http://127.0.0.1:${server.address().port}`, store=new Map();
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--disable-popup-blocking']});
 try {
  const context=await browser.newContext();
  await context.exposeBinding('__gmGet',(_source,key)=>store.get(key));
  await context.exposeBinding('__gmSet',(_source,key,value)=>{store.set(key,value);});
  await context.exposeBinding('__gmDelete',(_source,key)=>{store.delete(key);});
  const driver=fs.readFileSync('extension/browser-page.js','utf8');
  const pairing=fs.readFileSync('userscript/browser-pairing.js','utf8');
  injection=`if(location.protocol==='http:' && location.pathname!=='/no-script'){globalThis.GM={getValue:(k,f)=>__gmGet(k).then(v=>v===undefined?f:v),setValue:(k,v)=>__gmSet(k,v),deleteValue:k=>__gmDelete(k)};\n${driver}\n${pairing}\nconst initialBrowserHash=location.hash,gmApi=globalThis.GM,safariManager=false,verbose=false,debug=false,browserRiskEnabled=true,allowCrossHostRedirects=false,useManagerTabInBackground=false; globalThis.stages=[];const start=()=>globalThis.testBridge=createUserscriptBrowser(location.pathname==='/app',u=>u.port===location.port && ['127.0.0.1','localhost','www.localhost','evil.localhost'].includes(u.hostname) && u.pathname!=='/app'); if(location.pathname==='/slow')setTimeout(start,9000);else start();}`;
  const page=await context.newPage();await page.goto(origin+'/app');
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const popupPromise=page.waitForEvent('popup');
  const opened=page.evaluate(url=>testBridge({op:'open',request:{url},turn:'a'.repeat(32),session:'test',window_options:{foreground:true}},()=>false,s=>stages.push(s)),origin+'/first');
  const popup=await popupPromise;await opened;
  assert.deepEqual(await page.evaluate(()=>stages.splice(0)),['browser-target-opened','browser-target-ready']);await popup.waitForLoadState('domcontentloaded');
  const frame=popup.locator('[data-wasm-agent-browser-ui]');await frame.waitFor({state:'attached'});
  assert.equal(await frame.evaluate(e=>getComputedStyle(e).pointerEvents),'none');
  assert.match(await frame.evaluate(e=>getComputedStyle(e).boxShadow),/rgb/);
  assert.equal(await popup.evaluate(()=>window.opener),null);
  const snap=await page.evaluate(()=>testBridge({op:'snapshot',turn:'a'.repeat(32),session:'test'},()=>false));
  assert.equal(snap.url,origin+'/first');
  const second=await page.evaluate(url=>testBridge({op:'open',request:{url},turn:'a'.repeat(32),session:'test',window_options:{foreground:true}},()=>false),origin+'/second');
  assert.equal(second.tab_id,snap.binding.tab_id);await popup.waitForURL(origin+'/second');
  await popup.locator('[data-wasm-agent-browser-ui]').waitFor({state:'attached'});
  assert.equal(context.pages().length,2);
  const closed=popup.waitForEvent('close',{timeout:5000});
  await page.evaluate(()=>testBridge({op:'end',turn:'a'.repeat(32),session:'test'},()=>false));
  await closed;
  const nextPopup=page.waitForEvent('popup');
  const redirected=page.evaluate(url=>testBridge({op:'open',request:{url},turn:'b'.repeat(32),session:'redirect',window_options:{foreground:true}},()=>false),`http://localhost:${server.address().port}/redirect`);
  const redirectPopup=await nextPopup;await redirected;
  await redirectPopup.waitForURL(`http://www.localhost:${server.address().port}/final`);
  await redirectPopup.locator('[data-wasm-agent-browser-ui]').waitFor({state:'attached'});
  const final=await page.evaluate(()=>testBridge({op:'snapshot',turn:'b'.repeat(32),session:'redirect'},()=>false));
  assert.equal(final.binding.origin,`http://www.localhost:${server.address().port}`);
  const redirectClosed=redirectPopup.waitForEvent('close');await page.evaluate(()=>testBridge({op:'end',turn:'b'.repeat(32),session:'redirect'},()=>false));await redirectClosed;
  const failedPopupEvent=page.waitForEvent('popup');
  const failed=page.evaluate(async url=>{try{await testBridge({op:'open',request:{url},turn:'c'.repeat(32),session:'unpaired',window_options:{foreground:true}},()=>false,s=>stages.push(s));return 'unexpected success';}catch(e){return e.message;}},origin+'/no-script');
  const failedPopup=await failedPopupEvent;
  assert.equal(await failed,'USERSCRIPT_TARGET_PAIRING_TIMEOUT');
  assert.deepEqual(await page.evaluate(()=>stages.splice(0)),['browser-target-opened','browser-target-timeout']);
  const retry=await page.evaluate(async url=>{try{await testBridge({op:'open',request:{url},turn:'c'.repeat(32),session:'unpaired',window_options:{foreground:true}},()=>false,s=>stages.push(s));return 'unexpected success';}catch(e){return e.message;}},origin+'/no-script');
  assert.equal(retry,'USERSCRIPT_TARGET_NOT_PAIRED_REUSE_BLOCKED');assert.equal(context.pages().length,2);
  // An unpaired popup has no trusted channel to close itself. Verify session cleanup.
  await page.evaluate(()=>testBridge({op:'end',turn:'c'.repeat(32),session:'unpaired'},()=>false));
  assert.deepEqual(await page.evaluate(async()=> (await testBridge({op:'capabilities',turn:'c'.repeat(32),session:'unpaired'},()=>false)).actions),['open']);
  if(!failedPopup.isClosed())await failedPopup.close();
  const slowEvent=page.waitForEvent('popup');
  const slow=page.evaluate(async url=>{try{await testBridge({op:'open',request:{url},turn:'e'.repeat(32),session:'slow'},()=>false);return 'unexpected success';}catch(e){return e.message;}},origin+'/slow');
  const slowPopup=await slowEvent;assert.equal(await slow,'USERSCRIPT_TARGET_PAIRING_TIMEOUT');
  await page.evaluate(url=>testBridge({op:'open',request:{url},turn:'e'.repeat(32),session:'slow'},()=>false),origin+'/second');
  await slowPopup.waitForURL(origin+'/second');assert.equal(context.pages().length,2);
  const slowClosed=slowPopup.waitForEvent('close');await page.evaluate(()=>testBridge({op:'end',turn:'e'.repeat(32),session:'slow'},()=>false));await slowClosed;
  const rejectedPopupEvent=page.waitForEvent('popup');
  const rejected=page.evaluate(async url=>{try{await testBridge({op:'open',request:{url},turn:'d'.repeat(32),session:'disallowed',window_options:{foreground:true}},()=>false);return 'unexpected success';}catch(e){return e.message;}},`http://localhost:${server.address().port}/disallowed`);
  const rejectedPopup=await rejectedPopupEvent;assert.equal(await rejected,'USERSCRIPT_TARGET_PAIRING_TIMEOUT');
  await page.evaluate(()=>testBridge({op:'end',turn:'d'.repeat(32),session:'disallowed'},()=>false));
  // A cross-origin/COOP-isolated popup may no longer be closable by the opener.
  if(!rejectedPopup.isClosed())await rejectedPopup.close();
  assert.deepEqual(errors,[]);
  console.log('PASS popup, reuse, www redirect, reject other origins, failed pairing retry and close');
  await context.close();
 } finally {await browser.close();server.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
