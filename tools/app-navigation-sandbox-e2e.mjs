import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {previewDocument,previewWrapper} from '../app/src-web/preview.mjs';
import {stateScript} from '../app/src-web/app-shelf.mjs';
const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const canaries=[];
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  if(url.pathname==='/canary'){canaries.push(url.search);res.end('local canary');return}
  if(['/preview.mjs','/app-shelf.mjs'].includes(url.pathname)){
    res.writeHead(200,{'Content-Type':'text/javascript'}).end(await fs.readFile(new URL('../app/src-web'+url.pathname,import.meta.url)));
    return;
  }
  const [mode,kind]=url.pathname.slice(1).split('/');
  const dest='/canary?'+mode+'-'+kind;
  const source=kind==='meta'?'<meta http-equiv="refresh" content="0; URL='+dest+'">':
    kind==='js'?'<script>location.href='+JSON.stringify(dest)+'</script>':
    kind==='anchor'?'<a id="link" href="'+dest+'">Go</a><script>document.getElementById("link").click()</script>':
    kind==='ancestor'?'<script>try{parent.location.href='+JSON.stringify(dest)+'}catch{}</script>':
    kind==='data'?'<script>location.href="data:text/html,"+encodeURIComponent("<script>location.href="+JSON.stringify('+JSON.stringify(dest)+')+"<"+"/script>")</script>':
    kind==='blob'?'<script>location.href=URL.createObjectURL(new Blob(["<script>location.href="+JSON.stringify('+JSON.stringify(dest)+')+"<"+"/script>"],{type:"text/html"}))</script>':
    kind==='blank'?'<script>location.href="about:blank"</script>':
    '<button id="save" onclick="wasmAgentState.save({value:42});this.textContent=42">Save</button>';
  const wrapped=mode==='strict';
  const guest=previewDocument('<!doctype html><html><body>'+source+'</body></html>',stateScript(null,true,wrapped),mode!=='trusted');
  const escape=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src \'self\' http: https:; script-src \'self\' \'unsafe-inline\'; style-src \'unsafe-inline\'"><script type="module">import {appFrameMessage} from "/preview.mjs";import {captureState} from "/app-shelf.mjs";window.capture=(strict)=>captureState(document.querySelector("iframe"),strict);window.addEventListener("message",e=>{if(appFrameMessage(e,document.querySelector("iframe"),'+wrapped+')&&e.data?.type==="app-progress-v1")window.saved=e.data.state;});</script><iframe '+(mode==='original'?'sandbox="allow-scripts" ':'')+'srcdoc="'+escape(wrapped?previewWrapper(guest,'test " <'):guest)+'"></iframe>');
});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
const origin='http://127.0.0.1:'+server.address().port;
let browser;
try{
  browser=await chromium.launch({executablePath:process.env.CHROMIUM_HEADLESS,headless:true,args:['--single-process','--disable-gpu','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
  const page=await browser.newPage();page.setDefaultTimeout(12000);
  for(const kind of ['meta','js','anchor']){
    await page.goto(origin+'/original/'+kind);await page.waitForTimeout(300);
    assert(canaries.includes('?original-'+kind),'Baseline must send loopback request: '+kind);
    await page.goto(origin+'/strict/'+kind);await page.waitForTimeout(300);
    assert(!canaries.includes('?strict-'+kind),'Strict preview sent request: '+kind);
    await page.goto(origin+'/trusted/'+kind);await page.waitForTimeout(300);
    assert(canaries.includes('?trusted-'+kind),'Trusted preview should retain existing native navigation: '+kind);
    console.log('PASS',kind,'original and trusted requests reached loopback; strict sent zero');
  }
  for(const mode of ['strict','trusted']){
    await page.goto(origin+'/'+mode+'/normal');
    const outer=page.frameLocator('iframe');
    const frame=mode==='strict'?outer.frameLocator('iframe[data-preview-guest]'):outer;
    await frame.locator('#save').click();
    await page.waitForFunction(()=>window.saved?.includes('42'));
    assert.deepEqual(await page.evaluate(async strict=>JSON.parse((await window.capture(strict)).custom),mode==='strict'),{value:42});
    const guest=page.frames().at(-1);
    assert.equal(await guest.evaluate(()=>{try{return !!parent.document}catch{return false}}),mode==='trusted');
    console.log('PASS',mode,'actual stateScript autosave, snapshot MessageChannel, and isolation');
  }
  for(const kind of ['ancestor','data','blob','blank']){
    await page.goto(origin+'/strict/'+kind);await page.waitForTimeout(300);
    assert(!canaries.includes('?strict-'+kind),'Strict preview sent request: '+kind);
    console.log('PASS strict',kind,'zero loopback requests; final frame',page.frames().at(-1).url());
  }
  assert.equal(canaries.length,6);
  console.log('PASS: all loopback navigation and state bridge checks',JSON.stringify(canaries));
}finally{await browser?.close();server.close();}
