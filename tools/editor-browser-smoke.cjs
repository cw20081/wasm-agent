// Built React app + real GPUI canvas, local fixture vault, no external API.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),cp=require('node:child_process');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.EDITOR_DIST||'/tmp/wasm-agent-editor');
const scope='/local/wasm-agent/';let remoteVersion;
const server=http.createServer((req,res)=>{
 const pathname=new URL(req.url,'http://test').pathname;
 if(!pathname.startsWith(scope)){res.writeHead(404);return res.end();}
 if(process.env.EDITOR_TRACE)console.error('GET',req.url);
 if(pathname===scope+'version.json'&&remoteVersion){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({version:remoteVersion}));return;}
 const relative=decodeURIComponent(pathname.slice(scope.length))||'index.html';const file=path.resolve(dist,relative);
 if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)){res.writeHead(404);return res.end();}
 res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 if(relative.endsWith('.html'))res.setHeader('Content-Security-Policy',"default-src 'self';script-src 'self' 'wasm-unsafe-eval';style-src 'self' 'unsafe-inline';worker-src 'self' blob:;img-src 'self' data: blob:;frame-ancestors "+(relative==='editor.html'?"'self'":"'none'"));
 res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.wasm')?'application/wasm':file.endsWith('.json')?'application/json':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream');res.end(fs.readFileSync(file));
});
(async()=>{
 let browser;
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin='http://127.0.0.1:'+server.address().port;
 const fixture=JSON.parse(cp.execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1'],{encoding:'utf8'}));
 try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
  for(const viewport of [{width:1440,height:1000},{width:390,height:844}]){
   const context=await browser.newContext({locale:'zh-TW',viewport,permissions:['clipboard-read','clipboard-write']});
   await context.addInitScript(v=>{
    if(!sessionStorage.getItem('test-fixture-seeded')){localStorage.setItem('wasm-agent/vault/v1',v);localStorage.setItem('wasm-agent-renderer','webgl');sessionStorage.setItem('test-fixture-seeded','1');}
    Object.defineProperty(Navigator.prototype,'gpu',{get:()=>undefined,configurable:true});
   },fixture.vault);
   const page=await context.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));
   page.on('console',m=>{if(process.env.EDITOR_TRACE)console.error(m.type(),m.text().slice(0,6000));});
   await page.goto(origin+scope+'?ui=gpui');
   await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
   assert.equal(await page.evaluate(()=>document.documentElement.dataset.ui),'html','old GPUI links use React');
   await page.locator('#key').fill(fixture.recovery);await page.locator('#recovery').click();await page.locator('#prompt').waitFor();
   const file=async(name,text)=>page.evaluate(async({name,text})=>{
    let d=await navigator.storage.getDirectory();for(const part of ['wasm-agent','workspace'])d=await d.getDirectoryHandle(part,{create:true});
    const h=await d.getFileHandle(name,{create:true}),w=await h.createWritable();await w.write(text);await w.close();
   },{name,text});
   const read=async name=>page.evaluate(async name=>{
    let d=await navigator.storage.getDirectory();for(const p of ['wasm-agent','workspace'])d=await d.getDirectoryHandle(p);
    return (await (await d.getFileHandle(name)).getFile()).text();
   },name);
   await file('editor-notes.md','# Original 知識 😀\r\n');
   await file('editor-script.py','print("hello")\n');
   await page.evaluate(async()=>{let d=await navigator.storage.getDirectory();for(const part of ['wasm-agent','workspace','.goose','recipes'])d=await d.getDirectoryHandle(part,{create:true});const h=await d.getFileHandle('check.yaml',{create:true}),w=await h.createWritable();await w.write('title: test');await w.close();});
   await file('editor-binary.png','binary\u0000data');
   assert.equal(await page.locator('canvas').count(),0,'canvas loads only on demand');
   if(viewport.width>700){
    await page.locator('.sidebar-collapse').click();
    assert.equal(Math.round((await page.locator('#session-sidebar').boundingBox()).width),56);
    assert.equal(await page.locator('.sidebar-brand').isVisible(),false,'brand hidden in collapsed rail');
    const rail=await page.locator('#session-sidebar').boundingBox(), toggle=await page.locator('.sidebar-collapse').boundingBox();
    assert(toggle.x>=rail.x && toggle.x+toggle.width<=rail.x+rail.width,'collapse toggle stays within rail');
    assert.equal(await page.locator('#lock').isVisible(),true);
    assert.equal(await page.locator('#settings-toggle').isVisible(),false);
    await page.locator('.sidebar-collapse').click();
    assert.equal(Math.round((await page.locator('#session-sidebar').boundingBox()).width),240);
   }else{
    await page.locator('#sidebar-toggle').click();
    for(const id of ['lock','settings-toggle'])assert.equal(await page.locator('#'+id).evaluate(e=>getComputedStyle(e,'::before').content),'none');
    await page.locator('#sidebar-backdrop').click();
   }
   await page.locator('#editor-toggle').click();
   await page.locator('.workspace-editor-panel iframe').waitFor();
   if(viewport.width>700){
    const separator=page.locator('.panel-resize');
    const before=await page.locator('.workspace-editor-panel').boundingBox();
    const box=await separator.boundingBox();
    await page.mouse.move(box.x+box.width/2,box.y+100);
    await page.mouse.down();
    await page.mouse.move(box.x-120,box.y+100,{steps:5});
    await page.mouse.up();
    const after=await page.locator('.workspace-editor-panel').boundingBox();
    assert(after.width>before.width+90,'drag changes panel width');
    await separator.focus();
    await page.keyboard.press('ArrowRight');
    assert((await page.locator('.workspace-editor-panel').boundingBox()).width<after.width,'keyboard resizing');
   }
   const frame=page.frames().find(f=>f.url().includes('editor.html'))||await page.waitForEvent('framenavigated',{predicate:f=>f.url().includes('editor.html')});
   try{await frame.waitForSelector('canvas',{timeout:30000});}catch(error){
    console.error('Frame state:',await frame.evaluate(()=>({body:document.body.innerHTML.slice(0,2500),width:innerWidth,height:innerHeight,isolated:crossOriginIsolated})));console.error('Panel:',await page.locator('.workspace-editor-panel').evaluate(el=>({rect:el.getBoundingClientRect().toJSON(),html:el.outerHTML.slice(0,1500)})));await page.screenshot({path:'/tmp/editor-failure.png'});throw error;
   }
   try{await frame.waitForFunction(()=>document.getElementById('editor-status').textContent==='',null,{timeout:30000});}catch(error){
    console.error('Editor status:',await frame.locator('#editor-status').textContent());
    throw error;
   }
   await frame.evaluate(()=>{
    const send=wasmAgentEditorRequest;globalThis.editorTrace=[];
    globalThis.wasmAgentEditorRequest=async source=>{
     const request=JSON.parse(source);try{const result=await send(source);editorTrace.push({request,result:JSON.parse(result)});return result;}catch(error){editorTrace.push({request,error:error.message});throw error;}
    };
   });
   // Verify the narrow parent API, including arbitrary extension and strict bytes.
   const listing=JSON.parse(await frame.evaluate(()=>wasmAgentEditorRequest('{"action":"list","path":""}')));
   const entries=listing.entries.sort((a,b)=>Number(b[1])-Number(a[1])||a[0].localeCompare(b[0],'en'));
   if(process.env.EDITOR_TRACE)console.error('entries:',entries);
   const openFile=async name=>{
    const index=entries.findIndex(([entry])=>entry===name);assert(index>=0);
    const canvas=frame.locator('canvas'),box=await canvas.boundingBox();
    await page.mouse.click(box.x+75,box.y+74+index*37+18);
    await frame.waitForFunction(name=>editorTrace.some(e=>e.request.action==='read'&&e.request.path===name),name,{timeout:10000});
   };
   await page.waitForTimeout(500);await page.screenshot({path:'/tmp/workspace-editor-'+viewport.width+'.png'});
   await openFile('editor-notes.md');
   assert.equal(await frame.evaluate(()=>editorTrace.find(e=>e.request.path==='editor-notes.md').result.content),'# Original 知識 😀\r\n');
   const box=await frame.locator('canvas').boundingBox();await page.mouse.click(box.x+250,box.y+85);
   await page.keyboard.press('Control+a');await page.keyboard.insertText('# Edited 😀\r\nconst x = 1;\r\n');await page.waitForTimeout(100);await page.keyboard.press('Control+z');await page.waitForTimeout(100);await page.keyboard.press('Control+Shift+z');await page.waitForTimeout(100);await page.keyboard.press('Control+s');
   await frame.waitForFunction(()=>editorTrace.some(e=>e.request.action==='save'&&!e.error),{timeout:10000});
   assert.equal(await read('editor-notes.md'),'# Edited 😀\r\nconst x = 1;\r\n');
   // A binary read fails without replacing the current document or saving it.
   await openFile('editor-binary.png');assert.equal(await frame.evaluate(()=>editorTrace.find(e=>e.request.path==='editor-binary.png').error),'ui.editor.not_text');
   assert.equal(await read('editor-binary.png'),'binary\u0000data');
   // Simulate an agent editing the same file while the canvas buffer is dirty.
   await page.mouse.click(box.x+250,box.y+85);await page.keyboard.press('Control+a');await page.keyboard.insertText('my pending edit');
   await file('editor-notes.md','external edit');await page.keyboard.press('Control+s');
   await frame.waitForFunction(()=>editorTrace.some(e=>e.error==='ui.editor.conflict'));
   assert.equal(await read('editor-notes.md'),'external edit');
   page.once('dialog',d=>d.dismiss());await page.getByRole('button',{name:'關閉編輯器面板',exact:true}).click();assert.equal(await page.locator('.workspace-editor-panel iframe').count(),1);
   page.once('dialog',d=>d.accept());await page.getByRole('button',{name:'關閉編輯器面板',exact:true}).click();await page.locator('.workspace-editor-panel').waitFor({state:'detached'});
   // Direct WASM calls also refuse traversal and stale saves.
   const checks=await page.evaluate(async({recovery})=>{
    const module=await import('./runtime/browser_client.js');await module.default();const c=await module.AcpClient.unlockRecoveryLocal(recovery);
    const call=p=>c.editorRequest(JSON.stringify(p)).then(JSON.parse);
    const errors=[];for(const p of [{action:'read',path:'../vault'},{action:'save',path:'editor-script.py',content:'oops',context:'expired',version:'expired'}]){try{await call(p);}catch(error){errors.push(String(error));}}
    const text=await call({action:'read',path:'editor-script.py'});const catalog=JSON.parse(await c.request('_wasm_agent/settings/workspace',JSON.stringify({action:'list'})));
    const pluginState=JSON.stringify({'kw.tailscale':'plugin-secret-test-value'});c.savePluginState('test_plugin',pluginState);
    const restored=c.pluginState('test_plugin');const ciphertext=localStorage.getItem('wasm-agent/vault/v1');
    await c.close();c.free();return {errors,text,catalog,restored,ciphertext};
   },{recovery:fixture.recovery});
   assert(checks.catalog.recipes.includes('.goose/recipes/check.yaml'),JSON.stringify(checks.catalog));
   assert.equal(JSON.parse(checks.restored)['kw.tailscale'],'plugin-secret-test-value');
   assert(!checks.ciphertext.includes('plugin-secret-test-value'));
   assert.equal(checks.text.content,'print("hello")\n');assert(checks.errors.some(e=>e.includes('invalid_path')));assert(checks.errors.some(e=>e.includes('workspace_changed')));
   assert.deepEqual(errors,[]);
   console.log('PASS canvas editor',viewport.width,'text read/edit/save, Unicode, binary refusal, conflict protection, dirty close, path and session guards');
   if(viewport.width===1440){
    await page.locator('#settings-toggle').click();
    await page.getByRole('tab',{name:'流程配方'}).click();
    await page.locator('.settings-block > summary').getByText('Recipe',{exact:true}).click();
    const section=page.locator('.settings-block').filter({has:page.locator('summary').getByText('Recipe',{exact:true})});
    await page.waitForTimeout(300);
    await page.evaluate(async()=>{let d=await navigator.storage.getDirectory();for(const part of ['wasm-agent','workspace','.goose','recipes'])d=await d.getDirectoryHandle(part);const h=await d.getFileHandle('later.yaml',{create:true}),w=await h.createWritable();await w.write('title: later');await w.close();});
    await section.getByLabel('已發現的工作區檔案').click();
    await page.getByRole('option',{name:'.goose/recipes/later.yaml'}).waitFor({timeout:10000});
    await page.getByRole('option',{name:'.goose/recipes/check.yaml'}).waitFor({timeout:10000});
    await page.getByRole('tab',{name:'一般'}).click();
    await page.getByRole('button',{name:'檢查版本',exact:true}).click();
    await page.getByRole('status').filter({hasText:'目前已是最新版本'}).waitFor();
    // Version checks must bypass both SW and HTTP caches.
    remoteVersion='server-next';
    await page.getByRole('button',{name:'檢查版本',exact:true}).click();
    await page.getByRole('status').filter({hasText:'server-next'}).waitFor();remoteVersion=undefined;
    await page.evaluate(()=>{localStorage.setItem('unrelated-app','keep');sessionStorage.setItem('wasm-agent-test','remove');});
    await page.getByRole('button',{name:'清除靜態快取並重新載入',exact:true}).click();
    await page.waitForURL('**/?refresh=*');await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    assert(await page.evaluate(()=>!!localStorage.getItem('wasm-agent/vault/v1')));
    assert.equal(await read('editor-notes.md'),'external edit','cache reset preserves workspace files');
    await page.evaluate(()=>navigator.serviceWorker.ready);
    // Full reset is also reachable from a broken/locked Vault screen.
    await page.locator('#auth').getByRole('button',{name:'完整清除本機資料',exact:true}).click();
    await page.getByRole('button',{name:'確認永久清除',exact:true}).click();
    try{await page.waitForFunction(()=>!localStorage.getItem('wasm-agent/vault/v1'));}catch(error){console.error('RESET STATE',await page.locator('body').innerText());throw error;}
    await page.waitForURL('**/?refresh=*');await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    const remaining=await page.evaluate(async()=>{const root=await navigator.storage.getDirectory();let exists=true;try{await root.getDirectoryHandle('wasm-agent');}catch(error){if(error.name==='NotFoundError')exists=false;else throw error;}return {exists,vault:localStorage.getItem('wasm-agent/vault/v1'),other:localStorage.getItem('unrelated-app'),session:sessionStorage.getItem('wasm-agent-test'),databases:(await indexedDB.databases()).map(x=>x.name)};});
    assert.equal(remaining.exists,false);assert.equal(remaining.vault,null);assert.equal(remaining.other,'keep');assert.equal(remaining.session,null);assert(!remaining.databases.includes('wasm-agent'));
    console.log('PASS maintenance: live version check, static reset preserves Vault/files, full reset erases local state and keeps unrelated data');
   }
   await context.close();
  }
 }finally{await browser?.close();server.closeAllConnections();server.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
