// Backup import binding: failure aborts with zero writes, success decouples;
// settings one-click decoupling for copies still carrying the backup slot.
// Needs a localhost origin (passkey RP id) and CDP virtual authenticators.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http'),cp=require('node:child_process');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const dist=path.resolve(process.env.EDITOR_DIST||'app/dist'),scope='/local/wasm-agent/';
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
const ready=async page=>{for(let i=0;i<5;i++){try{await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');await page.evaluate(()=>navigator.serviceWorker.ready);await page.waitForFunction(()=>document.documentElement.dataset.clientReady==='true');return;}catch(e){await page.waitForTimeout(500);}}throw Error('page not ready');};
const snapshot=page=>page.evaluate(async()=>{
 const ls={};for(const k of Object.keys(localStorage).sort())ls[k]=localStorage.getItem(k);
 const opfs=[];const walk=async(d,base)=>{for await(const[name,e]of d.entries()){opfs.push(base+name+(e.kind==='directory'?'/':''));if(e.kind==='directory')await walk(e,base+name+'/');}};
 await walk(await navigator.storage.getDirectory(),'');
 const dbs=indexedDB.databases?(await indexedDB.databases()).map(d=>d.name).sort():[];
 return {ls,opfs:opfs.sort(),dbs};
});
(async()=>{let browser;await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://localhost:'+server.address().port;
 const fix=fixture(origin);
 try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  // A: export a settings-including backup
  const ctx=await browser.newContext({acceptDownloads:true});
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
  await page.evaluate(async()=>{let d=await navigator.storage.getDirectory();for(const part of['wasm-agent','workspace'])d=await d.getDirectoryHandle(part,{create:true});const h=await d.getFileHandle('test.txt',{create:true}),w=await h.createWritable();await w.write('WORKSPACE SECRET');await w.close();});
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

  // B: fresh import; binding failure must abort with zero writes
  const fresh=await browser.newContext();const p=await fresh.newPage();p.on('pageerror',e=>console.error('pageerror B',e.message));
  await p.goto(origin+scope);await ready(p);
  await p.getByRole('button',{name:'匯入備份',exact:true}).click();
  await p.locator('input[type=file]').setInputFiles(target);
  await p.getByLabel('備份復原金鑰').fill(key);
  await p.getByRole('dialog').getByRole('button',{name:'匯入備份',exact:true}).click();
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).waitFor({timeout:15000});
  assert.equal(await p.getByRole('button',{name:/略過綁定/}).count(),0,'skip option must be gone');
  const before=await snapshot(p);
  const noPrf=await virtualAuth(fresh,p,false);
  await p.getByRole('button',{name:'綁定此裝置的 Passkey 並匯入'}).click();
  const alert=p.locator('.backup-dialog [role=alert]');
  await alert.waitFor({timeout:30000});
  const alertText=await alert.textContent();console.log('B bind failure alert:',alertText);
  assert.match(alertText,/綁定失敗/);assert.match(alertText,/匯入已中止/);assert.match(alertText,/未寫入任何資料/);
  const after=await snapshot(p);
  assert.deepEqual(after,before,'storage must be unchanged after binding failure');
  assert.equal(await p.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1')),null);
  console.log('B failure path ok: storage unchanged',JSON.stringify(after));

  // B2: with a PRF virtual authenticator the same stage binds and imports
  await removeAuth(noPrf);await virtualAuth(fresh,p,true);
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
  const destinationId=await unlockWithPasskey(p);
  assert.notDeepEqual(destinationId,sourceId,'restored vault must only request a new credential');
  console.log('B destination passkey unlock passed with distinct credential');
  await p.locator('#settings-toggle').click();await p.getByRole('tab',{name:'驗證'}).click();
  await p.waitForTimeout(500);
  assert.equal(await p.getByRole('button',{name:'綁定此裝置 Passkey 並解離'}).count(),0,'decoupled copy must not offer decoupling');
  await fresh.close();console.log('B success path ok: bound, backup code rejected, new recovery unlocks, workspace intact');

  // C: coupled copy (backup slot retained) -> settings one-click decoupling
  const fix2=fixture(origin,['--backup-slot']);assert(fix2.backupCode);
  const ctx2=await browser.newContext();const q=await ctx2.newPage();q.on('pageerror',e=>console.error('pageerror C',e.message));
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
