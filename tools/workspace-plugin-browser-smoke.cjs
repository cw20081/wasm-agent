const assert=require('node:assert/strict');
const fs=require('node:fs');
const paths=require('node:path');
const http=require('node:http');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {tmpdir}=require('node:os');
const {zipSync}=require('../app/node_modules/fflate');
const esbuild=require('../app/node_modules/esbuild');
const {serviceWorkerFixture}=require('./service-worker-fixture.cjs');
let webGatewayWorker='';
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const sql=process.env.SQLJS_DIST;
const guestHttp=process.env.GUEST_HTTP === '1';
const guestHttps=process.env.GUEST_HTTPS === '1';
function guestDialog(dialog, allowed) {
  const match = /^Allow (?:agent connection|.+ to connect) to (\S+) \(([^)]+)\)\?/.exec(dialog.message());
  return match && allowed.includes(match[1]) ? dialog.accept() : dialog.dismiss();
}
const tailscale=process.env.TAILSCALE_ASSETS_DIR;
const tailscaleExample=process.env.TAILSCALE_EXAMPLE_INSTALL === '1';
const tailscaleExampleOrigin=process.env.TAILSCALE_EXAMPLE_ORIGIN;
if(!sql && !guestHttp && !guestHttps && !tailscale && !process.env.TAILSCALE_STANDALONE_ARCHIVE && !tailscaleExample)throw Error('Set SQLJS_DIST to the official sql.js distribution directory');
const compiled=paths.resolve('app/generated');
const files=new Map();
const add=(dest,src)=>files.set(dest,fs.readFileSync(src));
for(const name of ['index.html','panel.js'])add(name,'tools/tests/sqljs-ui/'+name);
if(sql)for(const name of ['sql-wasm.js','sql-wasm.wasm'])add(name,paths.join(sql,name));
for(const name of ['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js'])
  add('bridge/'+name,'app/js/'+name);
for(const name of ['browser-ui.js','browser-ui.core.wasm'])
  add('bridge/'+name,'app/runtime/ui-plugin/'+name);
files.set('index.html',Buffer.from(files.get('index.html').toString().replace('</body>',
  '<link rel="stylesheet" href="./panel.css"><script type="module" src="./bridge/javascript-plugin-start.js" data-wasm-agent-javascript data-config="./bridge/config.json"></script></body>')));
files.set('panel.css',Buffer.from('h1 { color: rgb(10, 20, 30); }'));
files.set('compute.js',Buffer.from("self.onmessage=()=>postMessage(42);"));
files.set('compute-module.js',Buffer.from("self.onmessage=e=>postMessage(e.data+1);"));
files.set('panel.js',Buffer.concat([files.get('panel.js'),Buffer.from(`
  const worker = new Worker('./compute.js');
  worker.onmessage = event => {document.querySelector('h1').dataset.worker=event.data; worker.terminate();};
  worker.onerror = event => {console.error('Workspace worker: '+event.message); document.querySelector('h1').dataset.worker='error';};
  worker.postMessage(null);
  const moduleWorker = new Worker('./compute-module.js',{type:'module'});
  moduleWorker.onmessage = event => {document.querySelector('h1').dataset.moduleWorker=event.data; moduleWorker.terminate();};
  moduleWorker.postMessage(41);
`)]));
files.set('bridge/config.json',Buffer.from(JSON.stringify({name:'SQLite',version:'1.0.0',
  methods:{js_read:{kind:'text',selector:'#result',arguments:[]}}})));
const archiveBytes=zipSync(Object.fromEntries([...files].map(([name,bytes])=>['package/'+name,new Uint8Array(bytes)])));
const archiveHash=createHash('sha256').update(archiveBytes).digest('hex');
const manifest={manifestVersion:2,id:'workspace_sql',name:'SQLite',version:'1.0.0',
  componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',bridge:'javascript',view:'index.html',
  tools:[{name:'js_read',description:'Read query output',inputSchema:{type:'object'},outputSchema:{type:'string'}}]};
