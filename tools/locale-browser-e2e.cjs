// Test the actual bundled PWA and companion UI code in real Chromium.
// Extension and Userscript are exercised with browser-extension/GM API shims,
// not installed/signed browser packages. No paid model calls.
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), http=require('node:http');
const root=path.resolve(__dirname,'..'), dist=path.resolve(process.env.DIST||'app/dist');
const cases=[['zh-TW','zh-Hant'],['zh-HK','en'],['zh-CN','en'],['zh-Hant','en'],['en-US','en'],['ja-JP','en']];
const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm','.webmanifest':'application/manifest+json','.png':'image/png'};
const sourceLabels=Object.fromEntries(['en','zh-Hant'].map(lang=>[lang,JSON.parse(fs.readFileSync(path.join(root,'crates/ui-i18n/locales',lang+'.json')))]));
const extLabels=Object.fromEntries(['en','zh-Hant'].map(lang=>[lang,JSON.parse(fs.readFileSync(path.join(root,'extension/_locales',lang==='en'?'en':'zh_TW','messages.json')))]));
const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://localhost');
  if(u.pathname==='/v1/models')return res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[{"id":"locale-fixture"}]}');
  if(u.pathname==='/userscript-test')return res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta charset="utf-8"><title>Userscript test</title><script src="/userscript/wasm-agent.user.js"></script>');
  const base=u.pathname.startsWith('/extension/')||u.pathname.startsWith('/userscript/')?root:dist;
  const file=path.resolve(base,'.'+(u.pathname==='/'?'/index.html':decodeURIComponent(u.pathname)));
  if(!file.startsWith(base+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});
  fs.createReadStream(file).pipe(res);
});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin='http://127.0.0.1:'+server.address().port;
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox']});
 try{
  for(const [browserLocale,expected] of cases){
   const context=await browser.newContext({locale:browserLocale,serviceWorkers:'block'});
   await context.addInitScript(locale=>{
    globalThis.chrome={i18n:{getUILanguage:()=>locale,getMessage:()=>{throw Error('implicit locale fallback')}},runtime:{getURL:p=>location.origin+'/extension/'+p},storage:{onChanged:{addListener(){}},local:{get:async()=>({}),set:async()=>{}}}};
    globalThis.menuLabels=[];globalThis.GM_registerMenuCommand=label=>menuLabels.push(label);
   },browserLocale);
   const page=await context.newPage(),errors=[];
   page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(30000);
   await page.goto(origin+'/extension/options.html');
   await page.locator('#control-toggle:enabled').waitFor();
   assert.equal(await page.locator('html').getAttribute('lang'),expected);
   assert.equal(await page.locator('#save').textContent(),extLabels[expected].ext_save.message);
   await page.goto(origin+'/userscript-test');
   await page.waitForFunction(()=>menuLabels.length>=2);
   assert.equal(await page.evaluate(()=>menuLabels[0]),expected==='zh-Hant'?'wasm-agent：設定應用程式來源':'wasm-agent: set app origins');
   assert.deepEqual(errors,[]);
   console.log('PASS companion popup/GM menu',browserLocale,expected);
   await context.close();
  }
  if(process.env.COMPANION_ONLY==='1')return;
  for(const [browserLocale,expected] of cases){
   const context=await browser.newContext({locale:browserLocale,serviceWorkers:'block'});
   const page=await context.newPage(),errors=[];
   page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(45000);
   const check=async lang=>{
    await page.waitForFunction(value=>document.documentElement.lang===value,lang);
    assert.equal(await page.locator('#language-auth').inputValue(),lang);
   };
   await page.goto(origin);
   await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
   await check(expected);
   assert.equal(await page.locator('#auth-title').textContent(),sourceLabels[expected]['ui.table.setup']);
   await page.click('#create-vault');await page.click('#private-inference');
   await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','locale-fixture');
   await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');
   const recovery=(await page.innerText('#new-recovery')).trim();
   await page.click('#close-recovery');await page.locator('#mode:enabled').waitFor();
   assert.equal(await page.locator('html').getAttribute('lang'),expected);
   await page.click('#settings-toggle');
   await page.getByRole('tab',{name:expected==='en'?'App':'應用程式',exact:true}).click();
   const other=expected==='en'?'zh-Hant':'en';
   await page.locator('#language-settings').selectOption(other);
   assert.equal(await page.locator('html').getAttribute('lang'),other);
   await page.reload();await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
   await page.locator('#key').fill(recovery);await page.click('#recovery');
   await page.locator('#mode:enabled').waitFor();
   assert.equal(await page.locator('html').getAttribute('lang'),other,'saved manual locale overrides browser');
   assert.deepEqual(errors,[]);
   console.log('PASS actual PWA/WASM initial, unlock, saved override and reload',browserLocale,expected,other);
   await context.close();
  }
 }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
