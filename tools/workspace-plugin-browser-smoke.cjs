const assert=require('node:assert/strict');
const fs=require('node:fs');
const paths=require('node:path');
const http=require('node:http');
const {createHash}=require('node:crypto');
const {zipSync}=require('../app/node_modules/fflate');
const esbuild=require('../app/node_modules/esbuild');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const sql=process.env.SQLJS_DIST;
if(!sql)throw Error('Set SQLJS_DIST to the official sql.js distribution directory');
const compiled=paths.resolve('app/generated');
const files=new Map();
const add=(dest,src)=>files.set(dest,fs.readFileSync(src));
for(const name of ['index.html','panel.js'])add(name,'tools/tests/sqljs-ui/'+name);
for(const name of ['sql-wasm.js','sql-wasm.wasm'])add(name,paths.join(sql,name));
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
  bindToolHost(async ({pkg,tool},args,signal)=>(await awaitToolPort(pkg,signal))(tool.name,args,signal));
  const root=createRoot(document.getElementById('root')), states={}, launch={};
  const client={pluginState:id=>states[id] || '{}',savePluginState:(id,value)=>{states[id]=value;},
    pluginLaunch:id=>JSON.stringify(launch[id] || {})};
  globalThis.harness={packages,changePackage,installPackageSource,updateWorkspaceManifest,setPackageSandbox,async installFile(source){
    const pkg=await installPackage({file:new File([source],'manifest.json',{type:'application/json'})});
    this.open(pkg.id);return pkg;
  },installManifestFile(source){
    return installPackage({file:new File([source],'manifest.json',{type:'application/json'})});
  },call(name,args,revision,activeFolder){
    return wasmAgentUiTools(JSON.stringify({action:'call',name,arguments:args,revision}),AbortSignal.timeout(60000),activeFolder).then(JSON.parse);
  },open(id,visible,generation,settings){
    const selected=packages().find(pkg=>pkg.id===id);
    if(settings)launch[id]=settings;
    root.render(<MantineProvider><ToolPanel client={client} tr={value=>value} locale="en" workspace="test" selected={selected} visible={visible} generation={generation} packages={[selected]} onClose={()=>root.render(null)} /></MantineProvider>);
  },close(){root.render(null);}};
`},bundle:true,format:'iife',write:false}).outputFiles[0].contents;
const mime={html:'text/html',js:'text/javascript',json:'application/json',wasm:'application/wasm',css:'text/css'};
const network=[];
const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname.slice(1);
  network.push(path);
  res.setHeader('Content-Type',mime[path.split('.').at(-1)] || 'text/html');
  if (!process.env.NO_CROSS_ORIGIN_ISOLATION) {
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  }
  if (upstream && path.startsWith('official/') && (process.env.SOURCE_LOCAL || terminal.workspaceAssets.some(entry=>entry.path===path.slice(9))))
    return res.end(fs.readFileSync(paths.join(upstream,path.slice(9))));
  if(path==='plugin-frame.html')return res.end(fs.readFileSync(paths.join(compiled,path)));
  if(path==='fixture.js')return res.end(fixture);
  if(path==='chatgpt-plan.js')return res.end(fs.readFileSync('app/js/chatgpt-plan.js'));
  if (['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js'].includes(path))
    return res.end(fs.readFileSync('app/js/'+path));
  if (['runtime/ui-plugin/browser-ui.js','runtime/ui-plugin/browser-ui.core.wasm'].includes(path))
    return res.end(fs.readFileSync('app/'+path));
  if(path==='download/manifest.json')return res.end(JSON.stringify({...manifest,id:'download_sql',workspaceAssets:[...files.keys()]}));
  if(path==='download/archive-manifest.json')return res.end(JSON.stringify({...manifest,id:'archive_sql',workspaceArchives:[{url:'package.zip',format:'zip',sha256:archiveHash,stripPrefix:'package/'}]}));
  if(path==='download/package.zip'){res.setHeader('Content-Type','application/zip');return res.end(archiveBytes);}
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
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'");
  res.end('<!doctype html><div id="root"></div><script src="/chatgpt-plan.js"></script><script src="/fixture.js"></script>');
});
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const artifacts=process.env.REAL_EXTENSION ? http.createServer(server.listeners('request')[0]) : null;
  if(artifacts)await new Promise(resolve=>artifacts.listen(0,'127.0.0.1',resolve));
  let browser,context;
  try {
    if(artifacts) {
      const extension=paths.resolve('extension');
      context=await chromium.launchPersistentContext('',{executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
    } else browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox']});
    const page=await (context || browser).newPage();
    page.on('console',event=>{if(event.type()==='error')console.error(event.text());});
    page.on('pageerror',error=>console.error(error));
    await page.goto('http://127.0.0.1:'+server.address().port);
    const catalog=await page.evaluate(()=>harness.call('wasm_ui_plugin__catalog',{},'builtin:plugin-management:1'));
    assert(Array.isArray(catalog.installed)); assert(!catalog.bundled?.some(row=>row.id==='unkernel'));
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
    if(process.env.TERMINAL_MANIFEST) {
      if(artifacts) await page.evaluate(()=>{globalThis.wasmAgentCompanions={extension:true};});
      const source=JSON.parse(fs.readFileSync('examples/unkernel-workspace/manifest.json','utf8'));
      if(process.env.UNKERNEL_SDK_ARCHIVE) {
        const origin=artifacts?'http://127.0.0.1:'+artifacts.address().port:page.url();
        source.workspaceArchives[0].url=new URL('/official-sdk.tgz',origin).href;
        if(process.env.UNKERNEL_WEB_DIR)source.workspaceArchives[1].url=new URL('/official-smp.wasm.gz',origin).href;
        if(process.env.UNKERNEL_WEB_DIR)for(const asset of source.workspaceAssets)if(asset.path.startsWith('distros/'))asset.url=new URL('/official-'+asset.path.slice(8),origin).href;
        if(process.env.XTERM_ARCHIVE)source.workspaceArchives[2].url=new URL('/xterm.tgz',origin).href;
        if(process.env.XTERM_FIT_ARCHIVE)source.workspaceArchives[3].url=new URL('/xterm-fit.tgz',origin).href;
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
    const panel=page.frameLocator('.workspace-editor-panel iframe');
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
    let pkg=await install('sqlite',files,manifest);
    const frame=page.frameLocator('iframe');
    await frame.locator('textarea').fill('SELECT 6 * 7 AS answer');
    await frame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_workspace_sql__js_read',{},pkg.revision),pkg),/42/);
    pkg=await page.evaluate(()=>{harness.close();harness.setPackageSandbox('workspace_sql',false);harness.open('workspace_sql');return harness.packages().find(row=>row.id==='workspace_sql');});
    await frame.locator('textarea').fill('SELECT 42 AS answer');
    await frame.locator('button').click();
    assert.match(await page.evaluate(pkg=>harness.call('wasm_ui_workspace_sql__js_read',{},pkg.revision),pkg),/42/);
    assert.equal(await frame.locator('body').evaluate(()=>self.origin===location.origin && self.origin!=='null'),true);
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
    const archiveFrame=page.frameLocator('iframe');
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
      const terminalFrame=page.frameLocator('iframe');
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
  } finally {await context?.close();await browser?.close();server.close();artifacts?.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
