// Real Chromium + React AppWindow smoke test, with a fake run-store fixture and
// Chromium fake microphone input (never records the operator's microphone).
// npm --prefix app ci && npm --prefix app run build
// CHROMIUM_HEADLESS=/path/chromium-headless-shell node tools/app-audio-browser-e2e.cjs
const assert=require('node:assert/strict');
const path=require('node:path');
const http=require('node:http');
const {createRequire}=require('node:module');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'..');
const appRequire=createRequire(path.join(root,'app','package.json'));
async function main(){
  const source=`<!doctype html><html><button id="record">Record</button><output id="result"></output>
  <script>
    document.querySelector('#record').onclick=async()=>{
      try{const blob=await wasmAgentAudio.record(1);document.querySelector('#result').textContent=blob.type+':'+blob.size}
      catch(error){document.querySelector('#result').textContent='Error '+error.message}
    };
    window.probe=()=>{
      let parentBlocked=false,storeBlocked=false;
      try{void parent.document}catch{parentBlocked=true}try{void localStorage.length}catch{storeBlocked=true}
      return {parentBlocked,storeBlocked};
    };
  </script></html>`;
  const result=await appRequire('esbuild').build({
    stdin:{contents:`
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {AppWindow} from './src-web/app-preview.jsx';
      import {ProjectContext} from './src-web/project-runtime.jsx';
      const progress=JSON.parse(localStorage.getItem('fixture-run')||'{}');
      const run={id:'fixture',definition:{title:'Audio',revision:'fixture'},progress,
        async save(patch){Object.assign(progress,patch);localStorage.setItem('fixture-run',JSON.stringify(progress));}};
      const app={source:${JSON.stringify(source)},run};
      createRoot(document.getElementById('root')).render(<ProjectContext.Provider value={{available:true,mode:'auto'}}><AppWindow app={app} title="Audio" tr={x=>x}/></ProjectContext.Provider>);
    `,resolveDir:path.join(root,'app'),loader:'jsx'},bundle:true,format:'iife',write:false,
  });
  const server=http.createServer((req,res)=>{
    if(req.url==='/bundle.js')res.writeHead(200,{'content-type':'text/javascript'}).end(result.outputFiles[0].text);
    else res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>');
  });
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_HEADLESS||undefined,headless:true,args:[
      '--single-process','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream',
    ]});
    const page=await browser.newPage();page.setDefaultTimeout(12000);
    page.on('dialog',dialog=>dialog.accept());
    await page.goto('http://127.0.0.1:'+server.address().port);
    const frameLocator=page.frameLocator('.app-window iframe');
    const result=()=>frameLocator.locator('#result');
    const mic=page.locator('.app-microphone');
    const record=()=>frameLocator.locator('#record').click();
    await page.locator('.app-security summary').click();
    assert.equal(await mic.isChecked(),false);
    assert.equal(await page.locator('.app-window iframe').getAttribute('sandbox'),'allow-scripts');
    await record();
    await result().filter({hasText:'Microphone permission unavailable'}).waitFor();
    await mic.check();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('fixture-run')).microphoneAllowed===true);
    const frame=await page.locator('.app-window iframe').elementHandle();
    const guest=await frame.contentFrame();
    assert.deepEqual(await guest.evaluate(()=>probe()),{parentBlocked:true,storeBlocked:true});
    assert(await guest.evaluate(async()=>{try{const s=await navigator.mediaDevices.getUserMedia({audio:true});s.getTracks().forEach(t=>t.stop());return false}catch{return true}}));
    await record();
    await result().filter({hasText:/audio\/.+:[1-9]\d*/}).waitFor();
    assert.equal(await page.locator('.app-recording').count(),0);
    await page.reload();
    await page.locator('.app-security summary').click();
    assert.equal(await mic.isChecked(),true);
    // Revocation and persistence after the app is reloaded.
    await mic.uncheck();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('fixture-run')).microphoneAllowed===false);
    await record();
    await result().filter({hasText:'Microphone permission unavailable'}).waitFor();
    console.log('PASS: AppWindow visible grant and default denial, actual fake-microphone Blob, opaque guest, reload persistence and revocation');
  }finally{await browser?.close();server.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
