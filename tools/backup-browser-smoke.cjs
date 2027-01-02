// Backup import binding: failure aborts with zero writes, success decouples;
// settings one-click decoupling for copies still carrying the backup slot.
// Needs a localhost origin (passkey RP id) and CDP virtual authenticators.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),cp=require('node:child_process');
const {createHash}=require('node:crypto');
const {chromium,firefox}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.EDITOR_DIST||'app/dist'),scope=process.env.APP_TEST_SCOPE||'/';
const server=http.createServer((req,res)=>{const pathname=new URL(req.url,'http://test').pathname;if(!pathname.startsWith(scope)){res.writeHead(404).end();return;}const rel=decodeURIComponent(pathname.slice(scope.length))||'index.html',file=path.resolve(dist,rel);if(!file.startsWith(dist+path.sep)||!fs.existsSync(file)||fs.statSync(file).isDirectory()){res.writeHead(404).end();return;}res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');res.setHeader('Cross-Origin-Resource-Policy','same-origin');res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.wasm')?'application/wasm':file.endsWith('.json')?'application/json':file.endsWith('.css')?'text/css':file.endsWith('.html')?'text/html':'application/octet-stream');res.end(fs.readFileSync(file));});
const fixture=(origin,extra=[])=>JSON.parse(cp.execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1',...extra],{encoding:'utf8'}));
async function virtualAuth(ctx,page,hasPrf=true){
 const cdp=await ctx.newCDPSession(page);
 await cdp.send('WebAuthn.enable');
 const {authenticatorId}=await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,hasPrf,automaticPresenceSimulation:true}});
 console.log('virtual authenticator',authenticatorId,'hasPrf',hasPrf);
 return {cdp,authenticatorId};
}
const removeAuth=a=>a.cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId:a.authenticatorId});
async function unlockWithPasskey(page){
  await page.reload();await ready(page);
  await page.evaluate(()=>{
    const get=navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get=options=>{
      window.allowedIds=options.publicKey.allowCredentials.map(c=>Array.from(new Uint8Array(c.id)));
      return get(options);
    };
  });
  await page.locator('#passkey').click();
  await page.locator('#prompt').waitFor({timeout:15000});
  const ids=await page.evaluate(()=>window.allowedIds);
  assert.equal(ids.length,1);assert(ids[0].length);
  return ids[0];
}
// A failed service worker registration leaves serviceWorker.ready pending
// forever. Bound that wait too, including when assets change during a rebuild.
const ready=async page=>{
  await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await page.waitForFunction(async()=>Boolean(await navigator.serviceWorker.ready),null,{timeout:30000});
  await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
};
const snapshot=page=>page.evaluate(async()=>{
 const ls={};for(const k of Object.keys(localStorage).sort())ls[k]=localStorage.getItem(k);
 const opfs=[];const walk=async(d,base)=>{for await(const[name,e]of d.entries()){opfs.push(base+name+(e.kind==='directory'?'/':''));if(e.kind==='directory')await walk(e,base+name+'/');}};
 await walk(await navigator.storage.getDirectory(),'');
 const dbs=indexedDB.databases?(await indexedDB.databases()).map(d=>d.name).sort():[];
 return {ls,opfs:opfs.sort(),dbs};
});
(async()=>{let browser;await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://localhost:'+server.address().port;
 const fix=process.env.APP_DESIGN_E2E && process.env.APP_DESIGN_ACTIVITY_E2E ? null : fixture(origin);
 try{
  if(process.env.APP_DESIGN_E2E){
    await require('./app-design-e2e.cjs')({chromium,origin:origin+scope,ready,fix});
    return;
  }
  if(process.env.APP_SESSION_E2E){
    await require("./app-session-e2e.cjs")({chromium,origin:origin+scope,ready,fix});
    return;
  }
  if(process.env.CONNECTOR_E2E){
    await require('./connector-browser-smoke.cjs')({chromium,origin,ready,fix});
    return;
  }
  browser=await (process.env.KEY_ONLY_FIREFOX?firefox:chromium).launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  if(process.env.PLUGIN_PARALLEL_E2E){await require("./plugin-parallel-e2e.cjs")({browser,origin:origin+scope,ready,fix});return;}
  if(process.env.KNOWLEDGE_ROUTE_E2E){
    await require('./knowledge-routing-browser-smoke.cjs')({browser,origin:origin+scope,ready,fixture:extra=>fixture(origin,extra)});
    return;
  }
  if(process.env.TABLE_E2E){
    await require("./table-browser-smoke.cjs")({browser,origin:origin+scope,ready});
    return;
  }
  if(process.env.CAMPAIGN_BASE){
    await require("./live-campaign-e2e.cjs")({browser,origin:origin+scope,ready});
    return;
  }
  if(process.env.DEV_MODEL_BASE){
    await require("./live-firmware-e2e.cjs")({browser,origin:origin+scope,ready});
    return;
  }
  if(process.env.APP_REAL_LOG){
    await require("./live-app-e2e.cjs")({browser,origin:origin+scope,ready});
    return;
  }
  if(process.env.PROJECT_E2E){
    await require("./project-browser-e2e.cjs")({browser,origin:origin+scope,ready,fix});
    return;
  }
  if(process.env.APP_PREVIEW_E2E){
    await require('./app-browser-e2e.cjs')({browser,origin:origin+scope,ready,fix});
    return;
  }
  if(process.env.CAPABILITY_E2E){
    await require('./capability-browser-e2e.cjs')({browser,origin:origin+scope,ready,fix});
    return;
  }
  if(process.env.AGENT_SKILLS_E2E){
    await require('./agent-skills-browser-smoke.cjs')({browser,origin:origin+scope,ready,fixture:extra=>fixture(origin,extra)});
    return;
  }
  if(process.env.DOCUMENT_E2E){
    await require("./document-browser-e2e.cjs")({browser,origin:origin+scope,ready});
    return;
  }
  if(process.env.BUDGET_E2E){
    await require('./budget-browser-smoke.cjs')({browser,origin,ready,fixture});
    return;
  }
  if(process.env.DRIVE_E2E){
    await require('./drive-browser-smoke.cjs')({browser,origin:origin+scope,ready,fixture:()=>fixture(origin)});
    return;
  }
  if(process.env.MINIO_BINARY){
    await require('./sync-browser-smoke.cjs')({browser,origin:origin+scope,ready,fixture:()=>fixture(origin)});
    return;
  }
  // Explicit key-only setup must never start WebAuthn, even on capable devices.
  let previous;
  for(let i=0;i<2;i++){
    const context=await browser.newContext({locale:'zh-TW'}), tab=await context.newPage();
    await tab.addInitScript(()=>{
      window.webAuthnCalls=0;
      for(const method of ['create','get'])navigator.credentials[method]=async()=>{window.webAuthnCalls++;throw Error('unexpected WebAuthn');};
    });
    await tab.goto(origin+scope);await ready(tab);
    await tab.click('#create-vault');
    assert.equal(await tab.isChecked('#vault-key-only'),false);
    await tab.check('#vault-key-only');
    await tab.fill('#provider-url',origin+'/v1');
    await tab.fill('#provider-model','local');
    await tab.uncheck('#provider-auth');
    await tab.click('#provider-form button[type=submit]');
    await tab.waitForSelector('#new-recovery');
    const key=(await tab.textContent('#new-recovery')).trim();
    const raw=await tab.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1'));
    assert(key&&!raw.includes(key));
    const file=JSON.parse(raw);
    assert.equal(file.slots.length,1);
    assert(file.prf_salt&&file.slots[0].hkdf_salt);
    assert.notEqual(previous?.salt,file.prf_salt);
    assert.notEqual(previous?.wrap,file.slots[0].hkdf_salt);
    assert.notEqual(previous?.key,key);
    await tab.click('#close-recovery');await tab.waitForSelector('#prompt');
    assert.equal(await tab.evaluate(()=>window.webAuthnCalls),0);
    await tab.reload();await ready(tab);
    if(previous){
      await tab.fill('#key',previous.key);await tab.click('#recovery');
      await tab.waitForSelector('#auth [role=alert]');assert(!await tab.isVisible('#prompt'));
    }
    await tab.fill('#key',key);await tab.click('#recovery');await tab.waitForSelector('#prompt');
    assert.equal(await tab.evaluate(()=>window.webAuthnCalls),0);
    previous={salt:file.prf_salt,wrap:file.slots[0].hkdf_salt,key};
    await context.close();
  }
  console.log('PASS key-only registration, independent salts, wrong key, reload and unlock');
  if(process.env.KEY_ONLY_FIREFOX)return;
  // A: export a settings-including backup
  const ctx=await browser.newContext({locale:'zh-TW',acceptDownloads:true});
  await ctx.addInitScript(v=>{if(!sessionStorage.seeded){localStorage.setItem('wasm-agent/vault/v1',v);sessionStorage.seeded='1';}},fix.vault);
  const page=await ctx.newPage();page.on('pageerror',e=>console.error('pageerror A',e.message));
  await page.goto(origin+scope);await ready(page);
  await page.locator('#key').fill(fix.recovery);await page.locator('#recovery').click();await page.locator('#prompt').waitFor();
  await virtualAuth(ctx,page);
  await page.locator('#settings-toggle').click();
  await page.getByRole('tab',{name:'驗證'}).click();
  await page.locator('#add-passkey').click();
  await page.locator('#passkeys button').waitFor();
  const sourceId=await unlockWithPasskey(page);
  console.log('A source passkey unlock passed');
  const artifact=Buffer.from(Array.from({length:65539},(_,index)=>(index*29+7)%256));
  const artifactHash=createHash('sha256').update(artifact).digest('hex');
  await page.evaluate(async bytes=>{
    let directory=await navigator.storage.getDirectory();
    for(const part of ['wasm-agent','workspace'])directory=await directory.getDirectoryHandle(part,{create:true});
    async function write(dir,name,data){
      const file=await dir.getFileHandle(name,{create:true});
      const writer=await file.createWritable();
      await writer.write(data);
      await writer.close();
    }
    await write(directory,'test.txt','WORKSPACE SECRET');
    await write(await directory.getDirectoryHandle('artifacts',{create:true}),'checkpoint.bin',new Uint8Array(bytes));
  },[...artifact]);
  await page.locator('#settings-toggle').click();
  await page.getByRole('tab',{name:'應用程式'}).click();
  await page.getByRole('heading',{name:'儲存空間與備份'}).waitFor();
  await page.getByRole('button',{name:'匯出備份',exact:true}).click();
  await page.getByRole('button',{name:'建立加密備份'}).click();
  const key=await page.locator('.backup-dialog[open]').getByLabel('備份復原金鑰').inputValue({timeout:30000});
  const dl=page.waitForEvent('download');await page.getByRole('link',{name:'下載加密備份'}).click();
  const target='/tmp/wasm-agent-backup-e2e.json';await (await dl).saveAs(target);
  assert(!fs.readFileSync(target,'utf8').includes('WORKSPACE SECRET'));
  await ctx.close();console.log('A export ok, backup code len',key.length);

  // On an authenticator-free destination, the archive code is replaced too.
  const pure=await browser.newPage({locale:'zh-TW'});
  await pure.goto(origin+scope);await ready(pure);
  await pure.evaluate(()=>{navigator.credentials.create=()=>{throw Error('unexpected WebAuthn');};});
  await pure.getByRole('button',{name:'匯入備份',exact:true}).click();
  await pure.locator('input[type=file]').setInputFiles(target);
  await pure.getByLabel('備份復原金鑰').fill(key);
  await pure.getByRole('dialog').getByRole('button',{name:'匯入備份',exact:true}).click();
  await pure.click('#backup-key-only');
  const newKey=await pure.locator('.backup-dialog[open]').getByLabel('備份復原金鑰').inputValue();
  assert(newKey&&newKey!==key&&newKey!==fix.recovery);
  await pure.getByRole('button',{name:'完成，重新載入'}).click();await ready(pure);
  for(const wrong of [key,fix.recovery]){
    await pure.fill('#key',wrong);await pure.click('#recovery');
    await pure.waitForSelector('#auth [role=alert]');
    assert(!await pure.isVisible('#prompt'));
  }
  await pure.fill('#key',newKey);await pure.click('#recovery');await pure.waitForSelector('#prompt');
  assert.equal(await pure.evaluate(()=>JSON.parse(localStorage.getItem('wasm-agent/vault/v1')).slots.length),1);
  await pure.close();
  console.log('PASS key-only archive import replaces all original keys');
  // B: fresh import; binding failure must abort with zero writes
  const fresh=await browser.newContext({locale:'zh-TW'});const p=await fresh.newPage();p.on('pageerror',e=>console.error('pageerror B',e.message));
  await p.goto(origin+scope);await ready(p);
  await p.getByRole('button',{name:'匯入備份',exact:true}).click();
  await p.locator('input[type=file]').setInputFiles(target);
  await p.getByLabel('備份復原金鑰').fill(key);
  await p.getByRole('dialog').getByRole('button',{name:'匯入備份',exact:true}).click();
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).waitFor({timeout:15000});
  assert.equal(await p.getByRole('button',{name:/略過綁定/}).count(),0,'skip option must be gone');
  const before=await snapshot(p);
  await p.evaluate(()=>{
    const creds=navigator.credentials;
    const create=creds.create.bind(creds);
    creds.create=options=>{
      creds.create=create;
      return Promise.reject(new DOMException('Synthetic cancelled creation','NotAllowedError'));
    };
  });
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).click();
  const alert=p.locator('.backup-dialog [role=alert]');
  await alert.filter({hasText:'create: NotAllowedError'}).waitFor({timeout:15000});
  assert.deepEqual(await snapshot(p),before);
  const noPrf=await virtualAuth(fresh,p,false);
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).click();
  await alert.filter({hasText:'PRF is unsupported'}).waitFor({timeout:30000});
  const alertText=await alert.textContent();console.log('B bind failure alert:',alertText);
  assert.match(alertText,/綁定失敗/);assert.match(alertText,/匯入已中止/);assert.match(alertText,/未寫入任何資料/);
  const after=await snapshot(p);
  assert.deepEqual(after,before,'storage must be unchanged after binding failure');
  assert.equal(await p.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1')),null);
  console.log('B failure path ok: storage unchanged',JSON.stringify(after));

  // B2: with a PRF virtual authenticator the same stage binds and imports
  await removeAuth(noPrf);await virtualAuth(fresh,p,true);
  // Simulate a client that omits PRF metadata on create but returns it on get.
  await p.evaluate(()=>{
    const create=navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.create=async options=>{
      const credential=await create(options);
      Object.defineProperty(credential,'getClientExtensionResults',{value:()=>({})});
      return credential;
    };
  });
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).click();
  const newRecovery=await p.locator('.backup-dialog[open]').getByLabel('備份復原金鑰').inputValue({timeout:30000});
  assert(newRecovery&&newRecovery!==key);
  await p.getByRole('button',{name:'完成，重新載入'}).click();
  await p.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  // backup code must no longer unlock
  await p.locator('#key').fill(key);await p.locator('#recovery').click();
  await p.waitForTimeout(1500);
  assert.equal(await p.locator('#prompt').isVisible().catch(()=>false),false,'backup code must not unlock decoupled copy');
  await p.locator('#key').fill(newRecovery);await p.locator('#recovery').click();await p.locator('#prompt').waitFor({timeout:15000});
  const text=await p.evaluate(async()=>{let d=await navigator.storage.getDirectory();for(const part of['wasm-agent','workspace'])d=await d.getDirectoryHandle(part);return(await(await d.getFileHandle('test.txt')).getFile()).text();});
  assert.equal(text,'WORKSPACE SECRET');
  const restoredArtifact=await p.evaluate(async()=>{
    let directory=await navigator.storage.getDirectory();
    for(const part of ['wasm-agent','workspace','artifacts'])directory=await directory.getDirectoryHandle(part);
    const file=await (await directory.getFileHandle('checkpoint.bin')).getFile();
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()));
    return {size:file.size,hash:Array.from(hash,byte=>byte.toString(16).padStart(2,'0')).join('')};
  });
  assert.deepEqual(restoredArtifact,{size:artifact.length,hash:artifactHash});
  const destinationId=await unlockWithPasskey(p);
  assert.notDeepEqual(destinationId,sourceId,'restored vault must only request a new credential');
  console.log('B destination passkey unlock passed with distinct credential');
  await p.locator('#settings-toggle').click();await p.getByRole('tab',{name:'驗證'}).click();
  await p.waitForTimeout(500);
  assert.equal(await p.getByRole('button',{name:'綁定此裝置 Passkey 並解離'}).count(),0,'decoupled copy must not offer decoupling');
  await fresh.close();console.log('B success path ok: bound, backup code rejected, new recovery unlocks, workspace intact');

  // C: coupled copy (backup slot retained) -> settings one-click decoupling
  const fix2=fixture(origin,['--backup-slot']);assert(fix2.backupCode);
  const ctx2=await browser.newContext({locale:'zh-TW'});const q=await ctx2.newPage();q.on('pageerror',e=>console.error('pageerror C',e.message));
  q.on('dialog',d=>d.accept());
  await ctx2.addInitScript(v=>{if(!sessionStorage.seeded){localStorage.setItem('wasm-agent/vault/v1',v);sessionStorage.seeded='1';}},fix2.vault);
  await q.goto(origin+scope);await ready(q);
  await q.locator('#key').fill(fix2.backupCode);await q.locator('#recovery').click();await q.locator('#prompt').waitFor({timeout:15000});
  await q.locator('#settings-toggle').click();await q.getByRole('tab',{name:'驗證'}).click();
  await q.getByRole('heading',{name:'備份副本尚未解離'}).waitFor({timeout:10000});
  // failure first: no authenticator yet -> error, vault bytes unchanged
  const vaultBefore=await q.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1'));
  const noPrf2=await virtualAuth(ctx2,q,false);
  await q.getByRole('button',{name:'綁定此裝置 Passkey 並解離'}).click();
  await q.waitForTimeout(4000);
  assert.equal(await q.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1')),vaultBefore,'failed decoupling must not write');
  console.log('C decouple failure ok: vault unchanged');
  await removeAuth(noPrf2);await virtualAuth(ctx2,q,true);
  await q.getByRole('button',{name:'綁定此裝置 Passkey 並解離'}).click();
  await q.locator('#new-recovery').waitFor({state:'visible',timeout:30000});
  const freshRecovery=(await q.locator('#new-recovery').textContent()).trim();
  assert(freshRecovery&&freshRecovery!==fix2.backupCode&&freshRecovery!==fix2.recovery);
  await q.locator('#close-recovery').click();
  await q.waitForTimeout(500);
  assert.equal(await q.getByRole('button',{name:'綁定此裝置 Passkey 並解離'}).count(),0,'decoupling offer must disappear');
  await q.reload();await q.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');
  await q.locator('#key').fill(fix2.backupCode);await q.locator('#recovery').click();await q.waitForTimeout(1500);
  assert.equal(await q.locator('#prompt').isVisible().catch(()=>false),false,'backup code must stop working after decoupling');
  await q.locator('#key').fill(freshRecovery);await q.locator('#recovery').click();await q.locator('#prompt').waitFor({timeout:15000});
  await ctx2.close();console.log('C success path ok: decoupled in settings, backup code rejected, fresh recovery unlocks');
  console.log('ALL BACKUP E2E PASSED');
 }finally{await browser?.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
