const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
(async()=>{
  const bytes=Buffer.from([0,97,115,109,1,0,0,0]);
  let pageRequests=0;
  const artifact=http.createServer((req,res)=>{
    if(req.headers.origin===origin) pageRequests++;
    if(req.url==='/cors') return res.writeHead(200,{'access-control-allow-origin':'*','content-type':'application/wasm'}).end(bytes);
    if(req.url==='/redirect') return res.writeHead(302,{location:'/artifact'}).end();
    if(req.url==='/large') return res.writeHead(200,{'content-type':'application/wasm','content-length':17*1024*1024}).end(Buffer.alloc(17*1024*1024,42));
    res.writeHead(200,{'content-type':'application/wasm'}).end(bytes);
  });
  const app=http.createServer((req,res)=>{
    if(req.url==='/plugin-fetch.js') return res.writeHead(200,{'content-type':'text/javascript'}).end(fs.readFileSync('app/src-web/plugin-fetch.js'));
    if(req.url==='/chatgpt-plan.js') return res.writeHead(200,{'content-type':'text/javascript'}).end(fs.readFileSync('app/js/chatgpt-plan.js'));
    if(req.url==='/pwa/network-policy.js') return res.writeHead(200,{'content-type':'text/javascript'}).end(fs.readFileSync('app/pwa/network-policy.js'));
    if(req.url==='/network-policy.js') return res.writeHead(200,{'content-type':'text/javascript'}).end(fs.readFileSync('app/js/network-policy.js'));
    res.writeHead(200,{'content-type':'text/html'}).end('<script src="/network-policy.js"></script><script src="/chatgpt-plan.js"></script>');
  });
  await Promise.all([app,artifact].map(server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))));
  const origin=`http://127.0.0.1:${app.address().port}`, target=`http://127.0.0.1:${artifact.address().port}/redirect`;
  const run=async(page,kind)=>page.evaluate(async ({target,kind})=>{
    globalThis.wasmAgentCompanions={extension:kind==='extension',userscript:kind==='userscript'};
    const {fetchPlugin}=await import('/plugin-fetch.js');
    const response=await fetchPlugin(target,{signal:new AbortController().signal});
    return {url:response.url,bytes:Array.from(new Uint8Array(await response.arrayBuffer()))};
  },{target,kind});
  const runLarge=async(page,kind)=>page.evaluate(async ({target,kind})=>{
    globalThis.wasmAgentCompanions={extension:kind==='extension',userscript:kind==='userscript'};
    const {fetchPlugin}=await import('/plugin-fetch.js');
    const bytes=new Uint8Array(await (await fetchPlugin(target.replace('/redirect','/large'))).arrayBuffer());
    return {length:bytes.length,first:bytes[0],last:bytes.at(-1)};
  },{target,kind});
  let context, browser, addonDir;
  async function extensionPage(extension) {
    if(process.env.FIREFOX_EXECUTABLE) {
      addonDir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'plugin-fetch-'));
      const xpi=path.join(addonDir,'addon.xpi');
      require('node:child_process').execFileSync('zip',['-q','-r',xpi,'.','-x','tests/*','web-ext-artifacts/*'],{cwd:extension});
      context=await require('./firefox-addon-driver.cjs').launchFirefox(
        process.env.GECKODRIVER || 'geckodriver',process.env.FIREFOX_EXECUTABLE,xpi);
      await context.authorizeOrigins('wasm-agent@local',[origin]);
      await context.begin(origin);
      await context.evaluate(url=>wasmAgentNetworkPolicy.add(url),target);
      return context;
    }
    context=await chromium.launchPersistentContext('',{headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
    // Seed this run's random-port origin into the bridge allowlist (the
    // defaults are only the two :8080 loopback origins).
    const worker=context.serviceWorkers()[0]||await context.waitForEvent('serviceworker');
    await worker.evaluate(o=>chrome.storage.local.set({appOrigins:[o]}),origin);
    const page=await context.newPage();
    page.on('dialog',dialog=>dialog.accept());
    await page.goto(origin);
    page.on('request',request=>{if(request.url().startsWith(`http://127.0.0.1:${artifact.address().port}/`))pageRequests++;});
    return page;
  }
  try {
    const page=await extensionPage(path.resolve('extension'));
    const result=await run(page,'extension');
    assert.deepEqual(result.bytes,[...bytes]);assert.match(result.url,/\/artifact$/);
    assert.deepEqual(await runLarge(page,'extension'),{length:17*1024*1024,first:42,last:42});
    assert.equal(pageRequests,0,'extension requests must not first attempt a CORS fetch');
    console.log('PASS real extension downloads cross-origin WASM without CORS and follows redirects');
    await context.close();context=null;
    if(process.env.LEGACY_EXTENSION_DIR) {
      const legacy=path.resolve(process.env.LEGACY_EXTENSION_DIR);
      context=await chromium.launchPersistentContext('',{headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox',`--disable-extensions-except=${legacy}`,`--load-extension=${legacy}`]});
      const oldPage=await context.newPage();await oldPage.goto(origin);
      let requests=0;
      oldPage.on('request',request=>{if(request.url().startsWith(`http://127.0.0.1:${artifact.address().port}/`))requests++;});
      await assert.rejects(run(oldPage,'extension'),/Update extension.*does not support plugin downloads/);
      assert.equal(requests,0);
      console.log('PASS signed 0.7.1 extension reports actionable upgrade requirement');
      await context.close();context=null;
    }
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
    const script=fs.readFileSync('userscript/wasm-agent.user.js','utf8').replace("const isApp = allowedOrigins.includes(location.origin);","const isApp = true;");
    context=await browser.newContext();
    await context.exposeBinding('__privilegedDownload',async (_source,url)=>{
      const response=await fetch(url);return {status:response.status,finalUrl:response.url,data:Buffer.from(await response.arrayBuffer()).toString('base64')};
    });
    await context.addInitScript({content:`globalThis.GM_xmlhttpRequest=options=>{let cancelled=false; __privilegedDownload(options.url).then(result=>{if(cancelled)return;const binary=atob(result.data);const data=Uint8Array.from(binary,c=>c.charCodeAt(0));options.onload({status:result.status,finalUrl:result.finalUrl,response:data.buffer});}).catch(()=>options.onerror());return {abort(){cancelled=true;}}};\n${script}`});
    const userPage=await context.newPage();
    userPage.on('dialog',dialog=>dialog.accept());
    await userPage.goto(origin);
    let userPageRequests=0;
    userPage.on('request',request=>{if(request.url().startsWith(`http://127.0.0.1:${artifact.address().port}/`))userPageRequests++;});
    const userResult=await run(userPage,'userscript');
    assert.deepEqual(userResult.bytes,[...bytes]);assert.match(userResult.url,/\/artifact$/);
    assert.deepEqual(await runLarge(userPage,'userscript'),{length:17*1024*1024,first:42,last:42});
    assert.equal(userPageRequests,0,'userscript requests must not first attempt a CORS fetch');
    console.log('PASS userscript bridge downloads cross-origin WASM through simulated GM XHR');
    const failure=await userPage.evaluate(async target=>{
      globalThis.wasmAgentCompanions={userscript:true};
      const old=globalThis.wasmAgentPlan;
      globalThis.wasmAgentPlan=()=>Promise.reject(Error('companion failed'));
      try {await (await import('/plugin-fetch.js')).fetchPlugin(target);return 'unexpected success';}
      catch(error){return error.message;}
      finally {globalThis.wasmAgentPlan=old;}
    },target);
    assert.equal(failure,'companion failed');
    assert.equal(userPageRequests,0,'failed companion must not silently trigger a direct CORS request');
    const fallback=await userPage.evaluate(async target=>{
      globalThis.wasmAgentCompanions={extension:true,userscript:true};
      const old=globalThis.wasmAgentPlan;
      globalThis.wasmAgentPlan=(transport,...args)=>{
        if(transport==='auto') {const error=Error('old extension');error.code='auth.provider.unknown_route';return Promise.reject(error);}
        return old(transport,...args);
      };
      try {return Array.from(new Uint8Array(await (await (await import('/plugin-fetch.js')).fetchPlugin(target)).arrayBuffer()));}
      finally {globalThis.wasmAgentPlan=old;}
    },target);
    assert.deepEqual(fallback,[...bytes]);
    assert.equal(userPageRequests,0);
    console.log('PASS old extension falls back to capable userscript');
    const direct=await userPage.evaluate(async target=>{
      globalThis.wasmAgentCompanions={};
      const {fetchPlugin}=await import('/plugin-fetch.js');
      return Array.from(new Uint8Array(await (await fetchPlugin(target.replace('/redirect','/cors'))).arrayBuffer()));
    },target);
    assert.deepEqual(direct,[...bytes]);
    assert.equal(userPageRequests,1,'direct fetch remains available without a companion');
    console.log('PASS direct cross-origin fetch when no companion is available');
  } finally {await context?.close();await browser?.close();app.close();artifact.close();if(addonDir)fs.rmSync(addonDir,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
