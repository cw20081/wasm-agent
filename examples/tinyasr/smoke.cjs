// Run from any directory after tools/build-ui.sh. Downloaded pinned assets
// are provided by the operator; no speech or credentials are sent anywhere.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const assert=require('node:assert/strict'),{execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'../..');
const esbuild=require(path.join(root,'app/node_modules/esbuild'));
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const fixtureDir=process.env.TINYASR_ASSETS;
if(!fixtureDir)throw Error('Set TINYASR_ASSETS to a directory containing the pinned engine, model(s), and VAD.');
const ui=process.env.TINYASR_UI_COMPONENT||path.join(root,'app/runtime/ui-plugin');
const manifest=JSON.parse(fs.readFileSync(path.join(__dirname,process.env.TINYASR_BOTH==='1'?'manifest.json':'manifest-en.json')));
const both=process.env.TINYASR_BOTH==='1';
const custom={languageModels:{en:'/workspace/models/english-custom.tzf.gz',zh:'/workspace/models/chinese-custom.tzf.gz'},vadPath:'/workspace/models/activity-custom.onnx.gz'};
const seeds=[['english-custom.tzf.gz','en-es-it-pt.tzf.gz','manifest-en.json'],['chinese-custom.tzf.gz','zh.tzf.gz','manifest-zh.json'],['activity-custom.onnx.gz','silero_vad.onnx.gz','manifest.json']];
const routes=new Map(),headers={'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'same-origin'};
if(both)for(const [dest,src,json] of seeds){
  const f=path.join(fixtureDir,src),a=JSON.parse(fs.readFileSync(path.join(__dirname,json))).workspaceAssets.find(x=>x.path===src);
  assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex'),a.sha256,src);
  routes.set('/seed/'+dest,f);
}
for(const a of manifest.workspaceAssets){
  const f=/^https:/.test(a.url)?path.join(fixtureDir,a.path):path.join(__dirname,a.path);
  assert.equal(require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex'),a.sha256,a.path);
  routes.set('/pkg/'+a.path,f);a.url='/pkg/'+a.path;
}
for(const n of ['javascript-plugin.js','javascript-plugin-start.js','wasm-tool-view.js','canvas-plugin.js','chatgpt-plan.js','network-policy.js'])
  routes.set('/'+n,path.join(root,'app/js',n));
routes.set('/pwa/network-policy.js',path.join(root,'app/pwa/network-policy.js'));
for(const n of ['browser-ui.js','browser-ui.core.wasm'])routes.set('/runtime/ui-plugin/'+n,path.join(ui,n));
const mountJs=esbuild.buildSync({entryPoints:[path.join(root,'app/src-web/plugin-frame.js')],loader:{'.txt':'text'},bundle:true,format:'iife',write:false}).outputFiles[0].text;
const frame=fs.readFileSync(path.join(root,'app/plugin-frame.html'),'utf8').replace('<!-- PLUGIN_BOOTSTRAP -->',()=>'<script>'+mountJs+'</script>');
const harness=esbuild.buildSync({stdin:{resolveDir:path.join(root,'app/src-web'),loader:'jsx',contents:`
 import React from 'react'; import {createRoot} from 'react-dom/client';
 import {MantineProvider} from '@mantine/core'; import {ToolPanel} from './tool-panel.jsx';
 import {installPackageSource,bindToolHost,packages} from './tool-registry.js'; import {awaitToolPort} from './tool-rpc.js';
 import {workspaceRoot} from './plugin-inspect.js';
 import {workspaceFilePaths,pinWorkspaceFiles,grantWorkspaceFiles,revokeWorkspaceFiles} from './plugin-workspace-reader.mjs';
 bindToolHost(async ({pkg,tool},args,signal)=>(await awaitToolPort(pkg,signal))(tool.name,args,signal));
 const root=createRoot(document.getElementById('root'));
 let saved='{}';
 const client={localWorkspaceFolder:()=>null,pluginState:()=>'{}',pluginLaunch:()=>saved,resolvePluginLaunch:(_id,v)=>v};
 window.test={install:()=>installPackageSource(location.origin+'/pkg/manifest.json'),async open(pkg,config){
   if(config){
     const workspace=await workspaceRoot(true), models=await workspace.getDirectoryHandle('models',{create:true});
     const paths=workspaceFilePaths(config);
     for(const p of paths){
       const name=p.split('/').pop(),handle=await models.getFileHandle(name,{create:true});
       const r=await fetch('/seed/'+name);if(!r.ok)throw Error('Local test fixture missing');
       await r.body.pipeTo(await handle.createWritable());
     }
     saved=JSON.stringify(config);
     grantWorkspaceFiles(client,pkg,await pinWorkspaceFiles(paths,workspace));
   }
   root.render(<MantineProvider><ToolPanel selected={pkg} packages={[pkg]} tr={k=>k} workspace="test" locale="en" visible client={client} onClose={()=>{}}/></MantineProvider>);
 },revoke:pkg=>revokeWorkspaceFiles(client,pkg.id),call:(pkg,args)=>wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_tinyasr__js_transcribe',arguments:args,revision:pkg.revision}),AbortSignal.timeout(120000)).then(JSON.parse)};
`},bundle:true,format:'iife',write:false}).outputFiles[0].contents;
const pageCsp=fs.readFileSync(path.join(root,'app/index.html'),'utf8').match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
let reads=0;
const server=http.createServer((req,res)=>{
 const p=req.url.split('?')[0];if(process.env.TINYASR_VERBOSE)console.info(req.method,p);const type={'.js':'text/javascript','.wasm':'application/wasm','.html':'text/html','.json':'application/json'}[path.extname(p)]||'application/octet-stream';
 if(p==='/'){res.writeHead(200,{...headers,'Content-Type':'text/html','Content-Security-Policy':pageCsp});return res.end('<div id="root"></div><script src="/chatgpt-plan.js"></script><script src="/network-policy.js"></script><script src="/harness.js"></script>');}
 res.setHeader('Content-Type',type);for(const [k,v] of Object.entries(headers))res.setHeader(k,v);
 if(p==='/pkg/manifest.json')return res.end(JSON.stringify(manifest));
 if(p==='/harness.js')return res.end(harness);
 if(p==='/plugin-frame.html')return res.end(frame);
 if(!routes.has(p)){res.statusCode=404;return res.end();}
 if(p.startsWith('/pkg/')||p.startsWith('/seed/'))reads++;
 fs.createReadStream(routes.get(p)).on('error',e=>res.destroy(e)).pipe(res);
});
const run=async()=>{
 const sample=execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i',"flite=text='Please open the window and read the next sentence':voice=slt",'-af','apad=pad_dur=1','-ar','16000','-ac','1','-f','s16le','pipe:1']);
 function wav(pcm){const w=Buffer.alloc(44+pcm.length); w.write('RIFF');w.writeUInt32LE(w.length-8,4);w.write('WAVEfmt ',8);w.writeUInt32LE(16,16);w.writeUInt16LE(1,20);w.writeUInt16LE(1,22);w.writeUInt32LE(16000,24);w.writeUInt32LE(32000,28);w.writeUInt16LE(2,32);w.writeUInt16LE(16,34);w.write('data',36);w.writeUInt32LE(pcm.length,40);pcm.copy(w,44);return w.toString('base64');}
 const args={audioBase64:wav(sample),mimeType:'audio/wav',language:'en-US'};
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,headless:true,args:['--no-sandbox','--disable-dev-shm-usage',...(process.env.CHROMIUM_SINGLE_PROCESS==='1'?['--single-process','--disable-gpu']:[])]});
 try {
   const page=await browser.newPage();page.on('pageerror',e=>console.error(e));page.on('console',e=>{if(e.type()==='error')console.error(e.text());});
   const origin='http://127.0.0.1:'+server.address().port, outbound=[];
   await page.route(/^https?:\/\//,route=>{if(new URL(route.request().url()).origin!==origin){outbound.push(route.request().url());return route.abort();}return route.continue();});
   await page.goto(origin);
   console.info('Installing pinned test package...');const pkg=await page.evaluate(()=>test.install());console.info('Installed; mounting...');assert.equal(pkg.id,'tinyasr');await page.evaluate(([p,c])=>test.open(p,c),[pkg,both?custom:null]);
   const call=arg=>page.evaluate(({pkg,arg})=>test.call(pkg,arg),{pkg,arg});const n=reads;
   const t=Date.now(),result=await call(args),ms=Date.now()-t;
   assert.equal(result.text.toLowerCase().replace(/[^a-z ]/g,''),'please open the window and read the next sentence');
   assert.equal(result.language,'en');assert.equal(result.words.length,9);assert(result.words.every(w=>w.start>=0 && w.end>=w.start));assert.equal(reads,n);
   const warmAt=Date.now();const warm=await call(args);assert.equal(warm.text,result.text);
   console.log(JSON.stringify({transcript:result.text,words:result.words.length,seconds:sample.length/32000,firstCallMs:ms,repeatMs:Date.now()-warmAt}));
   if(process.env.TINYASR_MANDARIN_SAMPLE){
     assert.equal(process.env.TINYASR_BOTH,'1');
     const src=fs.readFileSync(process.env.TINYASR_MANDARIN_SAMPLE);
     assert.equal(require('node:crypto').createHash('sha256').update(src).digest('hex'),'a1bd32dc78493c123f9625a66deee562aed2895f53fbc39f2cca3be7e6f4f20f','expected the documented public FunASR example');
     const pcm=execFileSync('ffmpeg',['-nostdin','-v','error','-i','pipe:0','-ar','16000','-ac','1','-f','s16le','pipe:1'],{input:src});
     const zh=await call({...args,audioBase64:wav(pcm),language:'zh-TW'});
     assert.equal(zh.language,'zh-Hant');console.log('Mandarin fixture:',zh.text);
     assert.match(zh.text,/體驗/);assert.match(zh.text,/語音識別/);
   }
   if(process.env.TINYASR_BOTH==='1'){const zh=await call({...args,audioBase64:wav(Buffer.alloc(32000)),language:'zh-TW'});assert.equal(zh.language,'zh-Hant');assert.equal(zh.text,'');console.log('Traditional-Chinese pack loaded; silence returned no text (not an accuracy test).');}
   await assert.rejects(()=>call({...args,mimeType:'audio/mpeg'}));
   await assert.rejects(()=>call({...args,audioBase64:'AAAA'}));
   if(both){await page.evaluate(p=>test.revoke(p),pkg);await assert.rejects(()=>call(args),/call_failed|workspace file|approv/i);console.log('Warm model cannot transcribe another clip after exact-file grant is revoked.');}
   assert.equal(reads,n);assert.deepEqual(outbound,[]);console.log('PASS pinned OPFS install, real sandboxed plugin RPC and local WASM, no asset re-download or external requests.');
 } finally {await browser.close();}
};
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
