// Browser E2E against the real distribution. Requires Playwright + Chromium:
 // DIST=<app/dist-release> CHROMIUM_EXECUTABLE=<chromium> node tools/tests/plugin-remount-browser.cjs
 // Provider setup only; all actual counts are returned by the installed guest's WebAssembly global.
const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.DIST),out=path.resolve(process.env.OUTPUT||'qa-remount');fs.mkdirSync(out,{recursive:true});
const bytes=[0,97,115,109,1,0,0,0,1,5,1,96,0,1,127,3,2,1,0,6,6,1,127,1,65,0,11,7,7,1,3,105,110,99,0,0,10,13,1,11,0,35,0,65,1,106,36,0,35,0,11];
const wasm=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from(bytes)));assert.deepEqual([wasm.exports.inc(),wasm.exports.inc()],[1,2]);
const html='<!doctype html><html><meta charset="utf-8"><body style="font:18px system-ui;padding:18px"><h2>WASM 測試計數器</h2><a id="go" href="about:blank">Go to blank page</a><p>每次按鈕與工具呼叫都增加同一個 WASM global。</p><button id="add">手動計數一次</button>　<output id="value"></output><script>const inst=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from('+JSON.stringify(bytes)+')));window.countOne=()=>{const tally=inst.exports.inc();document.getElementById("value").textContent=String(tally);return {tally}};document.getElementById("add").onclick=window.countOne;</script></html>';
const manifest={manifestVersion:2,id:'task_counter',name:'WASM 任務計數器',version:'1.0.0',headless:true,workspaceLaunchDefaults:{label:"demo"},componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',bridge:'javascript',view:'index.html',tools:[{name:'js_increment',description:'Increase the WASM mutable global once; return actual count.',inputSchema:{type:'object',properties:{}},outputSchema:{type:'object',properties:{tally:{type:'integer'}},required:['tally']}}],workspaceMethods:{js_increment:{path:['countOne'],arguments:[]}},workspaceAssets:[{path:'index.html',url:'index.html',sha256:crypto.createHash('sha256').update(html).digest('hex')}]};
let origin,server,browser,page,plugin;
const logs=[],errors=[],start=Date.now();
const log=(k,o)=>{logs.push([Date.now()-start,k,o]);console.log(k,JSON.stringify(o))};
async function serve(req,res){
const url=new URL(req.url,'http://localhost').pathname,json=o=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(o));
if(url==='/counter/manifest.json')return json(manifest);if(url==='/counter/index.html')return res.writeHead(200,{'Content-Type':'text/html'}).end(html);if(url==='/v1/models')return json({object:'list',data:[{id:'fixture',object:'model'}]});
const file=path.resolve(dist,decodeURIComponent(url).replace(/^\/+/,'')||'index.html');if(!file.startsWith(dist+'/')||!fs.existsSync(file)||!fs.statSync(file).isFile())return res.writeHead(404).end();
const types={'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-cache'});fs.createReadStream(file).pipe(res);}
(async()=>{try{
assert(fs.existsSync(dist+'/index.html'),'Full Trunk dist required');for(const filename of ['index.html','runtime/agent_runtime_bg.wasm','runtime/browser_client_bg.wasm']){log('dist-sha256',[filename,crypto.createHash('sha256').update(fs.readFileSync(path.join(dist,filename))).digest('hex')])}server=http.createServer((req,res)=>serve(req,res).catch(e=>{errors.push(e.stack);res.end()}));await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;
browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage',...(process.env.CHROMIUM_SINGLE_PROCESS?['--single-process','--disable-gpu']:[])]});const ctx=await browser.newContext({locale:'zh-TW',viewport:{width:1280,height:900}});page=await ctx.newPage();page.setDefaultTimeout(25000);page.on('pageerror',e=>log('browser-error',e.message));page.on('dialog',async d=>{log('dialog',d.type());await d.accept()});page.on('console',c=>{if(['error','warning'].includes(c.type()))log('console',c.text().slice(0,400))});
await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');if(await page.locator('#language-auth').isVisible())await page.selectOption('#language-auth','zh-Hant');await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');await page.locator('#prompt').waitFor();
plugin=await page.evaluate(async url=>{const r=async q=>JSON.parse(await wasmAgentUiTools(JSON.stringify(q),new AbortController().signal));await r({action:'call',name:'wasm_ui_plugin__install',revision:'builtin:plugin-management:1',arguments:{source:url}});return (await r({action:'list'})).find(x=>x.name.includes('task_counter')&&x.name.includes('increment'))},origin+'/counter/manifest.json');assert(plugin,'Installed real fixture missing');log('installed',plugin.name);
const call=()=>page.evaluate(async p=>JSON.parse(await wasmAgentUiTools(JSON.stringify({action:'call',name:p.name,revision:p.revision,arguments:{}}),AbortSignal.timeout(13000))),plugin);
assert.deepEqual(await call(),{tally:1});
if(!await page.locator('.workspace-editor-panel:visible').count())await page.click('#editor-toggle');
await page.locator('.workspace-editor-panel:visible .workspace-editor-toolbar select').first().selectOption('task_counter');
const frame=page.locator('iframe[title="WASM 任務計數器"]');
const oldSrc=await frame.getAttribute('src');
if(!await page.locator('#settings-toggle').isVisible())await page.click('#sidebar-toggle');
await page.click('#settings-toggle');
await page.getByRole('tab',{name:'擴充功能'}).click();
await page.getByRole('button',{name:'啟動參數（JSON）'}).click();
await page.getByLabel('啟動參數（JSON）').fill('{"label":"changed"}');
await page.getByRole('button',{name:'儲存並套用'}).click();
await page.waitForFunction(src=>{const f=[...document.querySelectorAll('iframe')].find(f=>f.title.includes('計數器'));return f?.src?.startsWith('blob:')&&f.src!==src},oldSrc);
await page.click('#settings-close');
assert.deepEqual(await call(),{tally:1});
assert.deepEqual(await call(),{tally:2});
log('RELAUNCH','New verified blob and fresh VM; calls 1 then 2');
await page.screenshot({path:out+'/remount-ok.png'});
const guest=frame.contentFrame().frameLocator('iframe[data-plugin-guest]');
await guest.locator('#go').click();
await page.getByText('插件框已導航離開其套件文件，已終止。').waitFor();
assert.equal(await frame.getAttribute('src'),'about:blank');
log('NAV','Normal in-frame link to blank page terminates plugin');
await page.screenshot({path:out+'/navigation-terminated.png'});
log('PASS','remount and navigation');
}catch(e){console.error(e.stack);process.exitCode=1;if(page&&await page.locator('#prompt').isVisible().catch(()=>false))try{console.log((await page.locator('#history').innerText()).slice(-2600));await page.screenshot({path:out+'/failure.png'})}catch{}}
finally{fs.writeFileSync(out+'/evidence.json',JSON.stringify({logs,errors},null,2));if(browser)await browser.close().catch(()=>{});if(server)server.close();}})();
