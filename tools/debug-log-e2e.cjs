// Release UI + WASM + OPFS. Loopback provider and companion ports are scripted.
// No browser extension or userscript installation is claimed by this test.
// DEBUG_WORKSPACE_SWITCH=1 uses Settings with a second OPFS root as the picker result.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const recording=require('./e2e-video.cjs').recording('debug-log',{width:1440,height:940});
const output=path.resolve(process.env.OUTPUT || '../debug-e2e');
const dist=path.resolve(process.env.DIST || 'app/dist');
fs.mkdirSync(output,{recursive:true});
const types={'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm','.svg':'image/svg+xml'};
let calls=0;
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/v1/models')
    return res.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[{"id":"mock-model"}]}');
  if(req.method==='POST'){
    for await (const _ of req) {}
    calls++;
    const body={choices:[{index:0,delta:{role:'assistant',content:'PRIVATE_RESPONSE'},finish_reason:'stop'}]};
    return res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+JSON.stringify(body)+'\n\ndata: [DONE]\n\n');
  }
  const file=path.resolve(dist,'.'+(url.pathname==='/'?'/index.html':url.pathname));
  if(!file.startsWith(dist+path.sep)||!fs.statSync(file,{throwIfNoEntry:false})?.isFile())return res.writeHead(404).end();
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream',
    'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'});
  fs.createReadStream(file).pipe(res);
});
async function workspace(pad=false) {
  return navigator.locks.request('wasm-agent/debug-log',async()=>{
  let dir=await navigator.storage.getDirectory();
  const files=[];
  try {
    const root=pad==='alternate'?['alternate']:['wasm-agent','workspace'];
    for(const name of [...root,'.wasm-agent-debug']) dir=await dir.getDirectoryHandle(name);
  } catch(e) { if(e.name==='NotFoundError')return files; throw e; }
  for await(const [name,handle] of dir.entries()) {
    const file=await handle.getFile(),text=await file.text();
    if(pad===true) {
      // Advance to rotation with real records in this disposable test vault.
      const row=text.split('\n')[0]+'\n';
      const stream=await handle.createWritable();
      await stream.write(row.repeat(Math.floor(65536/row.length)));
      await stream.close();
    }
    files.push({name,size:file.size,text});
  }
  return files.sort((a,b)=>a.name.localeCompare(b.name));
  });
}
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE});
  const page=await browser.newPage({locale:'zh-TW',viewport:{width:1440,height:940},...recording.options});
  page.setDefaultTimeout(45000);
  const shot=async name=>{await page.screenshot({path:path.join(output,name+'.png')});await recording.mark(page,name,1800);};
  const settings=async()=>{
    await page.click('#settings-toggle');
    await page.getByRole('tab',{name:'應用程式',exact:true}).click();
    await page.locator('#debug-settings').scrollIntoViewIfNeeded({timeout:4000});
  };
  const close=()=>page.click('#settings-close');
  const toggle=async enabled=>{
    await page.locator('label[for=debug-enabled]').click();
    await page.waitForFunction(v=>document.querySelector('#debug-enabled').checked===v,enabled);
  };
  const level=async name=>{
    await page.click('#debug-level');
    await page.getByRole('option',{name:new RegExp(name)}).click();
    await page.waitForFunction(n=>document.querySelector('#debug-level').value.includes(n),name);
  };
  const read=async()=>{
    await page.waitForTimeout(450);
    const files=await page.evaluate(workspace);
    assert(files.every(f=>f.size<=65536));
    return files.flatMap(f=>f.text.trim().split('\n').filter(Boolean).map(JSON.parse));
  };
  const send=async()=>{
    const n=calls;
    await page.fill('#prompt','PRIVATE_PROMPT cookie=PRIVATE_COOKIE');
    await page.click('#send');
    await page.waitForSelector('#send:enabled');
    await page.locator('#history').getByText('PRIVATE_RESPONSE',{exact:false}).first().waitFor();
    assert.equal(calls,n+1);
  };
  await page.addInitScript(()=>{
    addEventListener('message',e=>{
      if(e.source!==window || e.origin!==location.origin ||
        !['wasm-agent-plan-connect-v1','wasm-agent-userscript-connect-v1'].includes(e.data?.type))return;
      const port=e.ports[0];
      port.onmessage=({data})=>{
        if(data.type==='probe')port.postMessage({type:'result',value:{http:true,token:'PRIVATE_TOKEN'}});
        if(data.type==='http'){
          const reply=()=>port.postMessage({error:'PRIVATE_ERROR'});
          if(window.delayBridge)window.releaseBridge=reply;
          else reply();
        }
      };
      port.postMessage({type:'connected'});
    });
  });
  let safe=false; const videoStart=Date.now();
  try{
    await page.goto(origin);
    await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
    console.log('PWA',await page.locator('meta[name=wasm-agent-version]').getAttribute('content'));
    await page.click('#create-vault');await page.click('#private-inference');
    await page.fill('#provider-url',origin+'/v1');await page.fill('#provider-model','mock-model');
    await page.fill('#provider-context-limit','24576');await page.fill('#provider-max','2048');
    await page.check('#vault-key-only');await page.click('#provider-form button[type=submit]');
    const recovery=await page.innerText('#new-recovery');
    await page.click('#close-recovery');await page.waitForSelector('#mode:enabled');
    safe=true;
    fs.writeFileSync(path.join(output,'video-safe-start.json'),JSON.stringify({seconds:(Date.now()-videoStart)/1000+1}));
    await send();
    assert.deepEqual(await page.evaluate(workspace),[]);
    await settings();
    assert(!await page.isChecked('#debug-enabled'));
    await shot('01-off');
    await toggle(true);await level('Trace');await shot('02-trace');await close();
    if(process.env.DEBUG_WORKSPACE_SWITCH){
      // Substitute only the native picker, using a second real OPFS handle.
      // Both transitions still go through Settings, WASM and IndexedDB.
      await page.evaluate(()=>{
        window.showDirectoryPicker=async()=> (await navigator.storage.getDirectory()).getDirectoryHandle('alternate',{create:true});
        window.delayBridge=true;
        window.oldRequest=window.wasmAgentPlan('userscript','http','{}').catch(()=>null);
      });
      await page.waitForFunction(()=>!!window.releaseBridge);
      const change=async pick=>{
        await page.click('#settings-toggle');
        await page.getByRole('tab',{name:'代理',exact:true}).click();
        await page.click(pick?'#pick-workspace':'#sandbox-workspace');
        await page.waitForFunction(v=>(document.querySelector('#workspace-name')?.textContent==='alternate')===v,pick);
        await shot(pick?'03-folder':'04-sandbox');
        await close();
      };
      await change(true);
      const original=await page.evaluate(workspace);
      await page.evaluate(async()=>{window.releaseBridge();await window.oldRequest});
      await send();
      await page.waitForTimeout(600);
      const alternate=await page.evaluate(workspace,'alternate');
      const entries=alternate.flatMap(f=>f.text.trim().split('\n').map(JSON.parse));
      assert(entries.some(r=>r.operation==='turn'&&r.status==='completed'));
      assert(!entries.some(r=>r.operation==='bridge-http'));
      assert.deepEqual(await page.evaluate(workspace),original);
      await change(false);
      await send();await page.waitForTimeout(600);
      assert.deepEqual(await page.evaluate(workspace,'alternate'),alternate);
      assert.notDeepEqual(await page.evaluate(workspace),original);
      console.log('PASS Settings switches OPFS roots both ways, late mock reply discarded, inactive files unchanged');
      return;
    }
    await send();
    const beforeReadOnly=(await read()).length;
    await page.click('#settings-toggle');
    await page.getByRole('tab',{name:'代理',exact:true}).click();
    await page.locator('label[for=read-only], label:has(#read-only)').first().click();
    await page.waitForFunction(()=>document.querySelector('#read-only')?.checked===true);
    await close();
    await send();
    assert((await read()).length>beforeReadOnly,'Opt-in host diagnostics remain active in an agent read-only session');
    console.log('PASS agent readonly leaves opt-in host diagnostics enabled');
    await page.click('#new-session');await page.click('.session-ordinary');
    await page.waitForSelector('#mode:enabled');
    await page.waitForFunction(()=>!document.querySelector('#history')?.textContent.includes('PRIVATE_RESPONSE'));
    await send();
    const probe=()=>page.evaluate(()=>Promise.all(['auto','userscript'].map(kind=>window.wasmAgentPlan(kind,'probe','{}'))));
    await probe();
    const rows=await read();
    const finished=rows.filter(r=>r.component==='session'&&r.status==='completed'&&r.session);
    assert.equal(new Set(finished.map(r=>r.session)).size,2);
    for(const r of finished)assert(rows.some(s=>s.correlation===r.correlation&&s.status==='started'));
    for(const kind of ['extension','userscript'])assert(rows.some(r=>r.component===kind&&r.status==='completed'));
    assert(rows.some(r=>r.level==='trace'));
    console.log('PASS default off, two sessions, concurrent mock bridge, trace',rows.length);
    await settings();await level('Error');await close();
    const n=(await read()).length;
    await probe();
    assert.equal((await read()).length,n);
    const fail=()=>page.evaluate(()=>window.wasmAgentPlan('userscript','http','{"token":"PRIVATE_REQUEST"}').catch(()=>null));
    await fail();
    const failed=await read();
    assert.equal(failed.length,n+1);assert.equal(failed.at(-1).level,'error');
    const serialized=JSON.stringify(failed);
    assert(!serialized.includes('PRIVATE_') && recovery.length>8 && !serialized.includes(recovery));
    fs.writeFileSync(path.join(output,'sample.json'),JSON.stringify(failed,null,2));
    console.log('PASS error filter and sensitive value checks');
    safe=false;
    fs.writeFileSync(path.join(output,'video-reload-start.json'),JSON.stringify({seconds:(Date.now()-videoStart)/1000-1}));
    await page.reload();await page.fill('#key',recovery);await page.click('#recovery');await page.waitForSelector('#mode:enabled');
    safe=true;
    fs.writeFileSync(path.join(output,'video-reload-end.json'),JSON.stringify({seconds:(Date.now()-videoStart)/1000+1}));
    await settings();assert(await page.isChecked('#debug-enabled'));assert.match(await page.inputValue('#debug-level'),/Error/);
    await shot('03-restored');await close();
    for(let i=0;i<5;i++){
      await page.evaluate(workspace,true);await fail();
      const files=await read();
      assert(files.length>0);
      assert.equal((await page.evaluate(workspace)).length,Math.min(i+2,4));
    }
    console.log('PASS reload and ring rotation');
    await settings();await toggle(false);await close();
    const before=await page.evaluate(workspace);
    await fail();await send();await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(workspace),before);
    console.log('PASS disabled keeps workspace bytes unchanged');
  }catch(e){if(safe)await shot('failure');throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e.stack||e.message);process.exitCode=1}).finally(()=>{server.close();server.closeAllConnections()});
