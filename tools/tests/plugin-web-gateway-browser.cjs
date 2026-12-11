const http=require('node:http');
const assert=require('node:assert/strict');
const {serviceWorkerFixture}=require('../service-worker-fixture.cjs');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
(async()=>{
 const sw=await serviceWorkerFixture({version:'gateway-test',assets:[],stub:true});
 const seen=[];
 const server=http.createServer((req,res)=>{
  if(req.url==='/service-worker.js'){res.setHeader('content-type','text/javascript');return res.end(sw)}
  res.setHeader('content-type','text/html');res.end('<!doctype html><html><body>host</body></html>');
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const address=`http://127.0.0.1:${server.address().port}`;
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
 try {const page=await browser.newPage();await page.goto(address);
 await page.evaluate(async()=>{await navigator.serviceWorker.register('/service-worker.js');await navigator.serviceWorker.ready;if(!navigator.serviceWorker.controller)await new Promise(r=>navigator.serviceWorker.addEventListener('controllerchange',r,{once:true}));});
 await page.exposeFunction('testTransport',async req=>{seen.push(req);const path=new URL(req.url).pathname;
  if(path==='/')return {status:200,headers:[['content-type','text/html']],body:Buffer.from('<html><head><script src="/app.js"></script></head><body><button id="run" onclick="fetch(\'/api\').then(r=>r.text()).then(x=>document.querySelector(\'#out\').textContent=x)">Run</button><div id="out"></div></body></html>').toString('base64')};
  if(path==='/app.js')return {status:200,headers:[['content-type','text/javascript']],body:Buffer.from('window.assetLoaded=true').toString('base64')};
  return {status:200,headers:[['content-type','text/plain']],body:Buffer.from('TAILNET_OK').toString('base64')};});
 await page.evaluate(async()=>{const ch=new MessageChannel(),token=crypto.randomUUID();ch.port1.onmessage=async({data})=>{if(data.type!=='request')return;const r=await testTransport(data);const body=Uint8Array.from(atob(r.body),c=>c.charCodeAt(0)).buffer;ch.port1.postMessage({id:data.id,result:{...r,body}},[body])};navigator.serviceWorker.controller.postMessage({type:'plugin-web-register',token,origin:'http://100.64.0.8:8123'},[ch.port2]);let f=document.createElement('iframe');f.sandbox='allow-scripts allow-same-origin';f.src='/__plugin_web/'+token+'/';document.body.append(f)});
 const frame=page.frameLocator('iframe');await frame.locator('#run').click({timeout:10000});await frame.locator('#out').getByText('TAILNET_OK').waitFor();assert.equal(await frame.locator('body').evaluate(()=>window.assetLoaded),true);assert.deepEqual(seen.map(x=>new URL(x.url).pathname),['/','/app.js','/api']);console.log('PASS: gateway renders page and routes script and interactive fetch through plugin port');
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exit(1)});
