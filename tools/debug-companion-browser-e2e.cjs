// Companion integration (not App Designer UI). Firefox loads a candidate XPI;
// full Chromium can load an unpacked extension. The userscript lane runs the built bundle
// with a GM-XHR shim (not a real manager). Both use production page transport,
// actual loopback HTTP, anonymous IDs, Web Locks and OPFS, no paid services.
// Userscript: COMPANION_TEST_MODE=userscript node tools/debug-companion-browser-e2e.cjs
// Extension: COMPANION_TEST_MODE=extension COMPANION_TEST_ENGINE=firefox
//            COMPANION_XPI=/path/to/unsigned.xpi node tools/debug-companion-browser-e2e.cjs
const fs=require('node:fs'),os=require('node:os'),p=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PACKAGE||'playwright');
const {snapshotDebugOpfs}=require('./debug-opfs-snapshot.cjs');
const exercise=async ({lanes,fixture})=>{
      const {createDebugLog}=await import('/logger.mjs');const log=createDebugLog();
      const {snapshotDebugOpfs}=await import('/debug-snapshot.mjs');
      const base=await navigator.storage.getDirectory(),workspace=await base.getDirectoryHandle('test',{create:true});
      const absent=()=>navigator.locks.request('wasm-agent/debug-log',{signal:AbortSignal.timeout(5000)},async()=>{
        try{await workspace.getDirectoryHandle('.wasm-agent-debug');return false;}
        catch(e){if(e.name==='NotFoundError')return true;throw e;}
      });
      let allowMissing=true;
      const read=async()=>{
        const files=await snapshotDebugOpfs({root:['test'],allowMissing});
        if(files.length)allowMissing=false;
        return files.flatMap(f=>f.text.trim().split('\n').filter(Boolean).map(JSON.parse));
      };
      const call=async (kind,handle)=>{
        const r=await window.wasmAgentPlan(kind==='extension'?'auto':'userscript','http',JSON.stringify({route:'guest-http',
          url:location.origin+fixture,method:'GET',headers:[]}),undefined,undefined,handle);
        if(r.status!==200)throw Error('unexpected status');
        let text='';while(true){const c=await r.reader.read();text+=new TextDecoder().decode(c.value);if(c.done)break;}
        if(text!=='private-fixture-response')throw Error('response mismatch');
      };
      for(const k of lanes){
        const probe=JSON.parse(await window.wasmAgentPlan(k==='extension'?'auto':'userscript','probe','{}'));
        const expected=window.wasmAgentCompanionManifest[k],id=probe.identity;
        if(id?.kind!==k||id.version!==expected.version||!(id.buildHash===expected.buildHash||Object.values(expected.variants??{}).some(v=>v.buildHash===id.buildHash))||
          (k==='extension'&&id.integrity!==true))throw Error('Installed companion identity does not match '+k+' candidate');
        await call(k);
      }
      const disabled=await absent();
      log.attach(()=>workspace,()=>{},'trace');window.wasmAgentDebugBridge=log.bridge;
      // The host issues the trace handle. Neither the raw session ID nor
      // the handle are fields in the request sent to the companion.
      const end=log.start('session','private-fixture-session',null,true);
      await Promise.all(lanes.map(k=>call(k,log.capture('private-fixture-session'))));
      end();
      const until=Date.now()+15000;let rows=[];
      do{
        rows=await read();
        if(rows.some(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed')&&
          lanes.every(k=>rows.some(r=>r.component===k&&r.operation==='bridge-http'&&r.status==='completed')))break;
        await new Promise(r=>setTimeout(r,75));
      }while(Date.now()<until);
      delete window.wasmAgentDebugBridge;log.detach();return {disabled,rows};
    };
(async()=>{
  const root=p.resolve(__dirname,'..'),ext=p.join(root,'extension'),mode=process.env.COMPANION_TEST_MODE||'both';
  const realExt=mode!=='userscript',realUS=mode!=='extension',fixture='/sample',hits=[];
  const serveFiles={'/manifest.js':'app/js/companion-manifest.js','/plan.js':'app/js/chatgpt-plan.js','/logger.mjs':'app/src-web/debug-log.mjs','/review.mjs':'app/src-web/review.mjs'};
  const firefox=process.env.COMPANION_TEST_ENGINE==='firefox';
  let accept;
  const result=new Promise(resolve=>{accept=resolve;});
  const server=http.createServer((req,res)=>{
    if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><script src="/manifest.js"></script><script src="/plan.js"></script>'+(firefox?'<script type="module" src="/run.mjs"></script>':''));return;}
    if(firefox&&req.url==='/run.mjs'){
      res.writeHead(200,{'Content-Type':'text/javascript'}).end('const exercise='+exercise.toString()+';const r=await exercise({lanes:["extension"],fixture:"/sample"}).catch(e=>({error:String(e)}));await fetch("/done",{method:"POST",body:JSON.stringify(r)});');return;
    }
    if(firefox&&req.url==='/done'&&req.method==='POST'){let body='';req.on('data',x=>{if(body.length<65536)body+=x;});req.on('end',()=>{accept(JSON.parse(body));res.end();});return;}
    if(req.url==='/debug-snapshot.mjs'){res.writeHead(200,{'Content-Type':'text/javascript'}).end('export const snapshotDebugOpfs='+snapshotDebugOpfs.toString()+';');return;}
    if(req.url===fixture){hits.push(req.method);res.writeHead(200,{'Content-Type':'text/plain'}).end('private-fixture-response');return;}
    if(serveFiles[req.url]){res.writeHead(200,{'Content-Type':'text/javascript'}).end(fs.readFileSync(p.join(root,serveFiles[req.url])));return;}
    res.writeHead(404).end();
  });
  let ctx,ff,timer,stderr='',profile=fs.mkdtempSync(p.join(os.tmpdir(),'wasm-agent-companion-'));
  try{
    if(realExt&&!fs.existsSync(p.join(ext,'runtime/agent_runtime.js')))throw Error('Build the real extension runtime with tools/build-extension.sh first');
    await new Promise((resolve,reject)=>server.once('error',reject).listen(8080,'127.0.0.1',resolve)); // built-in allowed app origin
    const lanes=[...(realExt?['extension']:[]),...(realUS?['userscript']:[])];
    let summary;
    if(firefox){
      // Use a fresh isolated test profile. The temporary unsigned XPI is the
      // actual candidate package, not a mock; no user's browser is modified.
      if(mode!=='extension'||!process.env.COMPANION_XPI)throw Error('Firefox lane requires COMPANION_TEST_MODE=extension and COMPANION_XPI');
      fs.mkdirSync(p.join(profile,'extensions'));fs.copyFileSync(process.env.COMPANION_XPI,p.join(profile,'extensions','wasm-agent@local.xpi'));
      fs.writeFileSync(p.join(profile,'user.js'),[
        'user_pref("xpinstall.signatures.required", false);','user_pref("extensions.autoDisableScopes", 0);',
        'user_pref("extensions.enabledScopes", 15);','user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);','user_pref("app.update.enabled", false);',
        'user_pref("toolkit.telemetry.enabled", false);','user_pref("browser.startup.homepage_override.mstone", "ignore");',
        'user_pref("network.proxy.type", 0);'].join('\n'));
      ff=require('node:child_process').spawn(process.env.FIREFOX_EXECUTABLE||'firefox-esr',['--headless','--no-remote','--profile',profile,'http://127.0.0.1:8080/'],{stdio:['ignore','ignore','pipe']});
      ff.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-8192);});
      const ended=new Promise((_,reject)=>{ff.once('error',reject);ff.once('exit',code=>reject(Error('Firefox exited: '+code)));});
      summary=await Promise.race([result,ended,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Firefox fixture did not report')),90000);})]);
      if(summary.error)throw Error(summary.error);
    }else{
    ctx=await chromium.launchPersistentContext(profile,{headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE,
      ignoreDefaultArgs:realExt?['--disable-extensions']:[],args:[...(realExt?['--disable-extensions-except='+ext,'--load-extension='+ext]:[])]});
    if(realUS){
      const manager=()=>{window.GM={info:{scriptHandler:'Tampermonkey',version:'5.1.7000'},xmlHttpRequest(o){
        const abort=new AbortController();fetch(o.url,{method:o.method,signal:abort.signal}).then(async r=>o.onload({
          status:r.status,finalUrl:r.url,response:await r.arrayBuffer(),responseHeaders:'Content-Type: text/plain'})).catch(o.onerror);return abort;
      }};};
      await ctx.addInitScript({content:'('+manager.toString()+')();\n'+fs.readFileSync(p.join(root,'userscript/wasm-agent.user.js'),'utf8')});
    }
    const tab=await ctx.newPage();await tab.goto('http://127.0.0.1:8080/');
    summary=await tab.evaluate(exercise,{lanes,fixture});
    }
    assert(summary.disabled);assert.equal(hits.length,2*lanes.length);
    const turn=summary.rows.find(row=>row.operation==='turn'&&row.status==='started');
    assert(turn?.session && turn.correlation);
    assert.equal(summary.rows.filter(r=>r.component==='session'&&r.operation==='turn'&&r.status==='completed'&&r.correlation===turn.correlation&&r.session===turn.session).length,1);
    for(const k of lanes){
      const rows=summary.rows.filter(r=>r.component===k);
      assert.equal(rows.filter(r=>r.operation==='bridge-http'&&r.status==='started').length,1);
      assert.equal(rows.filter(r=>r.operation==='bridge-http'&&r.status==='completed').length,1);
      assert(!rows.some(r=>['failed','timeout','cancelled'].includes(r.status)));
      assert(rows.every(row=>row.session===turn.session && row.correlation===turn.correlation));
      assert.deepEqual(rows.flatMap(r=>r.operation?.startsWith('http-')?[r.operation]:[]),['http-dispatch','http-response']);
      assert.equal(new Set(rows.map(r=>r.span)).size,1);
    }
    assert(!/private-fixture|127\.0\.0\.1|\/sample/.test(JSON.stringify(summary.rows)));
    console.log('PASS real '+(firefox?'Firefox':'Chromium')+' OPFS + loopback: '+lanes.map(k=>k==='extension'?(firefox?'installed candidate XPI':'loaded unpacked extension'):'bundled userscript with GM-XHR shim').join(', '));
  }catch(e){if(firefox&&stderr)console.error('Firefox stderr (last 8 KiB):',stderr);throw e;}finally{clearTimeout(timer);if(ff&&ff.exitCode===null){ff.kill();await new Promise(r=>{const t=setTimeout(r,3000);ff.once('exit',()=>{clearTimeout(t);r();});});}await ctx?.close();server.close();fs.rmSync(profile,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
