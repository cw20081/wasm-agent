// Release UI + WASM + OPFS. Loopback provider and companion ports are scripted.
// No browser extension or userscript installation is claimed by this test.
// DEBUG_WORKSPACE_SWITCH=1 uses Settings with a second OPFS root as the picker result.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {snapshotDebugOpfs,debugRows,waitForDebugSnapshot,assertDebugSnapshotStable}=require('./debug-opfs-snapshot.cjs');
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
  const snapshot=(options={})=>page.evaluate(snapshotDebugOpfs,options);
  const awaitRows=(predicate,options={})=>waitForDebugSnapshot(page,files=>predicate(debugRows(files)),options);
  const turns=rows=>rows.filter(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed'&&r.session);
  const paired=(rows,finished)=>finished.every(r=>rows.some(start=>start.component==='session'&&start.operation==='turn'&&start.status==='started'&&start.correlation===r.correlation&&start.session===r.session));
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
    await assertDebugSnapshotStable(page,[],{allowMissing:true});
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
      await awaitRows(rows=>rows.some(r=>r.component==='userscript'&&r.operation==='bridge-http'&&r.status==='started'),{allowMissing:true});
      const change=async pick=>{
        await page.click('#settings-toggle');
        await page.getByRole('tab',{name:'代理',exact:true}).click();
        await page.click(pick?'#pick-workspace':'#sandbox-workspace');
        await page.waitForFunction(v=>(document.querySelector('#workspace-name')?.textContent==='alternate')===v,pick);
        const observedAt=await page.evaluate(()=>Date.now());
        await shot(pick?'03-folder':'04-sandbox');
        await close();
        return observedAt;
      };
      await change(true);
      const original=await snapshot();
      await page.evaluate(async()=>{window.releaseBridge();await window.oldRequest});
      await send();
      const alternate=await awaitRows(rows=>turns(rows).length===1&&paired(rows,turns(rows)),{root:['alternate'],allowMissing:true});
      const entries=debugRows(alternate);
      assert(!entries.some(r=>r.operation==='bridge-http'));
      await assertDebugSnapshotStable(page,original);
      const switchBackAt=await change(false);
      // While alternate was still active, settings/background polling can
      // legitimately append diagnostics. Freeze the inactive baseline only
      // after the observed workspace transition, preserving every prior
      // row and rejecting activity generated after that boundary.
      const inactiveAlternate=await snapshot({root:['alternate']});
      assert.equal(inactiveAlternate.length,alternate.length);
      for(const prior of alternate){
        const current=inactiveAlternate.find(f=>f.name===prior.name);
        assert(current&&current.text.startsWith(prior.text),'Existing alternate diagnostics retained');
        for(const row of current.text.slice(prior.text.length).trim().split('\n').filter(Boolean).map(JSON.parse))
          assert(Date.parse(row.time)<=switchBackAt,'Inactive workspace received a post-transition diagnostic');
      }
      assert(!debugRows(inactiveAlternate).some(r=>r.operation==='bridge-http'));
      await send();
      const previous=new Set(turns(debugRows(original)).map(r=>r.correlation));
      const restored=await awaitRows(rows=>turns(rows).some(r=>!previous.has(r.correlation))&&paired(rows,turns(rows)));
      assert.notDeepEqual(restored,original);
      await assertDebugSnapshotStable(page,inactiveAlternate,{root:['alternate']});
      console.log('PASS Settings switches OPFS roots both ways, late mock reply discarded, inactive files unchanged');
      return;
    }
    await send();
    const first=debugRows(await awaitRows(rows=>turns(rows).length===1&&paired(rows,turns(rows)),{allowMissing:true}));
    const beforeReadOnly=first.length;
    await page.click('#settings-toggle');
    await page.getByRole('tab',{name:'代理',exact:true}).click();
    await page.locator('label[for=read-only], label:has(#read-only)').first().click();
    await page.waitForFunction(()=>document.querySelector('#read-only')?.checked===true);
    await close();
    await send();
    const readOnlyRows=debugRows(await awaitRows(rows=>turns(rows).length===2&&paired(rows,turns(rows))));
    assert(readOnlyRows.length>beforeReadOnly,'Opt-in host diagnostics remain active in an agent read-only session');
    console.log('PASS agent readonly leaves opt-in host diagnostics enabled');
    await page.click('#new-session');await page.click('.session-ordinary');
    await page.waitForSelector('#mode:enabled');
    await page.waitForFunction(()=>!document.querySelector('#history')?.textContent.includes('PRIVATE_RESPONSE'));
    await send();
    const probe=()=>page.evaluate(()=>Promise.all(['auto','userscript'].map(kind=>window.wasmAgentPlan(kind,'probe','{}'))));
    await probe();
    const rows=debugRows(await awaitRows(rows=>turns(rows).length===3&&paired(rows,turns(rows))&&['extension','userscript'].every(kind=>rows.some(r=>r.component===kind&&r.operation==='bridge-probe'&&r.status==='completed'))));
    const finished=turns(rows);
    assert.equal(new Set(finished.map(r=>r.session)).size,2);
    for(const r of finished)assert(rows.some(s=>s.correlation===r.correlation&&s.status==='started'));
    for(const kind of ['extension','userscript'])assert(rows.some(r=>r.component===kind&&r.status==='completed'));
    assert(rows.some(r=>r.level==='trace'));
    console.log('PASS default off, two sessions, concurrent mock bridge, trace',rows.length);
    await settings();await level('Error');await close();
    const errorBaseline=await snapshot(),n=debugRows(errorBaseline).length;
    await probe();
    await assertDebugSnapshotStable(page,errorBaseline);
    const fail=()=>page.evaluate(()=>window.wasmAgentPlan('userscript','http','{"token":"PRIVATE_REQUEST"}').catch(()=>null));
    await fail();
    const failedSnapshot=await awaitRows(rows=>rows.length>=n+1);
    const failed=debugRows(failedSnapshot);
    assert.equal(failed.length,n+1);assert.equal(failed.at(-1).level,'error');
    assert.equal(failed.at(-1).operation,'bridge-http');assert.equal(failed.at(-1).status,'failed');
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
    assert.deepEqual(await snapshot(),failedSnapshot);
    for(let i=0;i<5;i++){
      const padded=await snapshot({pad:true});
      const previous=new Set(debugRows(padded).map(row=>row.correlation));
      await fail();
      const files=await awaitRows(rows=>rows.some(r=>r.component==='userscript'&&r.operation==='bridge-http'&&r.status==='failed'&&!previous.has(r.correlation)));
      assert.equal(files.length,Math.min(i+2,4),'Ring rotates only after new error persisted');
      assert.equal(debugRows(files).filter(r=>!previous.has(r.correlation)).length,1,'Exactly one new error was persisted');
    }
    console.log('PASS reload and ring rotation');
    await settings();await toggle(false);await close();
    const before=await snapshot();
    await fail();await send();
    await assertDebugSnapshotStable(page,before);
    console.log('PASS disabled keeps workspace bytes unchanged');
  }catch(e){if(safe)await shot('failure');throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e.stack||e.message);process.exitCode=1}).finally(()=>{server.close();server.closeAllConnections()});
