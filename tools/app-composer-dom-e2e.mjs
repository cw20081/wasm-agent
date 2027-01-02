// Optional real-WASM UI integration for environments where Chromium cannot
// start. Only browser DOM/OPFS/Worker wrappers, speech APIs and the provider
// HTTP response are fixtures; HtmlApp, the Browser Client, agent and tools
// come from the real build. Run npm --prefix app ci and npm --prefix app run
// build, then set DIST to a directory containing runtime/{browser_client,
// agent_runtime}.{js,wasm} and JSDOM_PACKAGE to jsdom's lib/api.js. This
// test does not replace screen/layout, browser permission or speech tests.
// Node 24+; jsdom 31.x (test-only, no production dependency).
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import os from 'node:os';
import {createRequire} from 'node:module';
import {Worker as NodeWorker} from 'node:worker_threads';
import assert from 'node:assert/strict';
const repo=fileURLToPath(new URL('../',import.meta.url));
const dist=path.resolve(process.env.DIST||path.join(repo,'app'));
const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'app-composer-dom-'));
const requireApp=createRequire(path.join(repo,'app','package.json'));
await requireApp('esbuild').build({
  stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {HtmlApp} from './src-web/html-app.jsx';
    export const mount=(AcpClient,i18n)=>{const root=createRoot(document.getElementById('root'));root.render(<HtmlApp AcpClient={AcpClient} i18n={i18n}/>);return root;};`,
    resolveDir:path.join(repo,'app'),sourcefile:'app-composer-dom-entry.jsx',loader:'jsx'},
  bundle:true,format:'esm',platform:'browser',loader:{'.txt':'text'},outfile:path.join(scratch,'html-app.mjs'),
});
let calls=[],builds=[],cursor=0,dest;
const files=()=>[['APP.md','# UI tested\n- [x] Build\n~~~flow\n[{"kind":"ui","label":"Request"},{"kind":"result","label":"Result"}]\n~~~\n{{include index.html}}'],['index.html','<!doctype html><html><body><h1>UI verified</h1></body></html>']];
const server=http.createServer(async(req,res)=>{
 const chunks=[];for await(const b of req)chunks.push(b);
 const url=new URL(req.url,'http://localhost');
 if(req.method==='GET')return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:'fixture',object:'model'},{id:'fixture-next',object:'model'}]}));
 const body=JSON.parse(Buffer.concat(chunks).toString()||'{}');calls.push(body);const all=JSON.stringify(body.messages);
 const current=[...all.matchAll(/Destination: (app\/[a-f0-9]+\/APP\.md)/g)].at(-1)?.[1];
 let delta,finish;
 if(current){
  if(!cursor){dest=current;builds.push(body.messages.at(-1));}
  const f=files().at(cursor++);
  if(f){delta={role:'assistant',tool_calls:[{index:0,id:'call'+calls.length,type:'function',function:{name:'write_file',arguments:JSON.stringify({path:dest.replace('APP.md',f[0]),content:f[1]})}}]};finish='tool_calls';}
  else{delta={role:'assistant',content:'Built the app.'};finish='stop';cursor=0;}
 }else{delta={role:'assistant',content:'Regular reply'};finish='stop';}
 res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason:finish}]})+'\n\ndata: [DONE]\n\n');
});
await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
const base='http://127.0.0.1:'+server.address().port;
console.log('Fake provider HTTP service',base);
globalThis.window=globalThis;globalThis.self=globalThis;
globalThis.Window=class {static [Symbol.hasInstance](o){return o===globalThis;}};
globalThis.location=new URL(base+'/index.html');
const {JSDOM}=await import(process.env.JSDOM_PACKAGE?pathToFileURL(path.resolve(process.env.JSDOM_PACKAGE)).href:'jsdom');
const dom=new JSDOM('<!doctype html><html data-ui="html"><body><div id="root"></div></body></html>',{url:location.href,pretendToBeVisual:true});
const win=dom.window;
globalThis.document=win.document;
for(const name of ['HTMLElement','HTMLInputElement','HTMLTextAreaElement','HTMLButtonElement','HTMLSelectElement','HTMLDialogElement','HTMLIFrameElement','HTMLFormElement','Element','Node','MutationObserver','KeyboardEvent','MouseEvent','CustomEvent','DOMParser','SVGElement','Document','HTMLUnknownElement'])if(win[name])globalThis[name]=win[name];
globalThis.getComputedStyle=win.getComputedStyle.bind(win);
globalThis.requestAnimationFrame=win.requestAnimationFrame.bind(win);
globalThis.cancelAnimationFrame=win.cancelAnimationFrame.bind(win);
globalThis.matchMedia=()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}});
globalThis.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};
globalThis.IntersectionObserver=class{observe(){}unobserve(){}disconnect(){}};
globalThis.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
globalThis.HTMLDialogElement.prototype.close=function(){this.open=false;};
globalThis.HTMLElement.prototype.scrollIntoView=function(){};
globalThis.HTMLElement.prototype.scrollTo=function(){};
globalThis.innerWidth=1280;globalThis.innerHeight=800;
globalThis.HTMLElement.prototype.getBoundingClientRect=function(){return {x:0,y:0,top:0,left:0,right:300,bottom:100,width:300,height:100};};
Object.defineProperty(globalThis.navigator,'locks',{configurable:true,value:{request:async (...args)=>args.at(-1)({name:args[0]})}});
globalThis.CSS={escape:x=>x,supports:()=>false};
globalThis.SpeechRecognition=class{start(){}stop(){this.onend?.();}};
globalThis.SpeechSynthesisUtterance=class{};
globalThis.speechSynthesis={cancel(){},getVoices(){return[]},speak(){}};

globalThis.confirm=()=>false;
const target=new EventTarget();
globalThis.addEventListener=target.addEventListener.bind(target);
globalThis.removeEventListener=target.removeEventListener.bind(target);
globalThis.dispatchEvent=event=>{try{return target.dispatchEvent(event)}catch{return win.dispatchEvent(event)}};
const local=new Map();
Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>local.get(k)??null,setItem:(k,v)=>local.set(k,String(v)),removeItem:k=>local.delete(k)}});
const missing=()=>new DOMException('not found','NotFoundError');
class Dir {
 constructor(name){this.name=name;this.kind='directory';this.entries=new Map();}
 async getDirectoryHandle(name,opts){let f=this.entries.get(name);if(!f&&opts?.create){f=new Dir(name);this.entries.set(name,f);}if(!f)throw missing();return f;}
 async getFileHandle(name,opts){let f=this.entries.get(name);if(!f&&opts?.create){f=new F(name);this.entries.set(name,f);}if(!f)throw missing();return f;}
 async removeEntry(name){if(!this.entries.delete(name))throw missing();}
 values(){return this.entries.values();}
}
class F {
 constructor(name){this.name=name;this.kind='file';this.data=new Uint8Array();}
 async getFile(){return new File([this.data],this.name);}
 async createWritable(){let buf=this.data;return {write:async val=>{buf=typeof val==='string'?new TextEncoder().encode(val):Uint8Array.from(val);},close:async()=>{this.data=buf;},abort:async()=>{}};}
}
const root=new Dir('');
Object.defineProperty(globalThis.navigator,'storage',{value:{getDirectory:async()=>root,persisted:async()=>true,persist:async()=>true,estimate:async()=>({usage:1234,quota:100000000})}});
class WebWorker extends EventTarget{
 constructor(url){super();this.worker=new NodeWorker(new URL('./app-composer-host-worker.mjs',import.meta.url),{workerData:{dist}});this.worker.on('message',data=>this.dispatchEvent(new MessageEvent('message',{data})));this.worker.on('error',error=>{console.error('Worker error',error);this.dispatchEvent(new Event('error'));});}
 postMessage(data){this.worker.postMessage(data);}
 terminate(){this.worker.terminate();}
}
globalThis.Worker=WebWorker;
// No browser extension/tools or external data grants. Only the fixture
// HTTP origin is approved. These are browser-host shims, not route logic.
globalThis.wasmAgentAuthorizeNetwork=async u=>{if(new URL(u).origin!==base)throw Error('Unapproved destination');};
globalThis.wasmAgentAuthorizeBrowserOrigin=async()=>{throw Error('No browser control in fixture')};
globalThis.wasmAgentBrowserOrigins=()=>JSON.stringify({origins:[]});
globalThis.wasmAgentJavaScriptEnabled=()=>false;
globalThis.wasmAgentUiTools=async()=>JSON.stringify([]);
globalThis.wasmAgentSetJavaScriptEnabled=async()=>{};
globalThis.wasmAgentBackgroundRequest=async()=>JSON.stringify({jobs:[]});
let c;
const originalFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{const url=typeof input==='string'?input:input.url||input.href;if(new URL(url).origin!==base)throw Error('External fetch blocked in fixture: '+url);return originalFetch(input,init);};

let ui;
const wait=async (fn,label='condition')=>{for(let i=0;i<300;i++){const r=fn();if(r)return r;await new Promise(r=>setTimeout(r,20));}throw Error('Timeout '+label+' DOM '+document.body.innerText?.slice(-1000)+' errors '+document.querySelector('.ui-error')?.textContent);};
const click=async selector=>{const e=await wait(()=>document.querySelector(selector),selector);e.click();return e;};
const input=async(selector,value)=>{const e=await wait(()=>document.querySelector(selector),selector);const proto=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:e.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,value);e.dispatchEvent(new win.Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}));await new Promise(r=>setTimeout(r,25));return e;};
try {
 const {default:init,AcpClient}=await import(pathToFileURL(path.join(dist,'runtime/browser_client.js')).href);
 await init({module_or_path:await fs.readFile(path.join(dist,'runtime/browser_client_bg.wasm'))});
 const cfg=JSON.stringify({kind:'openai',base_url:base+'/main/v1',model:'fixture',requires_auth:true,context_limit:24576,max_tokens:2048});
 const setup=JSON.parse(await AcpClient.setupVault(cfg,'fixture-api-key','Default',true));
 const real=AcpClient.unlockRecovery.bind(AcpClient);
 // Capture the actual WASM client; only host DOM/storage are emulated.
 AcpClient.unlockRecovery=async key=>{c=await real(key);return c;};
 const labels=JSON.parse(await fs.readFile(path.join(repo,'crates/ui-i18n/locales/en.json'),'utf8'));
 const i18n={t:(key,args)=>Object.entries(args||{}).reduce((s,[k,v])=>s.replaceAll('{'+k+'}',String(v)),labels[key]||key),setLocale(){},currentLocale:()=>'en',searchTerms:()=>[]};
 const {mount}=await import(pathToFileURL(path.join(scratch,'html-app.mjs')).href);ui=mount(AcpClient,i18n);
 await input('#key',setup.recovery);await click('#recovery');await wait(()=>document.querySelector('.composer #prompt')&&!document.querySelector('#workspace').hidden,'unlock');
 console.log('UI unlocked with actual WASM');
 // Inspect the real model settings, not a mocked settings endpoint.
 await click('#settings-toggle');
 const modelTab=await wait(()=>[...document.querySelectorAll('[role="tab"]')].find(e=>e.textContent.trim()==='Models'),'models tab');
 modelTab.click();
 await wait(()=>document.querySelector('#settings .settings-block'),'settings loaded');
 const system=await wait(()=>Array.from(document.querySelectorAll('.settings-block')).find(e=>e.textContent.includes(labels['ui.system_one.title'])&&e.querySelector('input[type="checkbox"]')),'System 1 settings');
 assert.equal(document.querySelector('.system-one-model-inventory'),null,'System 1 off: no independent route controls');
 const changeProvider=system.querySelector('select');
 const profile=Array.from(changeProvider.options).find(x=>x.value);
 Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(changeProvider,profile.value);
 changeProvider.dispatchEvent(new win.Event('change',{bubbles:true}));
 const enabled=system.querySelector('input[type="checkbox"]');if(!enabled.checked)enabled.click();
 const saveSystem=()=>Array.from(system.querySelectorAll('button')).find(b=>b.textContent.trim()===labels['ui.save.dba44ed3']);
 await wait(()=>saveSystem()&&!saveSystem().disabled,'enable System 1 save');saveSystem().click();
 const routePanel=await wait(()=>document.querySelector('.system-one-model-inventory'),'inventory appears after System 1 saved');
 const add=await wait(()=>Array.from(routePanel.querySelectorAll('button')).find(b=>b.textContent.trim()===labels['ui.routes.add_candidate']),'add candidate button');assert.equal(routePanel.querySelector('input[type="checkbox"]'),null,'no independent enable toggle');add.click();
 const routeProfile=await wait(()=>routePanel.querySelector('select'),'candidate profile');
 const candidateProfile=Array.from(routeProfile.options).find(x=>x.value);
 Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(routeProfile,candidateProfile.value);
 routeProfile.dispatchEvent(new win.Event('change',{bubbles:true}));
 const routeModel=await wait(()=>Array.from(routePanel.querySelectorAll('input')).find(x=>x.type==='text'&&x.value==='fixture'),'exact route model field');
 assert.ok(routeModel.required);
 assert.ok(routePanel.textContent.includes(labels['ui.routes.capability.toolCalling']));
 assert.ok(routePanel.textContent.includes(labels['ui.routes.rating.coding']));
 system.querySelector('input[type="checkbox"]').click();
 await wait(()=>!document.querySelector('.system-one-model-inventory'),'hide inventory');
 saveSystem().click();
 for(let i=0;i<100;i++){if(!JSON.parse(await c.request('_wasm_agent/settings/system-one',JSON.stringify({action:'get'}))).enabled)break;await new Promise(resolve=>setTimeout(resolve,30));}
 assert.equal(JSON.parse(await c.request('_wasm_agent/settings/system-one',JSON.stringify({action:'get'}))).enabled,false);
 await click('#settings-close');await wait(()=>document.querySelector('#settings-toggle')?.getAttribute('aria-expanded')==='false','close settings');
 console.log('PASS: no independent route toggle, exact model inventory expands only with enabled System 1, relative ratings exposed');

 const signature=()=>[...document.querySelector('.composer .controls').querySelectorAll('button,select')].map(e=>({id:e.id.startsWith('mantine-')?'popover':e.id,aria:e.getAttribute('aria-label'),type:e.tagName,options:e.tagName==='SELECT'?[...e.options].map(o=>o.value):undefined}));
 const normal=signature();console.log('normal',normal);
 await input('#prompt','/skill mini-app');await click('#send');
 await wait(()=>document.querySelector('.app-designer')&&document.querySelector('.design-composer #prompt')&&!document.querySelector('.design-composer #prompt').disabled,'designer');
 assert.equal(document.querySelectorAll('#prompt').length,1);
 const designer=signature();console.log('designer',designer);assert.deepEqual(designer,normal);
 // Compare actual menus and mode; model selection is a user-owned /model command.
 await click('.design-composer .model-menu-trigger');await wait(()=>document.querySelector('#model'),'model');
 console.log('model menu',document.querySelector('#model').value,'effort options',document.querySelector('#effort')?.options.length);
 assert.ok(document.querySelector('#effort'));
 await input('#model','fixture-next');document.querySelector('#model').dispatchEvent(new win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await wait(()=>document.querySelector('.model-menu-trigger')?.textContent.includes('fixture-next'),'model apply');
 await wait(()=>JSON.parse(c.publicConfig()).model==='fixture-next'&&!document.querySelector('#mode').disabled,'actual model applied');
 await wait(()=>!document.querySelector('#mode').disabled,'mode available');
 await input('#mode','auto');console.log('after mode',JSON.parse(c.state()).mode,document.querySelector('#mode').value);await wait(()=>JSON.parse(c.state()).mode==='auto','mode auto');
 await input('#prompt','Build a real shared composer test');
 // Stage an actual file via the shared paste control.
 const p=new win.Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(p,'clipboardData',{value:{items:[],getData:()=> 'X'.repeat(10001)}});
 document.querySelector('#prompt').dispatchEvent(p);
 await wait(()=>document.querySelector('.queued-attachments .attachment-card'),'attachment');
 await click('.design-send');
 // jsdom does not navigate or execute iframe srcdoc. Verify the real build
 // produced its preview, then model only the opaque guest startup event at
 // the existing browser-host boundary. Real Chromium E2E covers execution.
 const frame=await wait(()=>{
  const frame=document.querySelector('.design-canvas iframe');
  const test=document.querySelector('.design-test');
  return frame?.srcdoc.includes('UI verified')&&test&&!test.disabled?frame:null;
 },'built preview');
 const launch=document.querySelector('.design-launch');
 assert.equal(launch.disabled,true,'no guest startup report: Launch stays disabled');
 const wrapper=new DOMParser().parseFromString(frame.srcdoc,'text/html');
 const guestMarkup=wrapper.querySelector('iframe[data-preview-guest]');
 assert.ok(guestMarkup,'real preview must contain the guarded guest');
 const guestSource=guestMarkup.getAttribute('srcdoc');
 const probeScript=new DOMParser().parseFromString(guestSource,'text/html').querySelector('script')?.textContent;
 const probeId=probeScript?.match(/\}\)\("([0-9a-f-]{36})",true\)$/i)?.[1];
 assert.ok(probeId,'current preview startup probe');
 // jsdom's outer document is empty (srcdoc unsupported). Provide the
 // child browsing context, without executing or changing the app.
 let guest=frame.contentDocument.querySelector('iframe[data-preview-guest]');
 if(!guest){
  guest=frame.contentDocument.createElement('iframe');
  guest.setAttribute('data-preview-guest','');
  frame.contentDocument.body.append(guest);
 }
 assert.ok(guest.contentWindow);
 const report=(id,source,origin='null')=>{
  const event=new Event('message');
  Object.defineProperties(event,{
   data:{value:{type:'design-startup',id,kind:'ready',line:0}},
   source:{value:source},origin:{value:origin},
  });
  globalThis.dispatchEvent(event);
 };
 report('wrong-probe',guest.contentWindow);
 report(probeId,frame.contentWindow);
 report(probeId,guest.contentWindow,location.origin);
 await new Promise(resolve=>setTimeout(resolve,40));
 assert.equal(launch.disabled,true,'wrong probe, frame or origin must not enable Launch');
 report(probeId,guest.contentWindow);
 await wait(()=>!document.querySelector('.design-launch').disabled,'build finished with matching guest report');
 console.log('Built',builds[0]);assert.match(JSON.stringify(builds[0]),/Build a real shared composer test/);assert.match(JSON.stringify(builds[0]),/workspace\/uploads\/pasted-/);assert.equal(builds.length,1);
 assert.equal(document.querySelectorAll('.queued-attachments .attachment-card').length,0);
 await input('#prompt','Designer pending draft');await click('.design-back');await wait(()=>!document.querySelector('.app-designer')&&document.querySelector('#prompt'),'return');
 assert.equal(document.querySelector('#prompt').value,'');
 console.log('PASS: exact composer controls, model/effort popup, mode, staged attachment, real WASM build, return draft isolation');
}catch(error){console.error(error);console.error('Visible error:',document.querySelector('.ui-error')?.textContent||document.querySelector('.design-log')?.textContent||'none');process.exitCode=1;}
finally{ui?.unmount();try{await c?.close()}catch{}server.close();dom.window.close();await fs.rm(scratch,{recursive:true,force:true});setTimeout(()=>process.exit(process.exitCode||0),100);}
