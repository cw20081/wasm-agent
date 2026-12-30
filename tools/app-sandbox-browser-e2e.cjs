// Actual Trunk release + Chromium. Only the model endpoint and microphone device
// are fixtures; all UI, vault, file writes, session state and iframe behavior
// run through the real app. CHROMIUM_EXECUTABLE=... DIST=app/dist-release node tools/app-sandbox-browser-e2e.cjs
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.DIST||'app/dist-release'),output=path.resolve(process.env.OUTPUT||'../sandbox-e2e');
fs.mkdirSync(output,{recursive:true});
let errors=[],requests=[],checks=[],cursor=0,dest,draft,acceptTrust=false,nativeHits=0,recipeCalls=0;
const pass=(name,value=true)=>{assert(value,name);checks.push(name);console.log('PASS',name)};
const plan='# Sandbox 功能驗收\n- [x] 原生 API 探測\n~~~actions\n{"verify":{"recipe":"verify.yaml"}}\n~~~\n~~~flow\n[{"kind":"ui","label":"Sandbox 測試"},{"kind":"recipe","label":"確認 Agent 橋接","action":"verify"},{"kind":"result","label":"顯示結果"}]\n~~~';
const recipe='title: Bridge check\ndescription: Check trusted and sandboxed message origins\nprompt: |\n  Reply BRIDGE OK.';
function html(origin){return `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
*{box-sizing:border-box}body{margin:0;font:16px system-ui;background:#edf2f8;color:#183248}main{max-width:820px;margin:auto;padding:28px}.box{background:white;border:1px solid #d3e0ec;padding:20px;border-radius:14px;margin:18px 0}button{padding:12px 16px;border-radius:8px;background:#236ba0;color:white;font-weight:bold;border:0;margin:4px;cursor:pointer}p{line-height:1.6}output{display:block;padding:12px;background:#eef4f8;margin-top:8px}h1{margin:6px 0;font-size:27px}</style>
<body><main><h1>Sandbox 功能驗收</h1><p>測試原生錄音、直接 fetch、Agent 動作及儲存狀態。不使用宿主錄音橋接。</p><div class="box"><h2>原生瀏覽器能力</h2><button id="mic">原生錄音 1 秒</button><button id="network">直接 fetch 測試</button><output id="audio">尚未錄音</output><output id="fetch">尚未連線</output></div><div class="box"><h2>應用宿主功能</h2><button id="save">儲存測試狀態</button><button id="recipe">執行 Recipe</button><button id="present">顯示隔離結果</button><output id="state">尚未儲存</output><output id="recipe-result">尚未執行</output></div></main><script>
const $=id=>document.getElementById(id);$('state').textContent=wasmAgentState.load()?.text||'尚未儲存';
$('save').onclick=()=>{wasmAgentState.save({text:'狀態已儲存'});$('state').textContent='狀態已儲存'};
$('network').onclick=async()=>{try{const r=await fetch(${JSON.stringify(origin+'/sandbox-probe')});$('fetch').textContent=await r.text()}catch(e){$('fetch').textContent='直接連線被阻擋'}};
$('mic').onclick=async()=>{let stream;try{stream=await navigator.mediaDevices.getUserMedia({audio:true});const rec=new MediaRecorder(stream),chunks=[];rec.ondataavailable=e=>chunks.push(e.data);const done=new Promise(r=>rec.onstop=r);rec.start();await new Promise(r=>setTimeout(r,1000));rec.stop();await done;const blob=new Blob(chunks,{type:rec.mimeType});$('audio').dataset.bytes=String(blob.size);$('audio').dataset.mime=blob.type;$('audio').textContent='原生錄音成功：'+blob.type+' · '+blob.size+' bytes'}catch(e){$('audio').textContent='原生錄音被阻擋';$('audio').dataset.bytes='0'}finally{stream?.getTracks().forEach(t=>t.stop())}};
$('recipe').onclick=async()=>{try{$('recipe-result').textContent=String(await wasmAgentApp.run('verify',{}))}catch(e){$('recipe-result').textContent='失敗 '+e.message}};
$('present').onclick=()=>wasmAgentApp.present('<html><p id="output">隔離結果頁</p></html>');
window.probe=()=>{let parentReadable=false,storeReadable=false;try{parentReadable=parent.document.documentElement.dataset.clientReady==='true'}catch{}try{storeReadable=localStorage.getItem('sandbox-test-canary')==='safe-test'}catch{}return {parentReadable,storeReadable}};
</script></body></html>`}
const server=http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://localhost');
 if(u.pathname==='/sandbox-probe'){nativeHits++;return res.writeHead(200,{'content-type':'text/plain;charset=utf-8'}).end('直接連線成功')}
 if(u.pathname==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:'fixture',object:'model'}]}));
 if(u.pathname==='/v1/chat/completions'){
  const cs=[];for await(const c of req)cs.push(c);const j=JSON.parse(Buffer.concat(cs));requests.push(j.messages.at(-1)?.role);
  const t=JSON.stringify(j.messages),current=[...t.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
  let file,content;
  if(current){if(!cursor){dest=current;draft=[...t.matchAll(/app\/[a-f0-9]+\/DESIGN-[a-f0-9]+\.md/g)].at(-1)?.[0];}
   const files=[[draft,plan],[dest.replace('APP.md','index.html'),html('http://127.0.0.1:'+server.address().port)],[dest.replace('APP.md','verify.yaml'),recipe],[dest,plan+'\n{{include index.html}}']];file=files[cursor++];
   if(!file){content='已建立 Sandbox 功能驗收應用。';cursor=0;}
  }else{recipeCalls++;content='BRIDGE OK'}
  const delta=file?{role:'assistant',tool_calls:[{index:0,id:'call'+requests.length,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:file[0],content:file[1]})}}]}:{role:'assistant',content};
  return res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({id:'fixture-'+requests.length,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:file?'tool_calls':'stop'}]})+'\n\ndata: [DONE]\n\n');
 }
 const name=path.resolve(dist,decodeURIComponent(u.pathname).replace(/^\/+/, '')||'index.html');
 if(!name.startsWith(dist+'/')||!fs.existsSync(name)||!fs.statSync(name).isFile())return res.writeHead(404).end();
 res.writeHead(200,{'content-type':{'.wasm':'application/wasm','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'}[path.extname(name)]||'application/octet-stream','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin','Cache-Control':'no-cache'});fs.createReadStream(name).pipe(res)
});
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;let browser,page;
try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,args:['--no-sandbox','--disable-dev-shm-usage','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',...(process.env.CHROMIUM_SINGLE_PROCESS?['--single-process','--disable-gpu']:[])]});
 page=await browser.newPage({locale:'zh-TW',viewport:{width:1360,height:1000}});page.setDefaultTimeout(30000);page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>{console.log('Dialog',d.message());return acceptTrust?d.accept():d.dismiss()});
 const shot=name=>page.screenshot({path:path.join(output,name+'.png')});
 await page.goto(origin);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
 if(await page.locator('#language-auth').isVisible())await page.locator('#language-auth').selectOption('zh-Hant');
 await page.click('#create-vault');await page.click('#private-inference');await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','fixture');await page.fill('#provider-max','2048');await page.fill('#provider-context-limit','24576');await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');await page.click('#close-recovery');
 await page.click('#new-session');await page.click('.session-ordinary');const prompt=page.locator('#prompt:visible');await prompt.waitFor();
 await page.evaluate(()=>localStorage.setItem('sandbox-test-canary','safe-test'));await prompt.fill('/skill mini-app 建立 Sandbox 功能驗收應用');await page.locator('#send:enabled').waitFor();await page.click('#send');await page.locator('.app-designer').waitFor();
 const end=Date.now()+90000;while(Date.now()<end){const btn=page.locator('#permissions button[data-kind=allow_once]');if(await btn.isVisible())await btn.click();if(await page.locator('.design-launch:enabled').count()&&!await page.locator('.design-discussion textarea:visible').isDisabled())break;await page.waitForTimeout(100)}
 await page.locator('.design-launch:enabled').waitFor();await page.frameLocator('.design-canvas iframe').locator('#mic').waitFor();pass('Real Designer entry and WASM file writes',requests.length===5);await shot('01-designer');
 await page.click('.design-test');const test=page.locator('dialog.app-window');await test.locator('.app-sandbox').waitFor();pass('Test starts isolated',await test.locator('.app-sandbox').isChecked());acceptTrust=false;await test.locator('.app-sandbox').click();pass('Dismissed consent leaves preview isolated',await test.locator('.app-sandbox').isChecked());
 acceptTrust=true;await test.locator('.app-sandbox').click();await page.waitForFunction(()=>!document.querySelector('dialog.app-window .app-sandbox').checked);pass('Test permits explicit trusted mode',await test.locator('iframe').getAttribute('sandbox')===null);
 await test.locator('.app-close').click();await page.locator('.design-launch:enabled').click();const run=page.locator('.app-run'),iframe=run.locator('iframe'),frame=page.frameLocator('.app-run iframe'),toggle=run.locator('.app-sandbox');await frame.locator('#mic').waitFor();const id=await run.getAttribute('data-session');pass('New pinned run defaults to Sandbox ON',await toggle.isChecked());
 pass('Only one App Sandbox control; no mic bridge',await run.locator('.app-security input').count()===1 && await iframe.getAttribute('sandbox')==='allow-scripts');let guest=await (await iframe.elementHandle()).contentFrame();pass('Opaque guest cannot access parent or site storage',JSON.stringify(await guest.evaluate(()=>probe()))===JSON.stringify({parentReadable:false,storeReadable:false}));pass('No dedicated audio bridge',await guest.evaluate(()=>typeof window.wasmAgentAudio==='undefined'));
 await frame.locator('#mic').click();await frame.locator('#audio').filter({hasText:'被阻擋'}).waitFor();await frame.locator('#network').click();await frame.locator('#fetch').filter({hasText:'被阻擋'}).waitFor();pass('Native mic and direct fetch blocked when ON',nativeHits===0);await shot('02-sandbox-on');
 await frame.locator('#save').click();await run.locator('[data-progress=saved]').waitFor();acceptTrust=true;await toggle.click();await page.waitForFunction(()=>document.querySelector('.app-run .app-sandbox')?.checked===false);await frame.locator('#state').filter({hasText:'狀態已儲存'}).waitFor();pass('Trust persisted, frame remounted, prior app state restored',await iframe.getAttribute('sandbox')===null && await iframe.getAttribute('allow')===null);
 guest=await (await iframe.elementHandle()).contentFrame();pass('Explicit OFF is same origin (test canary only)',JSON.stringify(await guest.evaluate(()=>probe()))===JSON.stringify({parentReadable:true,storeReadable:true}));
 await frame.locator('#network').click();await frame.locator('#fetch').filter({hasText:'直接連線成功'}).waitFor();pass('Native fetch works with OFF',nativeHits===1);await frame.locator('#mic').click();await frame.locator('#audio').filter({hasText:'原生錄音成功'}).waitFor();const bytes=Number(await frame.locator('#audio').getAttribute('data-bytes')),mime=await frame.locator('#audio').getAttribute('data-mime');pass('Native MediaRecorder produced audio',bytes>0&&mime.startsWith('audio/'));await shot('03-sandbox-off-native-apis');
 // Bridge traffic still validates exact origin in the trusted frame, and follows existing action review.
 await frame.locator('#recipe').click();await run.locator('.project-review').waitFor();await run.locator('.project-review').getByText(/僅允許一次|允許一次|Allow once/).click();await frame.locator('#recipe-result').filter({hasText:'BRIDGE OK'}).waitFor();pass('Actual recipe bridge works in same-origin mode',recipeCalls>0);
 await frame.locator('#present').click();await frame.locator('#output').waitFor();pass('Produced output stays isolated even from trusted app',await iframe.getAttribute('sandbox')==='allow-scripts');await run.locator('.app-restart').click();await frame.locator('#mic').waitFor();pass('Returning to the trusted source restores its explicit mode',!(await toggle.isChecked()));
 await run.locator('.run-chat').click();await page.locator('.app-return').waitFor();await page.locator('.app-return').click();await frame.locator('#mic').waitFor();pass('Same pinned run restores trusted choice',await run.getAttribute('data-session')===id&&!(await toggle.isChecked()));
 await toggle.click();await page.waitForFunction(()=>document.querySelector('.app-run .app-sandbox')?.checked===true);await frame.locator('#network').click();await frame.locator('#fetch').filter({hasText:'被阻擋'}).waitFor();pass('Re-enable Sandbox restores isolation immediately',await iframe.getAttribute('sandbox')==='allow-scripts'&&nativeHits===1);
 await frame.locator('#recipe').click();await run.locator('.project-review').waitFor();await run.locator('.project-review').getByText(/僅允許一次|允許一次|Allow once/).click();await frame.locator('#recipe-result').filter({hasText:'BRIDGE OK'}).waitFor();pass('Actual recipe bridge still works in opaque mode');
 await shot('04-sandbox-restored');
 assert.equal(errors.length,0);fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify({result:'PASS',checks,requests,nativeHits,recipeCalls,mime,bytes,errors,scope:'actual Trunk release + Chromium; mock LLM and fake microphone device'},null,2));console.log('ALL PASS',checks.length);
 }catch(e){console.error(e.stack);fs.writeFileSync(path.join(output,'failure.json'),JSON.stringify({error:e.stack,checks,errors,requests,nativeHits,recipeCalls},null,2));if(page)await page.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});process.exitCode=1}finally{await browser?.close();server.close()}})();
