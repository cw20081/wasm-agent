// Real release UI, two independently unlocked tabs, shared OPFS, loopback LLM.
// Run from repo root with DIST=app/dist PLAYWRIGHT_PACKAGE=... CHROMIUM_EXECUTABLE=...
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const dist = path.resolve(process.env.DIST || 'app/dist');
const output = path.resolve(process.env.OUTPUT || '../debug-multitab-e2e');
const types = {'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json',
  '.css':'text/css','.wasm':'application/wasm','.svg':'image/svg+xml'};
let turns = 0;
const server = http.createServer(async (req,res) => {
  const u = new URL(req.url,'http://localhost');
  if (u.pathname === '/v1/models')
    return res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[{"id":"mock-model"}]}');
  if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
    for await (const _ of req) {}
    const text = 'Cross-tab reply '+(++turns);
    const chunk = {choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:'stop'}]};
    return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n');
  }
  const file = path.resolve(dist,'.'+(u.pathname === '/' ? '/index.html' : u.pathname));
  if(!file.startsWith(dist+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream',
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});
  fs.createReadStream(file).pipe(res);
});
async function readDisk(){
  let dir=await navigator.storage.getDirectory();
  try {for(const s of ['wasm-agent','workspace','.wasm-agent-debug'])dir=await dir.getDirectoryHandle(s)}
  catch(e){if(e.name==='NotFoundError')return [];throw e}
  const items=[];
  for await(const [name,handle] of dir.entries()){
    const f=await handle.getFile();
    items.push({name,bytes:f.size,modified:f.lastModified,text:await f.text()});
  }
  return items.sort((a,b)=>a.name.localeCompare(b.name));
}
async function openSettings(page){
  await page.click('#settings-toggle');await page.getByRole('tab',{name:'應用程式',exact:true}).click();
  await page.locator('#debug-settings').scrollIntoViewIfNeeded();
}
async function waitSetting(page,enabled,level){
  await page.waitForFunction(([enabled,level])=>{
    const checkbox=document.querySelector('#debug-enabled'),combobox=document.querySelector('#debug-level');
    return checkbox?.checked===enabled && (!level || combobox?.value.includes(level));
  },[enabled,level],{timeout:10000});
}
async function send(page,who){
  const n=turns;
  await page.fill('#prompt','Ordinary local fixture from tab '+who);
  await page.click('#send');await page.locator('#history').getByText('Cross-tab reply '+(n+1),{exact:false}).last().waitFor();
  await page.waitForSelector('#send:enabled');assert.equal(turns,n+1);
}
let browser;
(async()=>{
  fs.mkdirSync(output,{recursive:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  const ctx=await browser.newContext({locale:'zh-TW',viewport:{width:1280,height:850}});
  ctx.setDefaultTimeout(45000);
  const pageA=await ctx.newPage(),pageB=await ctx.newPage();
  for(const p of [pageA,pageB])p.on('dialog',d=>d.accept());
  await pageA.goto(origin);await pageA.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await pageA.click('#create-vault');await pageA.click('#private-inference');
  await pageA.fill('#provider-url',origin+'/v1');await pageA.fill('#provider-model','mock-model');
  await pageA.fill('#provider-context-limit','24576');await pageA.fill('#provider-max','2048');
  await pageA.check('#vault-key-only');await pageA.click('#provider-form button[type=submit]');
  const key=await pageA.textContent('#new-recovery');
  await pageA.click('#close-recovery');await pageA.waitForSelector('#mode:enabled');
  await pageB.goto(origin);await pageB.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await pageB.fill('#key',key);await pageB.click('#recovery');await pageB.waitForSelector('#mode:enabled');
  // A distinct session in B prevents simultaneous edits of the same conversation.
  await pageB.click('#new-session');await pageB.click('.session-ordinary');await pageB.waitForSelector('#mode:enabled');
  await openSettings(pageA);await openSettings(pageB);await waitSetting(pageA,false);await waitSetting(pageB,false);
  await pageA.locator('label[for=debug-enabled]').click();
  await waitSetting(pageB,true);
  await pageA.click('#debug-level');await pageA.getByRole('option',{name:/Trace/}).click();
  await waitSetting(pageB,true,'Trace');
  await pageB.locator('#debug-settings').screenshot({path:path.join(output,'01-peer-enabled-trace.png')});
  console.log('PASS tab B reflects enable and Trace from tab A without reload');
  await pageB.click('#settings-close');await send(pageB,'B');
  const until=Date.now()+6000;
  let disk=[];
  do {
    disk=await pageA.evaluate(readDisk);
    if(disk.some(f=>f.text.split('\n').filter(Boolean).map(JSON.parse).some(r=>r.component==='session'&&r.status==='completed')))break;
    await pageA.waitForTimeout(100);
  }while(Date.now()<until);
  const rows=disk.flatMap(f=>f.text.split('\n').filter(Boolean).map(JSON.parse));
  assert(rows.some(r=>r.component==='session'&&r.status==='completed'),'B actually recorded to shared workspace');
  assert(rows.some(r=>r.level==='trace'),'B actually ran using Trace');
  await openSettings(pageB);await pageB.locator('label[for=debug-enabled]').click();
  await waitSetting(pageA,false);await waitSetting(pageB,false);
  await pageA.locator('#debug-settings').screenshot({path:path.join(output,'02-peer-disabled.png')});
  // After disable, force a complete release turn in both tabs and prove the files are byte- and mtime-identical.
  const before=await pageB.evaluate(readDisk);assert(before.length);
  await pageA.click('#settings-close');await pageB.click('#settings-close');
  await send(pageA,'A');await send(pageB,'B');
  await pageB.waitForTimeout(650);
  assert.deepEqual(await pageA.evaluate(readDisk),before);assert.deepEqual(await pageB.evaluate(readDisk),before);
  console.log('PASS tab A sees disable from tab B; after both real turns, shared OPFS bytes and mtimes unchanged');
  fs.writeFileSync(path.join(output,'multitab-result.json'),JSON.stringify({checks:3,turns,files:before.length,rows:rows.length},null,2));
})().catch(e=>{console.error(e.message.slice(0,800));process.exitCode=1})
  .finally(async()=>{await browser?.close();server.close();server.closeAllConnections();});