const terminal=JSON.parse(fs.readFileSync('examples/unkernel-workspace/source-manifest.json','utf8'));
const upstream=process.env.UNKERNEL_WEB_DIR;
const fixture=esbuild.buildSync({stdin:{resolveDir:paths.resolve('app/src-web'),loader:'jsx',contents:`
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {MantineProvider} from '@mantine/core';
  import {installPackage,installPackageSource,changePackage,packages,bindToolHost,updateWorkspaceManifest,setPackageSandbox} from './tool-registry.js';
  import {awaitToolPort} from './tool-rpc.js';
  import {ToolPanel} from './tool-panel.jsx';
  import {ToolPackages} from './tool-packages.jsx';
  bindToolHost(async ({pkg,tool},args,signal)=>(await awaitToolPort(pkg,signal))(tool.name,args,signal));
  const root=createRoot(document.getElementById('root')), states={}, launch={};
  const client={pluginState:id=>states[id] || '{}',savePluginState:(id,value)=>{states[id]=value;},
    pluginLaunch:id=>JSON.stringify(launch[id] || {}),resolvePluginLaunch:(_id,value)=>value};
  globalThis.harness={states,bindToolHost,packages,changePackage,installPackageSource,updateWorkspaceManifest,setPackageSandbox,async installFile(source){
    const pkg=await installPackage({file:new File([source],'manifest.json',{type:'application/json'})});
    this.open(pkg.id);return pkg;
  },installManifestFile(source){
    return installPackage({file:new File([source],'manifest.json',{type:'application/json'})});
  },showPluginSettings(){
    root.render(<MantineProvider><ToolPackages tr={value=>value} rows={packages()} client={client}/></MantineProvider>);
  },call(name,args,revision,activeFolder){
    return wasmAgentUiTools(JSON.stringify({action:'call',name,arguments:args,revision}),AbortSignal.timeout(60000),activeFolder).then(JSON.parse);
  },open(id,visible,generation,settings){
    const selected=packages().find(pkg=>pkg.id===id);
    if(settings)launch[id]=settings;
    root.render(<MantineProvider><ToolPanel key={id} client={client} tr={value=>value} locale="en" workspace="test" selected={selected} visible={visible} generation={generation} packages={[selected]} onClose={()=>root.render(null)} /></MantineProvider>);
  },close(){root.render(null);}};
`},bundle:true,format:'iife',write:false}).outputFiles[0].contents;
const mime={html:'text/html',js:'text/javascript',json:'application/json',wasm:'application/wasm',css:'text/css'};
const network=[];
const upgradedSockets=new Set();
function guestRepository() {
  const directory=fs.mkdtempSync(paths.join(tmpdir(),'wasm-agent-guest-apt-'));
  try {
    fs.mkdirSync(paths.join(directory,'package','DEBIAN'),{recursive:true});
    fs.mkdirSync(paths.join(directory,'package','usr','share','wasm-agent-smoke'),{recursive:true});
    fs.writeFileSync(paths.join(directory,'package','DEBIAN','control'),
      'Package: wasm-agent-smoke\nVersion: 1.0\nArchitecture: all\nMaintainer: Test <test@example.invalid>\nDescription: Guest HTTP fixture\n');
    fs.writeFileSync(paths.join(directory,'package','usr','share','wasm-agent-smoke','result'),'GUEST_HTTP_OK\n');
    const name='wasm-agent-smoke_1.0_all.deb';
    execFileSync('dpkg-deb',['--build','package',name],{cwd:directory});
    const pkg=fs.readFileSync(paths.join(directory,name));
    return new Map([
      ['/'+name,pkg],
      ['/Packages',Buffer.from('Package: wasm-agent-smoke\nVersion: 1.0\nArchitecture: all\nDescription: Guest HTTP fixture\n'+
        'Filename: ./'+name+'\nSize: '+pkg.length+'\nSHA256: '+createHash('sha256').update(pkg).digest('hex')+'\n\n')],
    ]);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
}
const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname.slice(1);
  network.push(path);
  if(/^guest-tls\/(guest-tls\.mjs|pkg-web\/guest_tls(_bg\.wasm|\.js))$/.test(path))return res.end(fs.readFileSync(paths.join('examples/unkernel-workspace',path)));
  if(path==='service-worker.js' && webGatewayWorker){res.setHeader('Content-Type','text/javascript');return res.end(webGatewayWorker);}
  if(path==='tailnet-demo'){res.setHeader('Set-Cookie','demo=ok; Path=/; HttpOnly');res.setHeader('Content-Type','text/html');return res.end(`<html><head><script src="/tailnet-app.js"></script></head><body><button id="run" onclick="fetch('/tailnet-api').then(r=>r.text()).then(t=>document.querySelector('#result').textContent=t)">Run</button><div id="result"></div><button id="ws-run" onclick="let w=new WebSocket('ws://'+location.host+'/socket');w.onopen=()=>w.send('PAGE_WS_OK');w.onmessage=e=>document.querySelector('#ws-result').textContent=e.data">WS</button><div id="ws-result"></div></body></html>`);}
  if(path==='tailnet-app.js'){res.setHeader('Content-Type','text/javascript');return res.end('window.loadedFromTailnet=true');}
  if(path==='tailnet-api'){res.setHeader('Content-Type','text/plain');return res.end(req.headers.cookie==='demo=ok'?'TAILNET_PAGE_OK':'COOKIE_MISSING');}
  res.setHeader('Content-Type',mime[path.split('.').at(-1)] || 'text/html');
  if (!process.env.NO_CROSS_ORIGIN_ISOLATION) {
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  }
  if (upstream && path.startsWith('official/') && (process.env.SOURCE_LOCAL || terminal.workspaceAssets.some(entry=>entry.path===path.slice(9))))
    return res.end(fs.readFileSync(paths.join(upstream,path.slice(9))));
  if(path==='plugin-frame.html')return res.end(fs.readFileSync(paths.join(compiled,path)));
  if(path==='fixture.js')return res.end(fixture);
  if(path==='chatgpt-plan.js' || path==='network-policy.js')
    return res.end(fs.readFileSync('app/js/'+path));
  if(path==='pwa/network-policy.js')return res.end(fs.readFileSync('app/'+path));
  if (['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js','canvas-plugin.js'].includes(path))
    return res.end(fs.readFileSync('app/js/'+path));
  if (['runtime/ui-plugin/browser-ui.js','runtime/ui-plugin/browser-ui.core.wasm'].includes(path))
    return res.end(fs.readFileSync('app/'+path));
  if(path==='download/manifest.json')return res.end(JSON.stringify({...manifest,id:'download_sql',workspaceAssets:[...files].map(([path,bytes])=>({path,url:path,sha256:createHash('sha256').update(bytes).digest('hex')}))}));
  if(path==='download/archive-manifest.json')return res.end(JSON.stringify({...manifest,id:'archive_sql',workspaceArchives:[{url:'package.zip',format:'zip',sha256:archiveHash,stripPrefix:'package/'}]}));
  if(path==='download/package.zip'){res.setHeader('Content-Type','application/zip');return res.end(archiveBytes);}
  if(tailscaleExample && /^examples\/tailscale\/(?:manifest\.json|tailscale\.html|tailscale-websocket\.js|tailscale-bridge\.tgz)$/.test(path))
    return res.end(fs.readFileSync(path));
  if(path==='official-tsconnect.tgz' && process.env.TAILSCALE_STANDALONE_ARCHIVE)
    return res.end(fs.readFileSync(process.env.TAILSCALE_STANDALONE_ARCHIVE));
  if(path==='official-sdk.tgz' && process.env.UNKERNEL_SDK_ARCHIVE)
    return res.end(fs.readFileSync(process.env.UNKERNEL_SDK_ARCHIVE));
  if(path==='official-smp.wasm.gz' && process.env.UNKERNEL_WEB_DIR)
    return res.end(fs.readFileSync(paths.join(process.env.UNKERNEL_WEB_DIR,'unkernel-smp.wasm.gz')));
  if(path==='xterm.tgz' && process.env.XTERM_ARCHIVE)return res.end(fs.readFileSync(process.env.XTERM_ARCHIVE));
  if(path==='xterm-fit.tgz' && process.env.XTERM_FIT_ARCHIVE)return res.end(fs.readFileSync(process.env.XTERM_FIT_ARCHIVE));
  if(/^official-(alpine|debian)\.erofs$/.test(path) && process.env.UNKERNEL_WEB_DIR)
    return res.end(fs.readFileSync(paths.join(process.env.UNKERNEL_WEB_DIR,path.replace('official-',''))));
  if(path==='download/bad.json')return res.end(JSON.stringify({...manifest,id:'bad_sql',
    workspaceAssets:[{path:'index.html',url:'index.html',sha256:'0'.repeat(64)}]}));
  if(path==='download/missing.json')return res.end(JSON.stringify({...manifest,id:'missing_sql',
    workspaceAssets:[{path:'assets/missing.js',url:'missing.js',sha256:'0'.repeat(64)}]}));
  if(path.startsWith('download/') && files.has(path.slice(9)))return res.end(files.get(path.slice(9)));
  if(path){res.statusCode=404;return res.end();}
  const policy=fs.readFileSync('app/index.html','utf8').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  res.setHeader('Content-Security-Policy',policy);
  res.end('<!doctype html><div id="root"></div><script src="/chatgpt-plan.js"></script><script src="/network-policy.js"></script><script src="/fixture.js"></script>');
});
if(process.env.TAILSCALE_EXIT_E2E === '1') server.on('upgrade',(request,socket)=>{
  upgradedSockets.add(socket);
  socket.on('close',()=>upgradedSockets.delete(socket));
  const accept=createHash('sha1').update(request.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  let pending=Buffer.alloc(0);
  socket.on('data',data=>{
    pending=Buffer.concat([pending,data]);
    while(pending.length>=6){
      const length=pending[1]&127;
      if(length>=126 || pending.length<6+length)return;
      const opcode=pending[0]&15,mask=pending.subarray(2,6),body=Buffer.from(pending.subarray(6,6+length));
      pending=pending.subarray(6+length);
      for(let i=0;i<length;i++)body[i]^=mask[i%4];
      socket.write(Buffer.concat([Buffer.from([128|opcode,length]),body]));
      if(opcode===8)socket.end();
    }
  });
});
(async()=>{
  if(process.env.TAILSCALE_EXIT_E2E === '1') webGatewayWorker=await serviceWorkerFixture({version:'plugin-web-e2e',assets:[],stub:true});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const artifacts=process.env.REAL_EXTENSION ? http.createServer(server.listeners('request')[0]) : null;
  if(artifacts)await new Promise(resolve=>artifacts.listen(0,'127.0.0.1',resolve));
  let browser,context;
  try {
    if(artifacts) {
      const extension=paths.resolve(process.env.COMPANION_DIR || 'extension');
      context=await chromium.launchPersistentContext('',{channel:'chromium',ignoreDefaultArgs:['--disable-extensions'],executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox',...(process.env.TEST_SELF_SIGNED_DERP ? ['--ignore-certificate-errors'] : []),`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
    } else browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox']});
    if (artifacts) {
      // The disposable profile must trust only this run's application origin.
      const worker = context.serviceWorkers().find(item => item.url().startsWith('chrome-extension:'))
        ?? await context.waitForEvent('serviceworker', {predicate: item => item.url().startsWith('chrome-extension:')});
      const options=await context.newPage();
      await options.goto(new URL('/options.html',worker.url()).href);
      await options.evaluate(origin => chrome.storage.local.set({appOrigins:[origin]}),
        'http://127.0.0.1:' + server.address().port);
      await options.close();
    }
    const page=await (context || browser).newPage();
    page.on('requestfailed',r=>console.error('REQUEST FAILED',r.url(),r.failure()?.errorText));
    const openedWebSockets=[];
    page.on('websocket',socket=>openedWebSockets.push(socket.url()));
    if(tailscaleExampleOrigin) page.on('response',response=>{
      const url=new URL(response.url());
      if(url.origin===new URL(tailscaleExampleOrigin).origin && response.ok()) network.push(url.pathname.slice(1));
    });
    page.on('console',event=>{
      if(event.type()==='error' || (process.env.TAILSCALE_EXIT_E2E === '1' && /\[(?:state|init|netmap|exit node|startup-error)\]/.test(event.text())))
        console.error(event.text().replace(/https:\/\/login\.tailscale\.com\/\S+/g,'[Tailscale login URL]'));
    });
    page.on('pageerror',error=>console.error(error));
    await page.goto('http://127.0.0.1:'+server.address().port);
    if(process.env.TAILSCALE_EXIT_E2E === '1') await page.evaluate(async()=>{await navigator.serviceWorker.register('/service-worker.js');await navigator.serviceWorker.ready;if(!navigator.serviceWorker.controller)await new Promise(resolve=>navigator.serviceWorker.addEventListener('controllerchange',resolve,{once:true}));});
    const catalog=await page.evaluate(()=>harness.call('wasm_ui_plugin__catalog',{},'builtin:plugin-management:1'));
    assert(Array.isArray(catalog.installed)); assert(!catalog.bundled?.some(row=>row.id==='unkernel'));
    if (tailscaleExample) {
      if(artifacts) {
        const companion=await page.evaluate(async()=>JSON.parse(await wasmAgentPlan('auto','probe','{}')));
        await page.evaluate(value=>{globalThis.wasmAgentCompanions={extension:value.http,extensionGuestHttp:value.guestHttp};},companion);
      }
      if(tailscaleExampleOrigin) page.once('dialog',dialog=>dialog.accept());
      await page.evaluate(()=>harness.showPluginSettings());
      await page.getByLabel('ui.tools.manifest_url',{exact:true}).fill(new URL('/examples/tailscale/manifest.json',tailscaleExampleOrigin || page.url()).href);
      await page.evaluate(()=>{globalThis.installProgressSeen=[];new MutationObserver(()=>{for(const n of document.querySelectorAll('[role=status]')) if(n.textContent.includes('ui.tools.progress.'))globalThis.installProgressSeen.push(n.textContent)}).observe(document.body,{subtree:true,childList:true,characterData:true});});
      await page.getByRole('button',{name:'ui.tools.install',exact:true}).click({timeout:10000});
      const outcome=await page.waitForFunction(()=>harness.packages().some(row=>row.version==='0.1.0-bridge') ||
        document.querySelector('[role="alert"]')?.textContent,null,{timeout:25000});
      assert.equal(await outcome.jsonValue(),true);
      let pkg=await page.evaluate(()=>harness.packages().find(row=>row.version==='0.1.0-bridge'));
      assert.equal(pkg.tools.filter(tool=>tool.name.startsWith('js_ts_ws_')).length,4);
      assert((await page.evaluate(()=>globalThis.installProgressSeen)).some(s=>s.includes('ui.tools.progress.download')), 'Installation progress was not displayed');
      console.log('PASS: package installation displays download progress');
      const exitE2E=process.env.TAILSCALE_EXIT_E2E === '1';
      const allowedSocket=exitE2E ? new URL(process.env.TAILSCALE_TEST_CONTROL).origin.replace(/^http/,'ws') : 'wss://controlplane.tailscale.com';
      page.on('dialog',dialog=>(dialog.message().endsWith(allowedSocket+'?') ||
        exitE2E && dialog.message().endsWith(new URL(process.env.TAILSCALE_TEST_CONTROL).origin+'?')) ? dialog.accept() : dialog.dismiss());
      const settings=exitE2E ? {controlURL:process.env.TAILSCALE_TEST_CONTROL,authKey:process.env.TAILSCALE_TEST_AUTH_KEY,hostname:'exit-e2e',nativeNetworkOrigins:[allowedSocket]} : undefined;
      if(exitE2E) pkg=await page.evaluate(id=>{harness.setPackageSandbox(id,false);return harness.packages().find(row=>row.id===id);},pkg.id);
      await page.evaluate(({id,settings})=>harness.open(id,true,undefined,settings),{id:pkg.id,settings});
      const wrapper=await (await page.waitForSelector('iframe[title="Tailscale (DERP)"]')).contentFrame();
      const frame=exitE2E?wrapper:await (await wrapper.waitForSelector('iframe[data-plugin-guest]')).contentFrame();
      assert(frame);
      let logs='';
      for (const deadline=Date.now()+20000;Date.now()<deadline;) {
        logs=await frame.evaluate(()=>document.querySelector('#log')?.textContent || '');
        if (/tsconnect initialized|startup-error/.test(logs)) break;
        await new Promise(resolve=>setTimeout(resolve,200));
      }
      assert.match(logs,/official Tailscale tsconnect initialized/);
      const status=await page.evaluate(pkg=>harness.call('wasm_ui_'+pkg.id+'__js_ts_status',{},pkg.revision),pkg);
      assert.equal(typeof status.state,'string');
      if(exitE2E) {
        for(const deadline=Date.now()+90000;Date.now()<deadline;) {
          const current=await page.evaluate(pkg=>harness.call('wasm_ui_'+pkg.id+'__js_ts_status',{},pkg.revision),pkg);
          if(current.state==='Running') break;
          await new Promise(resolve=>setTimeout(resolve,500));
        }
        const current=await page.evaluate(pkg=>harness.call('wasm_ui_'+pkg.id+'__js_ts_status',{},pkg.revision),pkg);
        assert.equal(current.state,'Running',JSON.stringify(current));
        await frame.locator('#exit-node').fill(process.env.TAILSCALE_EXIT_IP);
        await frame.locator('#btn-exit').click();
        await frame.locator('#exit-status').getByText(process.env.TAILSCALE_EXIT_IP).waitFor({timeout:15000});
        let result;
        for(let n=0;n<20;n++) {
          result=await page.evaluate(pkg=>harness.call('wasm_ui_'+pkg.id+'__js_ts_fetch',{url:'https://google.com'},pkg.revision),pkg);
          if(result.status===200 || result.status===301 || result.status===302) break;
          await new Promise(resolve=>setTimeout(resolve,1000));
        }
        assert(result.status===200 || result.status===301 || result.status===302,JSON.stringify(result));
        console.log('PASS: installed Tailscale plugin resolves google.com and reaches HTTPS through native exit node');
        const call=(name,args)=>page.evaluate(({name,args,pkg})=>harness.call('wasm_ui_'+pkg.id+'__js_ts_'+name,args,pkg.revision),{name,args,pkg});
        const websocket=await call('ws_open',{url:`ws://${process.env.TAILSCALE_EXIT_IP}:${server.address().port}/socket`,protocols:[]});
        await call('ws_send',{id:websocket.id,text:'DERP_WEBSOCKET_OK',bodyBase64:'',type:'text'});
        assert.equal((await call('ws_read',{id:websocket.id})).text,'DERP_WEBSOCKET_OK');
        await call('ws_close',{id:websocket.id});
        assert(openedWebSockets.some(url=>new URL(url).pathname==='/derp'), 'DERP WebSocket was not opened');
        console.log('PASS: installed Tailscale plugin exchanges WebSocket messages with native node through DERP');
        await frame.locator('#web-url').fill(`http://${process.env.TAILSCALE_EXIT_IP}:${server.address().port}/tailnet-demo`);
        await frame.locator('#btn-web').click();
        console.log('web iframe src',await frame.locator('#web-view').getAttribute('src'));
        const embedded=frame.frameLocator('#web-view');
        try { await embedded.locator('#run').click({timeout:8000}); } catch(e) { console.error('web status:',await frame.locator('#web-status').textContent(), 'frames:',page.frames().map(f=>f.url())); throw e; }
        await embedded.locator('#result').getByText('TAILNET_PAGE_OK').waitFor({timeout:25000});
        assert.equal(await embedded.locator('body').evaluate(()=>window.loadedFromTailnet),true);
        await embedded.locator('#ws-run').click();
        await embedded.locator('#ws-result').getByText('PAGE_WS_OK').waitFor({timeout:15000});
        console.log('PASS: installed Tailscale plugin renders an interactive web page and its assets through the native node');
      }
      for (const file of ['manifest.json','tailscale.html','tailscale-websocket.js','tailscale-bridge.tgz'])
        assert(network.includes('examples/tailscale/'+file),'Missing download: '+file);
      console.log('PASS: Tailscale manifest URL installed, real WASM initialized, and status RPC called');
      return;
    }
    const install=async (folder,files,manifest)=>page.evaluate(async ({folder,files})=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace',folder])dir=await dir.getDirectoryHandle(part,{create:true});
      for(const [path,base64] of files) {
        let target=dir;
        const parts=path.split('/');
        for(const part of parts.slice(0,-1))target=await target.getDirectoryHandle(part,{create:true});
        const file=await target.getFileHandle(parts.at(-1),{create:true});
        const writer=await file.createWritable();
        await writer.write(Uint8Array.from(atob(base64),value=>value.charCodeAt(0)));
        await writer.close();
      }
      const pkg=await harness.call('wasm_ui_plugin__install',{source:'/workspace/'+folder+'/manifest.json'},'builtin:plugin-management:1');
      harness.open(pkg.id);
      return harness.packages().find(row=>row.id===pkg.id);
    },{folder,files:[...files,['manifest.json',Buffer.from(JSON.stringify(manifest))]].map(([path,bytes])=>[path,bytes.toString('base64')])});
    if(process.env.TAILSCALE_STANDALONE_ARCHIVE) {
      if (artifacts) {
        const companion=await page.evaluate(async()=>JSON.parse(await wasmAgentPlan('auto','probe','{}')));
        await page.evaluate(value=>{globalThis.wasmAgentCompanions={extension:value.http,extensionGuestHttp:value.guestHttp};},companion);
      }
      const source=JSON.parse(fs.readFileSync(process.env.TAILSCALE_STANDALONE_MANIFEST || 'examples/tailscale/manifest.json','utf8'));
      source.workspaceArchives[0].url=new URL('/official-tsconnect.tgz',page.url()).href;
      source.workspaceLaunchDefaults.controlURL=process.env.TAILSCALE_TEST_CONTROL;
      source.workspaceLaunchDefaults.authKey=process.env.TAILSCALE_TEST_AUTH_KEY;
      source.workspaceLaunchDefaults.nativeNetworkOrigins=[process.env.TAILSCALE_DERP_ORIGIN];
      const allowed=new Set([process.env.TAILSCALE_DERP_ORIGIN,process.env.TAILSCALE_TEST_CONTROL]);
      page.on('dialog',dialog=>[...allowed].some(origin=>dialog.message().endsWith(origin+'?'))?dialog.accept():dialog.dismiss());
      console.log('Standalone: installing official package');
      const pkg=await page.evaluate(source=>harness.installManifestFile(JSON.stringify(source)),source);
      console.log('Standalone: package installed, opening panel');
      await page.evaluate(id=>harness.open(id,true),pkg.id);
      const call=(name,args)=>page.evaluate(({name,args,pkg})=>harness.call('wasm_ui_'+pkg.id+'__js_ts_'+name,args,pkg.revision),{name,args,pkg});
      let status;
      for(const until=Date.now()+90000;Date.now()<until;) {
        status=await call('status',{});

        if(status.state==='Running')break;
        if(status.lastError) console.log('tsconnect status:',status.state,status.lastError);
        await new Promise(resolve=>setTimeout(resolve,500));
      }
      assert.equal(status.state,'Running',JSON.stringify(status));
      if (process.env.TAILSCALE_TEST_MAGICDNS) {
        const frame=page.frameLocator('.workspace-editor-panel iframe').frameLocator('iframe[data-plugin-guest]');
        assert(frame, 'plugin frame is present');
        await frame.locator('#peers button').filter({hasText:'e2e-native'}).first().click({timeout:15000});
        assert.match(await frame.locator('#fetch-url').inputValue(), /^http:\/\/e2e-native\.example\.com\//);
        console.log('PASS: selecting a peer fills its MagicDNS URL');
      }
      const peer=await call('fetch',{url:process.env.TAILSCALE_PEER_URL});
      assert.equal(peer.status,200,JSON.stringify(peer));
      assert.equal(peer.body,'TAILNET_PEER_OK');
      if(process.env.TAILSCALE_STANDALONE_MANIFEST) {
        const largeBody=Buffer.alloc(512*1024); for(let i=0;i<largeBody.length;i++) largeBody[i]=i%256;
        const encoded=largeBody.toString('base64');
        const result=await call('request',{url:process.env.TAILSCALE_PEER_URL,method:'POST',headers:[['x-test','bridge']],bodyBase64:encoded});
        assert.equal(result.status,201,JSON.stringify(result));
        assert.equal(result.bodyBase64,encoded);
        assert(result.headers.some(([name,value])=>name.toLowerCase()==='x-test-request' && value==='bridge'));
        console.log('PASS: installed bridge plugin POST headers and binary body');
        const httpStream=await call('http_open',{url:process.env.TAILSCALE_PEER_URL,method:'POST',headers:[['x-test','bridge']],bodyBase64:encoded});
        assert.equal(httpStream.status,201);
        const chunks=[];
        for (;;) { const part=await call('http_read',{id:httpStream.id}); if(part.eof) break; chunks.push(Buffer.from(part.bodyBase64,'base64')); }
        assert.deepEqual(Buffer.concat(chunks),largeBody);
        console.log('PASS: installed bridge plugin streamed HTTP response');
        const address=new URL(process.env.TAILSCALE_PEER_URL);
        const stream=await call('tcp_open',{address:address.hostname+':'+address.port,tls:false});
        const request=Buffer.from('GET / HTTP/1.0\r\nHost: '+address.hostname+'\r\n\r\n').toString('base64');
        const sent=await call('tcp_write',{id:stream.id,bodyBase64:request});
        assert(sent.written>0);
        const read=await call('tcp_read',{id:stream.id});
        assert.match(Buffer.from(read.bodyBase64,'base64').toString(),/200 OK/);
        assert.equal((await call('tcp_close',{id:stream.id})).closed,true);
        console.log('PASS: installed bridge plugin TCP stream');
        const ws=await call('ws_open',{url:`ws://${address.hostname}:${address.port}/socket`,protocols:[]});
        await call('ws_send',{id:ws.id,text:'TAILNET_WS_OK',bodyBase64:''});
        assert.equal((await call('ws_read',{id:ws.id})).text,'TAILNET_WS_OK');
        await call('ws_close',{id:ws.id});
        console.log('PASS: WebSocket text over DERP');
        if(process.env.TAILSCALE_TLS_PORT) {
          const host=address.hostname, port=process.env.TAILSCALE_TLS_PORT;
          const tlsResult=await call('request',{url:`https://${host}:${port}/`,method:'POST',headers:[['x-test','bridge']],bodyBase64:encoded});
          assert.equal(tlsResult.status,201); assert.equal(tlsResult.bodyBase64,encoded);
          const tlsStream=await call('tcp_open',{address:`${host}:${port}`,tls:true});
          await call('tcp_write',{id:tlsStream.id,bodyBase64:request});
          const tlsRead=await call('tcp_read',{id:tlsStream.id});
          assert.match(Buffer.from(tlsRead.bodyBase64,'base64').toString(),/200 OK/);
          await call('tcp_close',{id:tlsStream.id});
          const wss=await call('ws_open',{url:`wss://${host}:${port}/socket`,protocols:[]});
          await call('ws_send',{id:wss.id,text:'TAILNET_WSS_OK',bodyBase64:''});
          assert.equal((await call('ws_read',{id:wss.id})).text,'TAILNET_WSS_OK');
          await call('ws_close',{id:wss.id});
          console.log('PASS: verified HTTPS and TLS TCP through DERP');
        }
      }
      console.log('PASS: official tsconnect WASM plugin reaches native Tailscale peer through test DERP');
      const firstAddresses=status.self.addresses;
      assert(firstAddresses.length, 'registered node must expose an address');
      await page.evaluate(()=>harness.close());
      await new Promise(resolve=>setTimeout(resolve,1500));
      await page.evaluate(id=>harness.open(id,true),pkg.id);
      for(const until=Date.now()+90000;Date.now()<until;) {
        status=await call('status',{});
        if(status.state==='Running')break;
        await new Promise(resolve=>setTimeout(resolve,500));
      }
      assert.equal(status.state,'Running',JSON.stringify(status));
      assert.deepEqual(status.self.addresses,firstAddresses,'remount must restore node identity');
      console.log('PASS: official tsconnect retains node addresses after remount');
      return;
    }
    if(process.env.TERMINAL_MANIFEST || guestHttp || guestHttps || tailscale) {
      if(guestHttp && !artifacts)throw Error('Use REAL_EXTENSION=1 for the cross-origin guest HTTP test');
      const companion=artifacts && await page.evaluate(async()=>JSON.parse(await wasmAgentPlan('auto','probe','{}')));
      if(artifacts) await page.evaluate(value=>{globalThis.wasmAgentCompanions={extension:value.http,extensionGuestHttp:value.guestHttp};},companion);
      const gui=process.env.GUEST_GUI==='1';
      const example=process.env.GUEST_BASE ? 'manifest.base.json' : guestHttp?'manifest.guest-http.json':tailscale?(process.env.TAILSCALE_TEST_BASE?'manifest.tailscale-base.json':'manifest.tailscale.json'):'manifest.json';
      const source=JSON.parse(fs.readFileSync('examples/unkernel-workspace/'+example,'utf8'));
      if(process.env.UNKERNEL_SDK_ARCHIVE) {
        const origin=artifacts?'http://127.0.0.1:'+artifacts.address().port:page.url();
        source.workspaceArchives[0].url=new URL('/official-sdk.tgz',origin).href;
        const smp=source.workspaceArchives.find(a=>a.path==='dist/unkernel-smp.wasm');
        if(process.env.UNKERNEL_WEB_DIR && smp)smp.url=new URL('/official-smp.wasm.gz',origin).href;
        if(process.env.UNKERNEL_WEB_DIR)for(const asset of source.workspaceAssets)if(asset.path.startsWith('distros/'))asset.url=new URL('/official-'+asset.path.slice(8),origin).href;
        if(guestHttp)for(const asset of source.workspaceAssets)if(asset.path.startsWith('guest-tls/'))asset.url=new URL('/'+asset.path,origin).href;
        if(process.env.XTERM_ARCHIVE)source.workspaceArchives.find(a=>a.url.includes('/@xterm/xterm/')).url=new URL('/xterm.tgz',origin).href;
        if(process.env.XTERM_FIT_ARCHIVE)source.workspaceArchives.find(a=>a.url.includes('/@xterm/addon-fit/')).url=new URL('/xterm-fit.tgz',origin).href;
      }
      if (gui) {
        if(!artifacts || !source.canvas)throw Error('Use REAL_EXTENSION=1 with GUEST_HTTP=1 or TAILSCALE_ASSETS_DIR for GUI tests');
        const assetOrigin='http://127.0.0.1:'+artifacts.address().port;
        if(tailscale && !process.env.TAILSCALE_TEST_BASE)source.workspaceLaunchDefaults.distro='debian';
        page.on('dialog',dialog=>guestDialog(dialog,[assetOrigin,'https://deb.debian.org','https://nodejs.org','wss://controlplane.tailscale.com']));
        const pkg=await page.evaluate(source=>harness.installManifestFile(JSON.stringify(source)),source);
        await page.evaluate(id => harness.open(id,true),pkg.id);
        const call=(name,args={})=>page.evaluate(({pkg,name,args})=>
          harness.call('wasm_ui_'+pkg.id+'__'+name,args,pkg.revision),{pkg,name,args});
        const devices=await call('js_exec',{command:'ls /dev/fb0 /dev/input/event*; command -v firefox firefox-esr chromium Xorg Xvfb || true',stdin:''});

        console.log('Guest display devices and installed programs:',JSON.stringify(devices));
        assert.match(devices.stdout,/\/dev\/fb0/);
        await call('js_write',{text:(process.env.TAILSCALE_TEST_BASE?'':'sudo -n ')+"sh -c 'for f in /dev/input/event*; do timeout 25 cat $f >/tmp/${f##*/} & done; exec 3<>/dev/fb0; dd if=/dev/zero bs=3200 count=600 >&3; sleep 25'\r"});
        const frame=await (await page.frameLocator('.workspace-editor-panel iframe').locator('iframe[data-plugin-guest]').elementHandle()).contentFrame();
        await page.addStyleTag({content:"iframe{width:600px;height:540px}"});
        await frame.waitForFunction(()=>document.querySelector('#guest-display')?.width===800,null,{timeout:18000});
        const image=await call('canvas_snapshot');
        assert(image.width>0 && image.height>0 && image.base64.length>100);
        await call('canvas_click',{x:0.5,y:0.5});
        assert(await frame.evaluate(()=>document.activeElement.id==='guest-display'));
        await call('canvas_type',{text:'a'});
        await call('js_write',{text:'\x03'});
        const events=await call('js_exec',{command:(process.env.TAILSCALE_TEST_BASE?'':'sudo -n ')+'sh -c \'cat /tmp/event* | base64\'',stdin:''});
        const bytes=Buffer.from(events.stdout,'base64');
        const down=code=>{
          for(let i=0;i+24<=bytes.length;i+=24)
            if(bytes.readUInt16LE(i+16)===1 && bytes.readUInt16LE(i+18)===code && bytes.readUInt32LE(i+20)===1)return true;
          return false;
        };
        assert(down(30) && down(272),JSON.stringify(events).slice(0,1200));
        console.log('PASS:',example,'framebuffer, canvas snapshot and guest evdev KEY_A + BTN_LEFT');
        return;
      }
      if (guestHttps) {
        assert(companion?.guestHttp, 'Run the HTTPS smoke test with REAL_EXTENSION=1');
        const assetOrigin = 'http://127.0.0.1:' + artifacts.address().port;
        const allowed = [assetOrigin,'https://raw.githubusercontent.com','https://github.com',
          'https://release-assets.githubusercontent.com','https://registry.npmjs.org','https://dns.google','https://httpbingo.org'];
        page.on('dialog', dialog => guestDialog(dialog, allowed));
        const pkg = await page.evaluate(source => harness.installManifestFile(JSON.stringify(source)), source);
        await page.evaluate(id => harness.open(id), pkg.id);
        const run = (command) => page.evaluate(({command,pkg}) =>
          harness.call('wasm_ui_unkernel_terminal__js_exec',{command,stdin:''},pkg.revision),{command,pkg});
        async function readTerminal() {
          return page.evaluate(pkg => harness.call('wasm_ui_unkernel_terminal__js_read',{},pkg.revision),pkg);
        }
        let boot = '';
        for (const until = Date.now() + 45000; Date.now() < until && !/\[ca-provision\] (?:DONE|FAILED)/.test(boot);) {
          boot = (boot + await readTerminal()).slice(-7000);
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        assert.match(boot,/\[ca-provision\] DONE/,boot);
        const call = (process.env.GUEST_BASE ? '/usr/local/bin/curl' : 'curl') + ' --max-time 16 -fsS';
        if (process.env.GUEST_BASE) {
          const pathCheck = await run('command -v curl');
          assert.equal(pathCheck.stdout.trim(), '/usr/local/bin/curl');
          const rejected = await run(`${call} --cacert /dev/null https://httpbingo.org/anything`);
          assert.notEqual(rejected.exitCode, 0, 'curl must reject an untrusted CA');
          console.log('PASS: base shell curl rejects an untrusted CA');
        }
        for (const method of ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','PROPFIND']) {
          const upload = ['POST','PUT','PATCH','DELETE'].includes(method) ? ' --data-binary wasm-agent-https' : '';
          const option = method === 'HEAD' ? '-I' : '-X ' + method;
          const response = await run(`${call} ${option}${upload} https://httpbingo.org/anything`);
          if (response.exitCode !== 0) {
            const transcript = await readTerminal();
            console.error(String(transcript).slice(-3500));
          }
          assert.equal(response.exitCode, 0, JSON.stringify({method,response}));
          if (upload) assert.match(response.stdout,/wasm-agent-https/);
          if (method === 'PROPFIND') assert.equal(JSON.parse(response.stdout).method, method);
          console.log('PASS: ' + (process.env.GUEST_BASE ? 'base shell' : 'Debian') + ' guest HTTPS ' + method);
        }
        const chunked = await run(`${call} -H 'Transfer-Encoding: chunked' -H 'Expect: 100-continue' --expect100-timeout 10 --data-binary wasm-agent-chunked https://httpbingo.org/anything`);
        assert.equal(chunked.exitCode,0,JSON.stringify(chunked));
        assert.match(chunked.stdout,/wasm-agent-chunked/);
        console.log('PASS: guest HTTPS chunked upload with Expect: 100-continue');
        return;
      }
      if(tailscale) {
        if((process.env.TAILSCALE_PEER_URL || process.env.TAILSCALE_EXIT_NODE) && !process.env.TAILSCALE_TEST_BASE) source.workspaceLaunchDefaults.distro='debian';
        if(process.env.TAILSCALE_EXIT_NODE && !process.env.TAILSCALE_TEST_SELECT_EXIT) source.workspaceLaunchDefaults.net.tailscale.exitNode=process.env.TAILSCALE_EXIT_NODE;
        if(process.env.TAILSCALE_TEST_MINIMAL_ASSETS){source.workspaceAssets=source.workspaceAssets.filter(asset=>!asset.path.startsWith('distros/') || !process.env.TAILSCALE_TEST_BASE && asset.path==='distros/debian.erofs');source.workspaceArchives=source.workspaceArchives.filter(a=>a.path!=='dist/unkernel-smp.wasm');}
        const allowed=new Set(['https://controlplane.tailscale.com','wss://controlplane.tailscale.com']);
        const testControl=process.env.TAILSCALE_TEST_CONTROL;
        if(testControl) {
          source.workspaceLaunchDefaults.net.tailscale.controlURL=testControl;
          if (process.env.TAILSCALE_TEST_AUTH_KEY)
            source.workspaceLaunchDefaults.net.tailscale.authKey=process.env.TAILSCALE_TEST_AUTH_KEY;
          source.workspaceLaunchDefaults.nativeNetworkOrigins=[testControl.replace(/^http/, 'ws')];
          allowed.add(testControl);
          allowed.add(testControl.replace(/^http/, 'ws'));
          if(process.env.TAILSCALE_DERP_ORIGIN) {
            source.workspaceLaunchDefaults.nativeNetworkOrigins.push(process.env.TAILSCALE_DERP_ORIGIN);
            allowed.add(process.env.TAILSCALE_DERP_ORIGIN);
          }
        }
        if(artifacts)allowed.add('http://127.0.0.1:'+artifacts.address().port);
        page.on('dialog',dialog=>[...allowed].some(origin=>dialog.message().endsWith(origin+'?'))?dialog.accept():dialog.dismiss());
        for(const asset of source.workspaceAssets)if(asset.path.startsWith('dist/_chunks/') && !asset.base64)
          asset.url=new URL('/tailscale/'+paths.basename(asset.path),page.url()).href;
        const pkg=await page.evaluate(source=>harness.installManifestFile(JSON.stringify(source)),source);
        await page.evaluate(id=>harness.open(id,true),pkg.id);
        const tool=async (name,args)=>{
          try {return await page.evaluate(({name,args,pkg})=>
            harness.call('wasm_ui_unkernel_tailscale_dev__js_'+name,args,pkg.revision),{name,args,pkg});}
          catch(error) {
            for(const frame of page.frames()) {
              try {console.error('Tailscale frame:',frame.url().slice(0,100),await frame.locator('body').innerText({timeout:2000}));} catch {}
            }
            throw error;
          }
        };
        let output='';
        if(testControl) {
          for(const until=Date.now()+60000;Date.now()<until && !/\[tailscale\] running/.test(output);) {
            output=(output+await tool('read',{})).slice(-12000);
            await new Promise(resolve=>setTimeout(resolve,500));
          }
          assert.match(output,/\[tailscale\] running/,output);
          const linux=await tool('exec',{command:'uname -s',stdin:''});
          assert.equal(linux.stdout,'Linux\n');
          if(process.env.TAILSCALE_TEST_CLIPBOARD) {
            const view=page.frameLocator('.workspace-editor-panel iframe').frameLocator('iframe[data-plugin-guest]');
            await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin});
            await page.evaluate(()=>navigator.clipboard.writeText('echo CLIPBOARD_PASTE_OK\n'));
            await view.locator('#terminal-paste').click();
            let transcript='';for(const until=Date.now()+15000;Date.now()<until&&!transcript.includes('CLIPBOARD_PASTE_OK');){transcript+=await tool('read',{});await new Promise(resolve=>setTimeout(resolve,200));}
            if(!transcript.includes('CLIPBOARD_PASTE_OK')) console.error('clipboard status',await view.locator('#clipboard-status').textContent(),await view.evaluate(()=>({secure:isSecureContext,clipboard:!!navigator.clipboard,origin:self.origin})));
            assert.match(transcript,/CLIPBOARD_PASTE_OK/);
            console.log('PASS: terminal clipboard paste reaches the real unkernel guest');
            await view.locator('#terminal-select-all').click();
            await view.locator('#terminal-copy').click();
            const copied=await page.evaluate(()=>navigator.clipboard.readText());
            assert(copied && copied!=='echo CLIPBOARD_PASTE_OK\n', 'Terminal selection was not copied');
            console.log('PASS: terminal selection is copied to the browser clipboard');
          }
          const result=await tool('exec',{command:'ip addr; ip route; cat /etc/resolv.conf',stdin:''});
          console.log('Tailscale guest network:',JSON.stringify(result));
          if(process.env.TAILSCALE_PEER_URL) {
            const peer=await tool('exec',{command:'curl -fsS --connect-timeout 15 --max-time 30 '+
              JSON.stringify(process.env.TAILSCALE_PEER_URL),stdin:''});
            assert.equal(peer.exitCode,0,JSON.stringify(peer));
            assert.equal(peer.stdout,'TAILNET_PEER_OK');
            console.log('PASS: unkernel reaches a real Tailscale peer');
          }
          if(process.env.TAILSCALE_EXIT_NODE) {
            if(process.env.TAILSCALE_TEST_SELECT_EXIT) {
              const frame=page.frameLocator('.workspace-editor-panel iframe').frameLocator('iframe[data-plugin-guest]');
              await frame.locator('#exit-node-select').locator('option[value=\"'+process.env.TAILSCALE_EXIT_NODE+'\"]').waitFor({state:'attached',timeout:30000});
              await frame.locator('#exit-node-select').selectOption(process.env.TAILSCALE_EXIT_NODE);
              await frame.locator('#exit-node-status').getByText(/active|已連接/).waitFor({timeout:30000});
              console.log('PASS: unkernel offers and activates the native exit node from its selector');
            }
            if(process.env.TAILSCALE_TEST_IP) {
              const direct=await tool('exec',{command:'curl -fsS --connect-timeout 10 --max-time 20 --resolve www.google.com:443:'+
                process.env.TAILSCALE_TEST_IP+' https://www.google.com/ >/dev/null && echo EXIT_TLS_OK',stdin:''});
              console.log('Exit node TCP/TLS probe:',JSON.stringify(direct));
              assert.equal(direct.exitCode,0,JSON.stringify(direct));
              assert.match(direct.stdout,/EXIT_TLS_OK/);
            }
            if(process.env.TAILSCALE_TEST_BASE) {
              const base=await tool('exec',{command:'wget -q -O - -T 20 http://httpbingo.org/get',stdin:''});
              assert.equal(base.exitCode,0,JSON.stringify(base));assert.match(base.stdout,/httpbingo/);
              console.log('PASS: base shell resolves DNS and accesses HTTP through the exit node');
              return;
            }
            const internet=await tool('exec',{command:'getent hosts google.com && curl -fsS --connect-timeout 10 --max-time 20 https://www.google.com/ >/dev/null && echo EXIT_HTTPS_OK',stdin:''});
            assert.equal(internet.exitCode,0,JSON.stringify(internet));
            assert.match(internet.stdout,/EXIT_HTTPS_OK/);
            console.log('PASS: unkernel resolves DNS and accesses HTTPS through the exit node');
            const post=await tool('exec',{command:"curl -fsS --connect-timeout 10 --max-time 30 -X POST --data-binary wasm_agent_exit_post https://httpbingo.org/anything",stdin:''});
            assert.equal(post.exitCode,0,JSON.stringify(post));
            assert.match(post.stdout,/wasm_agent_exit_post/);
            console.log('PASS: unkernel sends HTTPS POST through the exit node');
          }
          return;
        }
        for(const until=Date.now()+25000;Date.now()<until && !/\[tailscale\] log in at /.test(output);) {
          output=(output+await tool('read',{})).slice(-12000);
          await new Promise(resolve=>setTimeout(resolve,500));
        }
        assert.match(output,/\[tailscale\] log in at https:\/\//,output.replace(/https?:\/\/\S+/g,'[URL]'));
        console.log('PASS: Tailscale WASM mounts in unkernel and reaches interactive login');
        return;
      }
      if(guestHttp) {
        const fixture=guestRepository(), hits=[];
        const repo=http.createServer((request,response)=>{
          hits.push(request.url);
          if(request.url==='/client-probe') return response.end('GUEST_CLIENT_PROBE_OK');
          if(request.url==='/post-probe') {
            const chunks=[];
            request.on('data',chunk=>chunks.push(chunk));
            return request.on('end',()=>response.end(Buffer.concat(chunks)));
          }
          if(request.url==='/redirect') {
            response.writeHead(302,{Location:'/redirected'});
            return response.end();
          }
          const asset=fixture.get(request.url);
          if(!asset){response.writeHead(404);return response.end();}
          response.end(asset);
        });
        await new Promise(resolve=>repo.listen(0,'127.0.0.1',resolve));
        try {
          const repoOrigin='http://127.0.0.1:'+repo.address().port;
          source.workspaceLaunchDefaults.packageHttpRoutes={'packages.test.invalid':repoOrigin};
          const assetOrigin='http://127.0.0.1:'+artifacts.address().port;
          const dialogOrigins=new Set([repoOrigin,assetOrigin,'https://github.com','https://release-assets.githubusercontent.com','https://registry.npmjs.org']);
          page.on('dialog',dialog=>guestDialog(dialog,[...dialogOrigins]));
          const pkg=await page.evaluate(source=>harness.installManifestFile(JSON.stringify(source)),source);
          await page.evaluate(id=>harness.open(id),pkg.id);
          let direct=0;
          page.on('request',request=>{if(request.url().startsWith(repoOrigin))direct++;});
          const result=await page.evaluate(pkg=>harness.call('wasm_ui_unkernel_guest_http__js_exec',{
            command:'set -e; echo "deb [trusted=yes] http://packages.test.invalid ./" > /tmp/guest.list; '+
              'set -- -o Dir::Etc::sourcelist=/tmp/guest.list -o Dir::Etc::sourceparts=-; '+
              'sudo -n apt-get "$@" update && sudo -n apt-get "$@" install -y wasm-agent-smoke; '+
              'uname -s; cat /usr/share/wasm-agent-smoke/result',
            stdin:'',
          },pkg.revision),pkg);
          assert.equal(result.exitCode,0,JSON.stringify(result));
          assert.match(result.stdout,/Linux\nGUEST_HTTP_OK/);
          const capabilities=await page.evaluate(pkg=>harness.call('wasm_ui_unkernel_guest_http__js_exec',{
            command:"for cmd in curl python3 node go; do command -v \"$cmd\" || true; done; "+
              "getent hosts packages.test.invalid; getent hosts google.com || true",
            stdin:'',
          },pkg.revision),pkg);
          console.log('Guest tools and DNS:',JSON.stringify(capabilities));
          const clients=await page.evaluate(pkg=>harness.call('wasm_ui_unkernel_guest_http__js_exec',{
            command:'curl -fsS http://packages.test.invalid/client-probe',stdin:'',
          },pkg.revision),pkg);
          assert.equal(clients.exitCode,0,JSON.stringify(clients));
          assert.equal(clients.stdout,'GUEST_CLIENT_PROBE_OK',JSON.stringify(clients));
          console.log('PASS: guest curl accesses the configured HTTP origin through the extension');
          const node=await page.evaluate(pkg=>harness.call('wasm_ui_unkernel_guest_http__js_exec',{
            command:`node -e 'require("http").get("http://packages.test.invalid/client-probe", r => { let body=""; r.on("data", c => body+=c); r.on("end", () => { if(body !== "GUEST_CLIENT_PROBE_OK") process.exitCode=1; else console.log(body); }); }).on("error", () => process.exitCode=1)'`,stdin:'',
          },pkg.revision),pkg);
          console.log('Guest Node HTTP probe:',JSON.stringify(node));
          if(process.env.GUEST_HTTP_REQUIRE_NODE) {
            assert.equal(node.exitCode,0,JSON.stringify(node));
            assert.match(node.stdout,/GUEST_CLIENT_PROBE_OK/);
          }
          if(process.env.GUEST_NET_REQUIRE_HTTPS) {
            const https=await page.evaluate(pkg=>harness.call('wasm_ui_unkernel_guest_http__js_exec',{
              command:'set -e; getent hosts google.com; curl -fsS --connect-timeout 10 --max-time 20 https://www.google.com/ >/dev/null',stdin:'',
            },pkg.revision),pkg);
            assert.equal(https.exitCode,0,'Arbitrary DNS and HTTPS acceptance failed: '+JSON.stringify(https));
          }
          assert(hits.some(path=>path.endsWith('/Packages')) && hits.some(path=>path.endsWith('.deb')),JSON.stringify(hits));
          assert.equal(direct,0);
          // Workspace frames can use blob URLs. Locate the actual guest bridge.
          const guests=[];
          for (const candidate of page.frames()) {
            if (candidate !== page.mainFrame() && await candidate.evaluate(() =>
              typeof globalThis.wasmAgentGuestNet?.fetch === 'function')) guests.push(candidate);
          }
          assert.equal(guests.length,1);
          const [frame]=guests;
          await assert.rejects(frame.evaluate(async origin=>{
            const response=await wasmAgentGuestNet.fetch(origin+'/post-probe',{method:'POST',body:'GUEST_POST_OK'});
            return response.text();
          },repoOrigin),/private addresses are refused/);
          assert(!hits.includes('/post-probe'));
          console.log('PASS: loopback POST refused before network access');
          assert.equal(await frame.evaluate(async origin=>{
            const response=await wasmAgentGuestNet.fetch(origin+'/missing',{method:'HEAD'});
            return response.status;
          },repoOrigin),404);
          await assert.rejects(frame.evaluate(origin=>wasmAgentGuestNet.fetch(origin+'/redirect'),repoOrigin));
          assert(hits.includes('/redirect') && !hits.includes('/redirected'));
          const denied=http.createServer((_request,response)=>{hits.push('DENIED');response.end();});
          await new Promise(resolve=>denied.listen(0,'127.0.0.1',resolve));
          try {
            await assert.rejects(frame.evaluate(url=>wasmAgentGuestNet.fetch(url),
              'http://127.0.0.1:'+denied.address().port),/permission denied/);
            assert(!hits.includes('DENIED'));
          } finally {denied.close();}
          console.log('PASS: browser Linux WASM runs apt update and installs a package through the real extension');
          if(process.env.GUEST_HTTP_PUBLIC) {
            const origin='https://deb.debian.org';
            dialogOrigins.add(origin);
            await page.evaluate(({id,origin})=>harness.open(id,true,Date.now(),{
              packageHttpRoutes:{'deb.debian.org':origin},
            }),{id:pkg.id,origin});
            const tool=(name,args)=>page.evaluate(({name,args,pkg})=>
              harness.call('wasm_ui_unkernel_guest_http__js_'+name,args,pkg.revision),{name,args,pkg});
            await tool('write',{text:'(set -e; echo "deb http://deb.debian.org/debian trixie main" > /tmp/debian.list; '+
                'set -- -o Dir::Etc::sourcelist=/tmp/debian.list -o Dir::Etc::sourceparts=- -o Acquire::Languages=none; '+
                'sudo -n apt-get "$@" update && sudo -n apt-get "$@" install -y hello && hello); printf "PUBLIC_APT_RC=%s\\n" "$?"\r'});
            let output='';
            for(const until=Date.now()+120000;Date.now()<until && !/PUBLIC_APT_RC=\d/.test(output);) {
              output=(output+await tool('read',{})).slice(-12000);
              await new Promise(resolve=>setTimeout(resolve,500));
            }
            assert.match(output,/PUBLIC_APT_RC=0/,output);
            assert.match(output,/Hello, world!/,output);
            console.log('PASS: Debian apt verifies the public repository and installs hello through the extension');
          }
        } finally {repo.closeAllConnections();repo.close();}
        return;
      }
      const pkg=await page.evaluate(source=>harness.installManifestFile(JSON.stringify(source)),source);
      await page.evaluate(id=>harness.open(id),pkg.id);
      const call=(name,args)=>page.evaluate(({name,args,revision})=>
        harness.call('wasm_ui_unkernel_terminal__js_'+name,args,revision),{name,args,revision:pkg.revision});
      const result=await call('exec',{command:'uname -s; cat; echo diagnostic >&2; exit 7',stdin:'via stdin\n'});
      assert.deepEqual(result,{stdout:'Linux\nvia stdin\n',stderr:'diagnostic\n',exitCode:7});
      await call('write',{text:"printf '%s%s\\n' HEADLESS _PTY_OK\n"});
      let output='';
      for(let i=0;i<50&&!output.includes('HEADLESS_PTY_OK');i++){
        output+=await call('read',{});
        if(!output.includes('HEADLESS_PTY_OK'))await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.match(output,/HEADLESS_PTY_OK/);
      assert.equal(await page.locator('.workspace-editor-panel').count(),0);
    await call('exec',{command:'touch /tmp/same-machine',stdin:''});
    await page.evaluate(id=>harness.open(id,true),pkg.id);
    const panel=page.frameLocator('.workspace-editor-panel iframe').frameLocator('iframe[data-plugin-guest]');
    await panel.locator('#screen[data-ready="true"]').waitFor();
    await panel.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('test -f /tmp/same-machine && printf "%s%s\\n" MANUAL _OK');
    await page.keyboard.press('Enter');
    await panel.locator('.xterm-screen').filter({hasText:'MANUAL_OK'}).waitFor();
    await call('write',{text:"printf '\\033[31mANSI_RED\\033[0m\\n'\n"});
    await panel.locator('.xterm-screen .xterm-fg-1').filter({hasText:'ANSI_RED'}).waitFor();
    await page.evaluate(async id=>{
      const root=await navigator.storage.getDirectory();
      const app=await root.getDirectoryHandle('wasm-agent');
      const sandbox=await app.getDirectoryHandle('workspace');
      const legacy=await sandbox.getDirectoryHandle('workspace',{create:true});
      const selected=await root.getDirectoryHandle('picked-test-folder',{create:true});
      async function write(dir,text) {
        const file=await dir.getFileHandle('check_specs.sh',{create:true});
        const writer=await file.createWritable();
        await writer.write(text);
        await writer.close();
      }
      await write(sandbox,'echo canonical\n');
      await write(legacy,'echo legacy\n');
      await write(selected,'echo selected\n');
      const send=(path,name,folder)=>harness.call('wasm_ui_plugin__send_file',
        {id,path,name},'builtin:plugin-management:1',folder);
      await send('/workspace/check_specs.sh','canonical.sh',null);
      await sandbox.removeEntry('check_specs.sh');
      let missing;
      try {await send('/workspace/check_specs.sh','must-not-send.sh',null);}
      catch(error) {missing=error.message;}
      if(!missing?.includes('Retry with path "workspace/check_specs.sh"'))throw Error('Expected the legacy path hint');
      await send('workspace/check_specs.sh','legacy.sh',null);
      await send('/workspace/check_specs.sh','selected.sh',selected);
    },pkg.id);
    const scripts=await call('exec',{
      command:'for name in canonical legacy selected; do sh "/mnt/exchange/$name.sh"; done',stdin:'',
    });
    assert.deepEqual(scripts,{stdout:'canonical\nlegacy\nselected\n',stderr:'',exitCode:0});
    const transferPath='/workspace/terminal-source/file.roundtrip';
    const seed=await page.evaluate(async ({id,path})=>{
      const root=await navigator.storage.getDirectory();
      const app=await root.getDirectoryHandle('wasm-agent');
      const ws=await app.getDirectoryHandle('workspace');
      const dir=await ws.getDirectoryHandle('terminal-source',{create:true});
      const file=await dir.getFileHandle('file.original',{create:true});
      const writer=await file.createWritable();
      const bytes=Uint8Array.from({length:27000},(_,i)=>i%251);
      await writer.write(bytes);
      await writer.close();
      const result=await harness.call('wasm_ui_plugin__send_file',{
        id,path:'/workspace/terminal-source/file.original',name:'incoming.bin',
      },'builtin:plugin-management:1');
      return result.bytes;
    },{id:pkg.id,path:transferPath});
    assert.equal(seed,27000);
    assert.equal((await call('exec',{command:'cp /mnt/exchange/incoming.bin /mnt/exchange/outgoing.bin',stdin:''})).exitCode,0);
    await page.evaluate(async ({id,path})=>{
      await harness.call('wasm_ui_plugin__receive_file',{id,path,name:'outgoing.bin'},'builtin:plugin-management:1');
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace','terminal-source'])dir=await dir.getDirectoryHandle(part);
      const file=await (await dir.getFileHandle('file.roundtrip')).getFile();
      const bytes=new Uint8Array(await file.arrayBuffer());
      if(bytes.length!==27000||!bytes.every((value,index)=>value===index%251))throw Error('File mismatch');
    },{id:pkg.id,path:transferPath});
    await page.locator('.workspace-editor-panel input[type="file"]').setInputFiles({
      name:'panel.bin',mimeType:'application/octet-stream',buffer:Buffer.from([0,7,255,10]),
    });
    await page.waitForFunction(()=>document.querySelector('.workspace-editor-panel input[aria-label="ui.tools.file_name"]')?.value==='panel.bin');
    const download=page.waitForEvent('download');
    await page.getByRole('button',{name:'ui.tools.file_download'}).click();
    const artifact=await download;
    assert.equal(artifact.suggestedFilename(),'panel.bin');
    assert.deepEqual(fs.readFileSync(await artifact.path()),Buffer.from([0,7,255,10]));
    for(const distro of ['alpine','debian']) {
      await page.evaluate(({id,distro})=>harness.open(id,true,Math.random(),{cpus:1,memoryMiB:512,distro,disks:[],jit:true}),{id:pkg.id,distro});
      await panel.locator('#screen[data-ready="true"]').waitFor({timeout:60000});
      const release=await call('exec',{command:'cat /etc/os-release',stdin:''});
      assert.equal(release.exitCode,0);
      assert.match(release.stdout,new RegExp(distro,'i'));
      console.log('PASS: terminal-only '+distro+' boots and executes commands');
    }
    await page.evaluate(id=>harness.open(id,true,1,{
      cpus:2,memoryMiB:256,disks:[{kind:'data',template:'bundled',mode:'snapshot',size:32*1024*1024}],
    }),pkg.id);
    try {await panel.locator('#screen[data-ready="true"]').waitFor({timeout:30000});}
    catch(error) {
      console.error('SMP startup:',await panel.locator('#startup-error').textContent(),await panel.locator('#screen').textContent());
      throw error;
    }
    const info=await call('exec',{command:"nproc; grep '^MemTotal:' /proc/meminfo; ls /sys/block",stdin:''});
    assert.match(info.stdout,/^2\n/);
    assert.match(info.stdout,/MemTotal:\s+2\d{5}/);
    assert.match(info.stdout,/\bwda\b/);
      await page.evaluate(()=>harness.close());
    console.log('PASS: same Linux session in hidden and visible panel, binary workspace transfer, and reboot with 2 CPUs, memory and disk settings');
      return;
    }
    if(process.env.CONTRACT_ONLY){
      for(const [id,expression,expected] of [
        ['cafe_search',"['decaf','latte'].find(s=>s.includes('decaf'))",'decaf'],
        ['code_check',"('let x=1'.includes('let ')?'variable':'other')",'variable']
      ]){
        const pkg=await install(id,new Map([['index.html',Buffer.from('<!doctype html><script>window.probe=()=>'+expression+'</script>')]]),
          {...manifest,id,workspaceMethods:{js_read:{path:['probe'],arguments:[]}}});
        const name='wasm_ui_'+id+'__js_read';
        const call=()=>page.evaluate(({name,pkg})=>harness.call(name,{},pkg.revision),{name,pkg});
        assert.equal(await call(),expected);
        const result=await page.evaluate(async({name,id,revision,manifest})=>{
          const query=()=>harness.call('wasm_ui_plugin__describe',{id},'builtin:plugin-management:1');
          const initial=await query();
          const spec=[id+':js_read'];
          const revisions=wasmAgentPluginPreflight(spec);
          const request=JSON.stringify({action:'call',name,arguments:{},revision});
          const failure=async fn=>{try{await fn();return 'unexpected success'}catch(e){return e.message}};
          const controller=new AbortController();
          const unbind=harness.bindToolHost(async()=>({bad:true}));
          const invalid=await failure(()=>wasmAgentUiTools(request,controller.signal));
          const denied=await failure(()=>wasmAgentUiTools(request,AbortSignal.abort()));
          unbind();harness.bindToolHost(async()=>null);
          harness.close();
          const updated=await harness.updateWorkspaceManifest(id,{...manifest,id,version:'1.1.0',
            workspaceLaunchDefaults:{token:'!secret.contract_fixture'},
            workspaceMethods:{js_read:{path:['probe'],arguments:[]}}});
          const consent=(await query()).operations[0].foreground.status;
          const missingGrant=await failure(()=>wasmAgentPluginPreflight(spec));
          const oldCall=await failure(()=>harness.call(name,{},revision));
          harness.setPackageSandbox(id,false);
          const unavailable=(await query()).operations[0].background.status;
          const stale=await failure(()=>wasmAgentBackgroundPlugins(spec,revisions));
          await harness.changePackage(id,false);
          const disabled=(await query()).operations[0].foreground.status;
          return {initial:initial.operations[0].foreground.status,invalid,denied,unavailable,stale,disabled,
            updated:updated.version,oldCall,consent,missingGrant};
        },{id,name,revision:pkg.revision,manifest});
        assert.deepEqual(result,{initial:'available',invalid:'ui.tools.invalid_result',denied:'ui.tools.cancelled',
          updated:'1.1.0',oldCall:'ui.tools.unavailable',consent:'requires_consent',missingGrant:'BG_PLUGIN_UNAVAILABLE: secret '+id,
          unavailable:'foreground_only',stale:'BG_PLUGIN_UNAVAILABLE: revision-changed '+id,disabled:'unsupported'});
        console.log('PASS plugin contract',id);
        await page.reload();
      }
      return;
    }
    const vault=await install('vault',files,{...manifest,id:'vault_test',workspaceStorage:'vault'});
    const editor=page.frameLocator('iframe').frameLocator('iframe[data-plugin-guest]').locator('textarea');
    await editor.evaluate(()=>localStorage.setItem('probe','saved'));
    await page.waitForFunction(()=>JSON.parse(harness.states.vault_test||'{}').probe==='saved',null,{timeout:5000});
    await page.evaluate(()=>harness.close());
    await page.locator('iframe').waitFor({state:'detached'});
    await page.evaluate(id=>harness.open(id),vault.id);
    assert.equal(await editor.evaluate(()=>localStorage.getItem('probe')),'saved');
    await page.evaluate(id=>harness.changePackage(id,null),vault.id);
    await editor.evaluate(()=>localStorage.setItem('probe','stale'));
    await page.evaluate(()=>harness.close());
    await page.locator('iframe').waitFor({state:'detached'});
    assert.notEqual(await page.evaluate(()=>JSON.parse(harness.states.vault_test||'{}').probe),'stale');
    let pkg=await install('sqlite',files,manifest);
    const capabilities=await page.evaluate(id=>harness.call('wasm_ui_plugin__describe',{id},'builtin:plugin-management:1'),pkg.id);
    assert.equal(capabilities.operations[0].background.status,'available');
    assert.equal(capabilities.revision,pkg.revision);
    const trustedFrame=page.frameLocator('iframe'),frame=trustedFrame.frameLocator('iframe[data-plugin-guest]');
    await frame.locator('textarea').fill('SELECT 6 * 7 AS answer');
    await frame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_workspace_sql__js_read',{},pkg.revision),pkg),/42/);
    pkg=await page.evaluate(()=>{harness.close();harness.setPackageSandbox('workspace_sql',false);harness.open('workspace_sql');return harness.packages().find(row=>row.id==='workspace_sql');});
    await trustedFrame.locator('textarea').fill('SELECT 42 AS answer');
    await trustedFrame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_workspace_sql__js_read',{},pkg.revision),pkg),/42/);
    assert.equal(await trustedFrame.locator('body').evaluate(()=>self.origin===location.origin && self.origin!=='null'),true);
    pkg=await page.evaluate(()=>{harness.close();harness.setPackageSandbox('workspace_sql',true);harness.open('workspace_sql');return harness.packages().find(row=>row.id==='workspace_sql');});
    const slowManifest={manifestVersion:2,id:'slow_plugin',name:'Slow startup',version:'1.0.0',componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',bridge:'javascript',view:'index.html',workspaceMethods:{js_read:{path:['slowRead'],arguments:[]}},tools:[{name:'js_read',description:'Read',inputSchema:{type:'object'},outputSchema:{type:'string'}}]};
    const delay=process.env.FAST ? 1 : 11000;
    const slow=await install('slow',new Map([['index.html',Buffer.from(`<!doctype html><script>setTimeout(()=>{window.slowRead=()=>"ready"},${delay})</script>`)]]),slowManifest);
    assert.equal(await page.evaluate(pkg=>harness.call('wasm_ui_slow_plugin__js_read',{},pkg.revision),slow),'ready');
    await assert.rejects(install('startup-failure',new Map([['index.html',Buffer.from('<!doctype html><div id="boot-error">Kernel could not start: test failure</div>')]]),{...slowManifest,id:'startup_failure',workspaceStartupError:'#boot-error'}),/Plugin startup failed: Kernel could not start: test failure/);
    await page.evaluate(async()=>{harness.close();await harness.changePackage('slow_plugin',null);harness.open('workspace_sql');});
    assert.equal(await frame.locator('h1').evaluate(el=>getComputedStyle(el).color),'rgb(10, 20, 30)');
    await frame.locator('h1[data-worker]').waitFor({timeout:5000});
    assert.equal(await frame.locator('h1').getAttribute('data-worker'),'42');
    await frame.locator('h1[data-module-worker]').waitFor({timeout:5000});
    assert.equal(await frame.locator('h1').getAttribute('data-module-worker'),'42');
    assert.equal(await frame.locator('h1').evaluate(()=>{
      try{void parent.document.body;return false;}catch{return self.origin==='null';}
    }),true);
    await page.evaluate(()=>harness.close());
    await page.reload();
    await page.evaluate(()=>harness.open('workspace_sql'));
    await frame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_workspace_sql__js_read',{},pkg.revision),pkg),/version/);
    const downloaded=await page.evaluate(()=>harness.installPackageSource(location.origin+'/download/manifest.json'));
    assert.match(downloaded.workspaceManifest,/^\/workspace\/wasm-plugin-downloads\//);
    await assert.rejects(page.evaluate(()=>harness.installPackageSource(location.origin+'/download/bad.json')),/SHA-256 mismatch/);
    await assert.rejects(page.evaluate(()=>harness.installPackageSource(location.origin+'/download/missing.json')),
      /Plugin resource download failed: assets\/missing\.js \(origin http:\/\/127\.0\.0\.1:\d+; HTTP 404\)/);
    await assert.rejects(page.evaluate(async base=>{
      const value={...base,id:'bad_inline',workspaceAssets:[{path:'index.html',base64:'YQ==',sha256:'0'.repeat(64)}]};
      let d=await navigator.storage.getDirectory();for(const part of ['wasm-agent','workspace','bad-inline'])d=await d.getDirectoryHandle(part,{create:true});
      const file=await d.getFileHandle('manifest.json',{create:true}),w=await file.createWritable();await w.write(JSON.stringify(value));await w.close();
      return harness.installPackageSource('/workspace/bad-inline/manifest.json');
    },manifest),/SHA-256 mismatch: index.html/);
    assert.deepEqual(await page.evaluate(async()=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace','wasm-plugin-downloads'])dir=await dir.getDirectoryHandle(part);
      const names=[];
      for await(const name of dir.keys()) names.push(name);
      return names;
    }),[downloaded.workspaceManifest.split('/').at(-2)]);
    await page.evaluate(async()=>{
      harness.close();
      const root=await navigator.storage.getDirectory();
      let dir=root;
      for(const part of ['wasm-agent','workspace','sqlite'])dir=await dir.getDirectoryHandle(part);
      const file=await dir.getFileHandle('panel.css');
      const writer=await file.createWritable();
      await writer.write('h1 { color: red; }');
      await writer.close();
      harness.open('workspace_sql');
    });
    await page.getByText('Workspace plugin files changed. Update the plugin before opening it.').waitFor();
    await page.evaluate(async()=>{harness.close();await harness.changePackage('workspace_sql',null);await harness.changePackage('download_sql',null);});
    assert.deepEqual(await page.evaluate(()=>harness.packages().map(row=>row.id)),['text_editor']);
    assert.equal(network.some(url=>url.startsWith('assets/')||url.endsWith('sql-wasm.wasm')&&!url.startsWith('download/')),false);
    console.log('PASS: workspace and HTTP install, SQLite WASM, CSS, tool RPC, isolation, reload and uninstall');
    if(artifacts)await page.evaluate(()=>{globalThis.wasmAgentCompanions={extension:true};});
    const archiveOrigin=artifacts ? `http://127.0.0.1:${artifacts.address().port}` : page.url();
    const archive=await page.evaluate(async url=>{const pkg=await harness.installPackageSource(url);harness.open(pkg.id);return pkg;},new URL('/download/archive-manifest.json',archiveOrigin).href);
    const archiveFrame=page.frameLocator('iframe').frameLocator('iframe[data-plugin-guest]');
    await archiveFrame.locator('textarea').fill('SELECT 6 * 7 AS answer');
    await archiveFrame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_archive_sql__js_read',{},pkg.revision),archive),/42/);
    await page.evaluate(async()=>{harness.close();await harness.changePackage('archive_sql',null);});
    console.log('PASS: archive manifest downloads, verifies, extracts and runs SQLite WASM');
    if(process.env.SOURCE_MANIFEST) {
      await page.evaluate(()=>{globalThis.wasmAgentCompanions={extension:true};});
      const source=JSON.parse(fs.readFileSync('examples/unkernel-workspace/source-manifest.json','utf8'));
      if(process.env.SOURCE_LOCAL)for(const asset of source.workspaceAssets)asset.url=new URL('/official/'+asset.path,page.url()).href;
      const installation=page.evaluate(value=>harness.installFile(JSON.stringify(value)),source);
      if(process.env.SOURCE_DEBUG)setTimeout(async()=>{for(const f of page.frames().slice(1))try{console.log('SOURCE_DEBUG',JSON.stringify(await f.evaluate(()=>({text:document.body.innerText.slice(-1800),vm:typeof globalThis.vm,keys:Object.keys(globalThis).filter(x=>/vm|kernel/i.test(x))}))));}catch{}},15000).unref();
      const installed=await installation;
      const call=(name,args)=>page.evaluate(({name,args,revision})=>harness.call('wasm_ui_unkernel__'+name,args,revision),{name,args,revision:installed.revision});
      for(let n=0;n<100;n++){const output=await call('js_read',{});if(output.includes('base ~ #'))break;if(n===99)throw Error('Shell did not start: '+output.slice(-500));await new Promise(resolve=>setTimeout(resolve,250));}
      await call('js_execute',{text:"uname -s | sed 's/^/SRC_OS=/'; nproc | sed 's/^/SRC_CPU=/'"});
      let output='';for(let n=0;n<60;n++){output=await call('js_read',{});if(output.includes('SRC_OS=Linux') && /SRC_CPU=\d+/.test(output))break;await new Promise(resolve=>setTimeout(resolve,250));}
      assert.match(output,/SRC_OS=Linux/);assert.match(output,/SRC_CPU=\d+/);
      console.log(process.env.SOURCE_LOCAL ? 'PASS: source manifest loads captured official assets and executes Linux' : 'PASS: source manifest downloads official upstream assets via extension and executes Linux');
      return;
    }
    if(upstream) {
      const origin=artifacts ? `http://127.0.0.1:${artifacts.address().port}` : new URL(page.url()).origin;
      let direct=0;
      if(artifacts) {
        page.on('request',request=>{if(request.url().startsWith(origin+'/official/'))direct++;});
        await page.evaluate(()=>{globalThis.wasmAgentCompanions={extension:true};});
      }
      const localPackage=process.env.WORKSPACE_ONLY ? terminal.workspaceAssets.map(entry=>[entry.path,
        entry.base64 ? Buffer.from(entry.base64,'base64') : fs.readFileSync(paths.join(upstream,entry.path))]) : [];
      const installManifest=process.env.WORKSPACE_ONLY ? terminal : {...terminal,workspaceAssets:terminal.workspaceAssets.map(entry=>
        ({...entry,url:origin+'/official/'+entry.path}))};
      const pkg=await install('unkernel',localPackage,installManifest);
      const terminalFrame=page.frameLocator('iframe').frameLocator('iframe[data-plugin-guest]');
      await terminalFrame.locator('#term').waitFor();
      const distro=process.env.UNKERNEL_DISTRO || 'none';
      const settings=JSON.stringify({cpus:'2',distro,data:'0',wisp:'0'});
      await terminalFrame.locator('body').evaluate((_,value)=>localStorage.setItem('kw.settings',value),settings);
      await page.waitForTimeout(100);
      await page.evaluate(()=>harness.close());
      await page.evaluate(()=>harness.open('unkernel'));
      await terminalFrame.locator('#term').waitFor();
      assert.equal(await terminalFrame.locator('body').evaluate(()=>localStorage.getItem('kw.settings')),settings);
      console.log('PASS: plugin settings restored after panel remount via vault interface');
      if(artifacts) {
        assert.equal(direct,0,'plugin install must route cross-origin asset downloads through extension');
        console.log('PASS imported unkernel manifest downloads real assets through extension');
        await page.evaluate(()=>{globalThis.wasmAgentCompanions={};delete globalThis.wasmAgentPlan;});
      }
      assert.equal(!!pkg.workspaceDownload,!process.env.WORKSPACE_ONLY);
      const invoke=(name,args)=>page.evaluate(({name,args,revision})=>
        harness.call('wasm_ui_unkernel__'+name,args,revision),{name,args,revision:pkg.revision});
      const waitOutput=async marker=>{
        let last='';
        for(let n=0;n<40;n++) {
          const out=await invoke('js_read',{});
          last=out;
          if(out.includes(marker))return out;
          await new Promise(resolve=>setTimeout(resolve,250));
        }
        throw Error('Terminal output missing '+marker+': '+last.slice(-1200));
      };
      if(distro!=='none') {
        await page.waitForTimeout(8000);
        await invoke('js_execute',{text:"cat /etc/os-release; echo WASM_AGENT_DISTRO_'READY'"});
        const output=await waitOutput('WASM_AGENT_DISTRO_READY');
        assert.match(output,new RegExp(distro,'i'));
        console.log('PASS: real '+distro+' distribution boot and shell command');
        return;
      }
      await waitOutput('base ~ #');
      // The output marker is deliberately split in the input so echoed input
      // cannot be mistaken for a command that has actually run.
      await invoke('js_write',{text:"printf 'RAW_%s\\n' LINE"});
      await new Promise(resolve=>setTimeout(resolve,500));
      assert(!((await invoke('js_read',{})).includes('RAW_LINE')));
      await invoke('js_write',{text:'\n'});
      await waitOutput('RAW_LINE');
      await invoke('js_write',{text:"printf 'CR_%s\\n' ENTER\r"});
      await waitOutput('CR_ENTER');
      await invoke('js_write',{text:'discard-this'});
      await invoke('js_write',{text:'\u0003'});
      await invoke('js_execute',{text:"printf 'AUTO_%s\\n' ENTER"});
      await waitOutput('AUTO_ENTER');
      await invoke('js_execute',{text:"printf 'CPU_COUNT=%s\\n' \"$(nproc)\""});
      const cpuOutput=await waitOutput(process.env.NO_CROSS_ORIGIN_ISOLATION?'CPU_COUNT=1':'CPU_COUNT=2');
      const cpus=Number(/CPU_COUNT=(\d+)/.exec(cpuOutput)?.[1]);
      if(process.env.NO_CROSS_ORIGIN_ISOLATION)assert.equal(cpus,1);
      else assert.equal(cpus,2,'saved CPU setting must be applied to the guest');
      console.log(process.env.NO_CROSS_ORIGIN_ISOLATION?'PASS: unisolated guest falls back to one CPU':`PASS: actual Linux guest reports ${cpus} CPUs`);
      console.log('PASS: raw LF, CR, Ctrl-C and automatic Enter through real unkernel');
      await invoke('js_write',{text:"uname -s | sed 's/^/WASM_AGENT_OS=/'; echo WASM_AGENT_'TERMINAL_OK'\n"});
      for(let i=0;i<30;i++) {
        const output=await invoke('js_read',{});
        if(output.includes('WASM_AGENT_TERMINAL_OK')) {
          assert.match(output,/WASM_AGENT_OS=Linux/);
          await page.evaluate(async()=>{
            harness.close();
            await harness.changePackage('unkernel',false);
            if(harness.packages().find(pkg=>pkg.id==='unkernel').enabled) throw Error('Plugin did not stop');
            await harness.changePackage('unkernel',null);
          });
          console.log('PASS: unmodified upstream unkernel terminal executes Linux command via agent tools');
          await install('unkernel',localPackage,installManifest);
          await page.evaluate(()=>harness.close());
          const oldManifest=JSON.parse(JSON.stringify(terminal));
          delete oldManifest.workspaceMethods.js_execute;
          oldManifest.tools=oldManifest.tools.filter(tool=>tool.name!=='js_execute');
          const before=await page.evaluate(async old=>{
            await harness.updateWorkspaceManifest('unkernel',old);
            const row=harness.packages().find(row=>row.id==='unkernel');
            return {path:row.workspaceManifest,revision:row.revision,hasExecute:row.tools.some(tool=>tool.name==='js_execute')};
          },oldManifest);
          assert.equal(before.hasExecute,false);
          const badManifest=JSON.parse(JSON.stringify(terminal));
          badManifest.workspaceAssets[0].sha256='0'.repeat(64);
          await assert.rejects(page.evaluate(value=>harness.updateWorkspaceManifest('unkernel',value),badManifest),/SHA-256 mismatch/);
          assert.equal(await page.evaluate(()=>harness.packages().find(row=>row.id==='unkernel').revision),before.revision);
          const requestsBefore=network.length;
          await page.evaluate(async value=>{let dir=await navigator.storage.getDirectory();for(const part of ['wasm-agent','workspace','update-fixture'])dir=await dir.getDirectoryHandle(part,{create:true});const handle=await dir.getFileHandle('manifest.json',{create:true});const out=await handle.createWritable();await out.write(JSON.stringify(value));await out.close();},terminal);
          const update=await page.evaluate(()=>harness.call('wasm_ui_plugin__update',{id:'unkernel',source:'/workspace/update-fixture/manifest.json'},'builtin:plugin-management:1'));
          assert.equal(update.updated,true);
          const after=await page.evaluate(()=>{const row=harness.packages().find(row=>row.id==='unkernel');return {path:row.workspaceManifest,revision:row.revision,hasExecute:row.tools.some(tool=>tool.name==='js_execute')};});
          assert.equal(after.path,before.path);
          assert.notEqual(after.revision,before.revision);
          assert.equal(after.hasExecute,true);
          assert.equal(network.slice(requestsBefore).some(path=>path.startsWith('official/')),false);
          console.log('PASS: manifest-only update preserves installed assets and enables new tools');
          await page.evaluate(()=>harness.open('unkernel'));
          const revision=await page.evaluate(()=>harness.packages().find(row=>row.id==='unkernel').revision);
          for(let n=0;n<80;n++) {
            const state=await page.evaluate(revision=>harness.call('wasm_ui_unkernel__js_read',{},revision),revision);
            if(state.includes('base ~ #'))break;
            if(n===79)throw Error('Builtin shell did not become ready: '+state.slice(-500));
            await new Promise(resolve=>setTimeout(resolve,250));
          }
          await page.evaluate(revision=>harness.call('wasm_ui_unkernel__js_execute',{text:"uname -s | sed 's/^/BUILTIN_OS=/'"},revision),revision);
          let out='';
          for(let n=0;n<30 && !out.includes('BUILTIN_OS=Linux');n++) {
            await new Promise(resolve=>setTimeout(resolve,250));
            out=await page.evaluate(revision=>harness.call('wasm_ui_unkernel__js_read',{},revision),revision);
          }
          assert.match(out,/BUILTIN_OS=Linux/);
          console.log('PASS: agent updates a workspace package and runs a terminal command');
          return;
        }
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      throw Error('unkernel terminal did not show command result');
    }
  } finally {await context?.close();await browser?.close();for(const socket of upgradedSockets)socket.destroy();server.close();artifacts?.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
