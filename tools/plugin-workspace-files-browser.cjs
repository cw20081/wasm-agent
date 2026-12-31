// Chromium regression: actual Settings consent, FSA workspace, opaque frame and Worker.
// Vault storage and selected local folder are injected; the bridge, UI, file bytes,
// registry and worker are real. No model inference is claimed by this transport test.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright'),esbuild=require('../app/node_modules/esbuild');
const base=path.resolve(__dirname,'../app/src-web');
const guest=`<output></output><script>
(async()=>{try{
 const f=await wasmAgentWorkspaceFiles.open(wasmAgentLaunchConfig.path);
 const worker=new Worker(URL.createObjectURL(new Blob(["onmessage=async({data:f})=>postMessage([f.name,f.size,Array.from(new Uint8Array(await f.slice(-2).arrayBuffer())),typeof f.createWritable])"],{type:'text/javascript'})));
 const result=new Promise((r,j)=>{worker.onmessage=e=>r(e.data);worker.onerror=j;});worker.postMessage(f);
 const out=await result;worker.terminate();
 try{await wasmAgentWorkspaceFiles.open('/workspace/models/B.gguf');out.push(false);}catch{out.push(true);}
 document.querySelector('output').textContent=JSON.stringify(out);
}catch(e){document.querySelector('output').textContent=String(e);}})();
</script>`;
const host=esbuild.buildSync({stdin:{resolveDir:base,loader:'jsx',contents:`
import React from 'react';import {createRoot} from 'react-dom/client';import {MantineProvider} from '@mantine/core';
import {workspaceTransition} from './workspace-transition.mjs';
import {ToolPackages} from './tool-packages.jsx';import {packages,workspaceModelReader,bindPluginVault} from './tool-registry.js';
import {pinWorkspaceFiles,grantWorkspaceFiles,revokeWorkspaceFiles,workspaceFilePaths,workspaceReader} from './plugin-workspace-reader.mjs';
import {mountWorkspacePlugin,pluginFrameBlobUrl} from './workspace-plugin.js';import {sendPluginFile} from './plugin-file-exchange.js';
const name='rdr',path='/workspace/models/A.gguf',cfg={path},key='wasm-agent-ui-tools-v1';
let saved='{}',folder,pkg,h,root,reader;const recorded={},abort=new AbortController();
const client={localWorkspaceFolder:()=>folder,pluginLaunch:()=>saved,savePluginLaunch:(_,raw)=>saved=raw};
const denied=async fn=>{try{await fn();return false;}catch{return true;}};
const app=createRoot(document.getElementById('root')),tr=(key,args)=>args?.paths?key+' '+args.paths:key;
globalThis.prepare=async()=>{
 root=await(await navigator.storage.getDirectory()).getDirectoryHandle('owned-workspace',{create:true});folder=root;
 const dir=await root.getDirectoryHandle('models',{create:true});h=await dir.getFileHandle('A.gguf',{create:true});
 const w=await h.createWritable(),block=new Uint8Array(1024*1024).fill(0x41);
 for(let i=0;i<101;i++)await w.write(block);await w.write(new Uint8Array([87,51]));await w.close();
 const file=await h.getFile();recorded.size=file.size;
 try{await sendPluginFile(()=>{},'A.gguf',file);}catch(e){recorded.legacyLimit=e.message;}
 const row={manifestVersion:2,id:name,version:'1.0.0',name:'Model reader',view:'index.html',bridge:'javascript',
   componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',workspaceManifest:'/workspace/reader/manifest.json',
   workspaceIntegrity:'0'.repeat(64),revision:'one',enabled:true,workspaceLaunchDefaults:{},workspaceReadOnlyFiles:true,
   tools:[{name:'js_read',description:'Read model',inputSchema:{type:'object'},outputSchema:{type:'string'}}]};
 localStorage.setItem(key,JSON.stringify([row]));pkg=packages().find(x=>x.id===name);
 if(!pkg)throw Error('Fixture registry row rejected');
 bindPluginVault(client);app.render(<MantineProvider><ToolPackages tr={tr} rows={[pkg]} client={client}/></MantineProvider>);
 recorded.noGrant=await denied(()=>workspaceModelReader(client,pkg,abort.signal)(path));
 recorded.traversal=await denied(()=>workspaceFilePaths({path:'/workspace/a/../b'}));
 recorded.secretIgnored=!workspaceFilePaths({ref:'!secret.model'}).length;
 return recorded;
};
globalThis.mountModel=async()=>{
 reader=workspaceModelReader(client,pkg,abort.signal);
 const frame=document.createElement('iframe');
 const loaded=new Promise(r=>frame.onload=r);frame.src=await pluginFrameBlobUrl(abort.signal);document.body.append(frame);await loaded;
 await mountWorkspacePlugin(frame,{entry:'index.html',files:[{path:'index.html',file:new Blob([GUEST],{type:'text/html'})}]},AbortSignal.timeout(15000),null,cfg,{pkg,signal:abort.signal,readWorkspaceFile:reader});
};
globalThis.check=async()=>{
 const read=()=>workspaceModelReader(client,pkg,abort.signal);
 recorded.other=await denied(()=>reader('/workspace/models/B.gguf'));
 recorded.otherClient=await denied(()=>workspaceModelReader({...client},pkg,abort.signal)(path));
 recorded.otherRevision=await denied(()=>workspaceModelReader(client,{...pkg,revision:'other'},abort.signal)(path));
 const orig=localStorage.getItem(key),r=JSON.parse(orig);r[0].enabled=false;localStorage.setItem(key,JSON.stringify(r));
 recorded.disabled=await denied(()=>reader(path));localStorage.setItem(key,orig);
 const old=saved;saved='{}';recorded.configChanged=await denied(()=>reader(path));saved=old;
 folder=await root.getDirectoryHandle('models');recorded.otherRoot=await denied(()=>reader(path));folder=root;
 const w=await h.createWritable();await w.write('updated');await w.close();recorded.modified=await denied(()=>reader(path));
 const approve=async()=>grantWorkspaceFiles(client,pkg,await pinWorkspaceFiles([path],root));
 await approve();recorded.oldFrame=await denied(()=>reader(path));
 const reader2=read();revokeWorkspaceFiles(client,pkg.id);recorded.revoked=await denied(()=>reader2(path));
 await approve();const reader3=read();revokeWorkspaceFiles(client);recorded.locked=await denied(()=>reader3(path));
 await approve();const reader4=read();
 const storage=await navigator.storage.getDirectory(),sameName=await (await storage.getDirectoryHandle('other-parent',{create:true})).getDirectoryHandle(root.name,{create:true});
 const replica=await storage.getDirectoryHandle(root.name);
 let changes=0;const select=to=>workspaceTransition(client,async()=>{folder=to;return root.name;},()=>true,()=>{revokeWorkspaceFiles(client);changes++;},()=>{});
 recorded.sameEntry=!(await select(replica)) && changes===0;
 recorded.sameNameTransition=await select(sameName) && changes===1;
 recorded.returnTransition=await select(root) && changes===2 && await denied(()=>reader4(path)) && await denied(()=>read()(path));
 await approve();const reader5=read();abort.abort();recorded.aborted=await denied(()=>reader5(path));
 return recorded;
};`.replace('GUEST',JSON.stringify(guest))},bundle:true,format:'iife',write:false}).outputFiles[0].contents;
const frame=esbuild.buildSync({entryPoints:[path.join(base,'plugin-frame.js')],loader:{'.txt':'text'},bundle:true,format:'iife',write:false}).outputFiles[0].text;
const frameHtml=fs.readFileSync(path.join(base,'../plugin-frame.html'),'utf8').replace('<!-- PLUGIN_BOOTSTRAP -->',()=>'<script>'+frame.replaceAll('</script','<\\/script')+'</script>');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/host.js'?'text/javascript':'text/html');res.end(req.url==='/plugin-frame.html'?frameHtml:req.url==='/host.js'?host:'<!doctype html><div id="root"></div><script src="/host.js"></script>');});
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
 try{
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage',...(process.env.CHROMIUM_SINGLE_PROCESS?['--single-process','--no-zygote']:[])]});
 const page=await browser.newPage();page.on('pageerror',e=>console.error(e.message));await page.goto('http://127.0.0.1:'+server.address().port);
 const start=await page.evaluate(()=>prepare());assert.equal(start.legacyLimit,'ui.tools.file_limit');
 await page.getByRole('button',{name:'ui.tools.launch_settings',exact:true}).click();
 await page.getByRole('textbox',{name:'ui.tools.launch_settings',exact:true}).fill(JSON.stringify({path:'/workspace/models/A.gguf'}));
 const consent=page.waitForEvent('dialog');const click=page.getByRole('button',{name:'ui.tools.launch_save'}).click();
 const dialog=await consent;assert.match(dialog.message(),/\/workspace\/models\/A\.gguf/);await dialog.accept();await click;
 await page.getByRole('button',{name:'ui.tools.launch_settings',exact:true}).waitFor();await page.evaluate(()=>mountModel());
 const out=page.frameLocator('iframe').frameLocator('iframe[data-plugin-guest]').locator('output');await out.filter({hasText:/.+/}).waitFor({timeout:15000});
 const raw=await out.textContent();assert.deepEqual(JSON.parse(raw),['A.gguf',101*1024*1024+2,[87,51],'undefined',true],raw);
 const result=await page.evaluate(()=>check());for(const [k,v] of Object.entries(result))if(!['size','legacyLimit'].includes(k))assert.equal(v,true,k);
 console.log('PASS selected workspace → Settings → opaque plugin → Worker',JSON.stringify(result));
 }finally{await browser?.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
