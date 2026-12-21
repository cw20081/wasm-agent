// Firefox ESR injects the test extension. WebKitGTK injects the same bundle from the fixture.
// WEBKIT_BROWSER=/path/to/MiniBrowser xvfb-run -a node tools/userscript-parity-e2e.cjs
// Usage: FIREFOX=/path/to/firefox node tools/userscript-parity-e2e.cjs
//        MODE=config FIREFOX=/path/to/firefox node tools/userscript-parity-e2e.cjs
// The test extension injects a GM shim faithful to quoid/userscripts (async
// GM.* only, GM.getTab() -> null until saveTab, no menu command, XHR via
// background fetch following redirects) followed by the real bundle, at
// document_start in the content-script world — the same shape Userscripts
// uses on Safari. The app page drives the bridge and POSTs check results.
const http = require('http'), https = require('https'), fs = require('fs'),
  path = require('path'), {execFileSync, spawn} = require('child_process');

const ROOT = process.env.E2E_TMP || require('os').tmpdir();
const FIREFOX = process.env.FIREFOX || 'firefox';
const BUNDLE = process.env.BUNDLE || path.join(__dirname,'../userscript/wasm-agent.user.js');
const MODE = process.env.MODE || 'main'; // main | config


// WebKitGTK uses real windows and navigation. The test fixture models one
// physical target tab and asynchronous manager storage shared across origins.
function webkitManager(appOrigin) {
  const storage=async(op,key,value)=>{
    const response=await fetch('/manager',{method:'POST',body:JSON.stringify({op,key,value}),keepalive:true});
    return response.json();
  };
  window.GM={
    info:{scriptHandler:'Userscripts'},
    getValue:async(key,fallback)=>{
      if(key==='wasm-agent:allowedOrigins'){
        if(location.pathname==='/first')await new Promise(r=>setTimeout(r,1200));
        return [appOrigin];
      }
      return (await storage('get',key))??fallback;
    },
    setValue:(key,value)=>storage('set',key,value),
    deleteValue:key=>storage('delete',key),
    getTab:async()=>{
      const record=await storage('get','tab');
      // The manager's event page can be asleep at document start.
      if(!record && location.pathname==='/first')await new Promise(r=>setTimeout(r,2300));
      return record;
    },
    saveTab:async value=>{
      if(location.pathname==='/first')await new Promise(r=>setTimeout(r,2200));
      return storage('set','tab',value);
    },
    xmlHttpRequest(){throw Error('unexpected XHR');},
  };
}

const clientJs = (cfg) => `
const CFG = ${JSON.stringify(cfg)};
const results = [];
async function waitForClosed(count){
  for(let attempt=0;attempt<50;attempt++){
    if(Number(await (await fetch('/manager-closed')).text())>=count)return;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error('Target tab did not close');
}
const report = document.getElementById('result');
let step = 'probe';
const check = (name, ok, detail='') => {
  results.push([name, !!ok, String(detail)]);
  console.log((ok?'PASS':'FAIL'), name, detail);
  if(report)report.textContent += (ok?'PASS ':'FAIL ')+name+' '+detail+'\\n';
};
async function pauseDevice(text) {
  const button=document.getElementById('run');
  button.textContent=text;
  button.disabled=false;
  await new Promise(resolve=>button.addEventListener('click',resolve,{once:true}));
  button.disabled=true;
  button.textContent='測試執行中';
}
const call = (operation, payload, cancel=false) => new Promise((resolve, reject) => {
  const channel = new MessageChannel(); const port = channel.port1;
  const chunks = []; let ready = null;

  const timer = setTimeout(()=>{port.postMessage({type:'cancel'});port.close();reject(Error('bridge timeout '+operation));}, 45000);
  port.onmessage = ({data:m}) => {
    if (m.type==='connected') {
      port.postMessage({type:operation, payload});
      if(cancel){
        port.postMessage({type:'cancel'});
        clearTimeout(timer);
        port.close();
        resolve();
      }
      return;
    }
    if (m.error) { clearTimeout(timer); port.close(); reject(Error(m.error)); return; }
    if (m.type==='result') { clearTimeout(timer); port.close(); resolve(m.value); return; }
    if (m.type==='ready') { ready=m; port.postMessage({type:'pull'}); return; }
    if (m.type==='chunk') {
      if (m.bytes) chunks.push(...m.bytes);
      if (m.done) { clearTimeout(timer); port.close(); resolve({ready, text:new TextDecoder().decode(new Uint8Array(chunks))}); }
      else port.postMessage({type:'pull'});
    }
  };
  port.start();
  window.postMessage({type:'wasm-agent-userscript-connect-v1', locale:'en'}, location.origin, [channel.port2]);
});
(async () => {
  try {
    if(CFG.device)await pauseDevice('開始三輪測試');
    if (CFG.mode === 'config') {
      const probe = await call('probe', {});
      check('async GM origins config (quoid)', probe.http===true && probe.browser===true, JSON.stringify(probe.identity));
    } else {
      const session=CFG.device?crypto.randomUUID():'e2e';
      let turn='a'.repeat(32);
      const browserCall=(op,request)=>call('browser',{op,request,turn,session,window_options:{foreground:false}});
      const probe = await call('probe', {});
      check('probe http+browser', probe.http===true && probe.browser===true, JSON.stringify(probe));
      check('unsafe manager does not advertise guestHttp', probe.guestHttp===false, 'guestHttp='+probe.guestHttp);
      check('probe identity', probe.identity?.kind==='userscript' && probe.identity?.integrity===null);
      if(CFG.device && probe.identity?.version!==CFG.version)throw Error('預期 Userscript '+CFG.version+'，實際收到 '+probe.identity?.version);
      if(CFG.device && probe.identity?.buildHash!==CFG.buildHash)throw Error('Userscript 建置不符，請重新安裝驗收版本');
      if(CFG.device && !probe.browser)throw Error('Userscripts 未提供 browser controller');
      try {
        await call('http',{route:'guest-http',url:CFG.echo+'/redir',method:'GET',headers:[]});
        check('unsafe manager refuses guest-http before request', false);
      } catch(e){ check('unsafe manager refuses guest-http before request', /guest_redirect_unsupported/.test(e.message), e.message); }
      if (probe.guestHttp) {
      try {
        await call('http',{route:'guest-http',url:CFG.echo+'/echo',method:'PUT',
          headers:[['authorization','Bearer x']],bodyB64:btoa('hello')});
        check('guest-http refuses auth over http', false);
      } catch(e){ check('guest-http refuses auth over http', /invalid_header/.test(e.message), e.message); }
      try {
        const r = await call('http',{route:'guest-http',url:CFG.echo+'/echo',method:'PUT',
          headers:[['range','bytes=0-3'],['content-type','text/plain']],bodyB64:btoa('hello')});
        const body = JSON.parse(r.text);
        check('guest-http PUT+body+headers', r.ready.status===201 && body.method==='PUT' && body.body==='hello' && body.range==='bytes=0-3', JSON.stringify({ready:r.ready,body}));
        check('guest-http response headers filtered', (r.ready.headers||[]).some(([k])=>k==='content-type') && !(r.ready.headers||[]).some(([k])=>k==='x-guest'), JSON.stringify(r.ready.headers));
      } catch(e){ check('guest-http PUT', false, e.message); }
      try {
        await call('http',{route:'guest-http',url:CFG.echo+'/redir',method:'GET',headers:[]});
        check('guest-http redirect refused', false);
      } catch(e){ check('guest-http redirect refused', /guest_redirect/.test(e.message), e.message); }

      }
      let sequence=0, priorTab;
      const snapshot=async title=>{
        const snap=await browserCall('snapshot',null);
        if(!snap.nodes.some(n=>n.name===title))throw Error('expected '+title+' got '+snap.title);
        return snap;
      };
      const act=async(snap,action,risk=null)=>{
        const request={version:1,request_id:'step-'+(++sequence),binding:snap.binding,action};
        const inspected=await browserCall('inspect',{request});
        if(inspected.risk!==risk)throw Error('unexpected confirmation '+inspected.risk);
        const result=await browserCall('action',{request,approved_risk:risk});
        if(!result.success||result.request_id!==request.request_id)throw Error('wrong action result');
      };
      const node=(snap,name)=>{
        const match=snap.nodes.find(n=>n.name===name);
        if(!match)throw Error('missing '+name);
        return match.id;
      };
      const expectError=async(promise,expected)=>{
        const actual=await promise.then(()=>null,e=>e.message);
        if(actual!==expected)throw Error('expected '+expected+' got '+actual);
      };
      for(let cycle=1;cycle<=CFG.cycles;cycle++){
        step='cycle '+cycle+' open';
        const opened=await browserCall('open',{url:CFG.first});
        if(!opened.tab_id||opened.tab_id===priorTab)throw Error('old tab reused after end');
        priorTab=opened.tab_id;
        await expectError(call('browser',{session:'unrelated',turn,op:'snapshot'}),'USERSCRIPT_OPEN_TAB_FIRST');
        await expectError(browserCall('open',{url:CFG.first+'?query=private'}),'BROWSER_CONFIRMATION_REQUIRED');
        await call('browser',{session,turn,op:'snapshot'},true);
        // Let the manager receive cancel, then retry on the same controller.
        await new Promise(resolve=>setTimeout(resolve,500));
        await snapshot('First page');
        check('cycle '+cycle+' isolation, approval, cancel and retry',true);
        step='cycle '+cycle+' form controls';
        let controls=await snapshot('First page');
        await act(controls,{type:'select',node:node(controls,'Theme'),value:'dark'});
        controls=await snapshot('First page');
        if (!controls.nodes.find(n=>n.name==='Theme')?.options?.some(o=>o.value==='dark'&&o.selected))throw Error('Selection was not applied');
        await act(controls,{type:'scroll',x:0,y:400});
        controls=await browserCall('snapshot',null);
        if(controls.viewport.scroll_y<350)throw Error('Scroll was not applied');
        await act(controls,{type:'scroll',x:0,y:-400});
        controls=await snapshot('First page');
        await act(controls,{type:'submit',node:node(controls,'Submit fixture')},'submission');
        controls=await snapshot('Submitted page');
        await act(controls,{type:'back'},'personal_data');
        await snapshot('First page');
        check('cycle '+cycle+' select, scroll, approved submit and back',true);
        for(let round=1;round<=CFG.rounds;round++){
          const label=cycle+'.'+round;
          step='cycle.round '+label;
          const previousTurn=turn;
          turn=(cycle*10+round).toString(16).padStart(32,'0');
          await snapshot('First page');
          await call('browser',{session,turn:previousTurn,op:'end'});
          let snap=await snapshot('First page');
          const value='台北 '+label;
          await act(snap,{type:'fill',node:node(snap,'City'),value});
          await expectError(act(snap,{type:'click',node:node(snap,'Go second')}),'STALE_SNAPSHOT');
          snap=await snapshot(value);
          await act(snap,{type:'click',node:node(snap,'Go second')});
          snap=await snapshot('Second page');
          await act(snap,{type:'navigate',url:CFG.first});
          await snapshot('First page');
          const reused=await browserCall('open',{url:CFG.second});
          if(reused.tab_id!==opened.tab_id)throw Error('lost tab during reuse');
          await snapshot('Second page');
          await browserCall('open',{url:CFG.first});
          await snapshot('First page');
          check('cycle.round '+label+' fill, stale binding, JS navigation, marked navigation, reuse',true);
        }
        step='cycle '+cycle+' cleanup';
        if (CFG.device && cycle===1) {
          step='device resume';
          let hiddenAt, hiddenMs=0;
          const recordVisibility=()=>{
            if(document.hidden)hiddenAt=Date.now();
            else if(hiddenAt!==undefined){
              hiddenMs+=Date.now()-hiddenAt;
              hiddenAt=undefined;
            }
          };
          document.addEventListener('visibilitychange',recordVisibility);
          await pauseDevice('切換到其他 App 至少 60 秒，回到本頁後點此驗證恢復');
          document.removeEventListener('visibilitychange',recordVisibility);
          if(hiddenMs<60000)throw Error('測試頁離開前景時間不足 60 秒');
          await snapshot('First page');
          check('device resume snapshot',true,'hidden '+Math.round(hiddenMs/1000)+' seconds');
          step='device manual tab closure';
          await pauseDevice('手動關閉測試目標分頁，再回這個測試頁點此繼續');
          await browserCall('end',null);
        } else if (cycle===1 && CFG.nativeTabs) {
          window.postMessage({type:'fixture-close-target'},location.origin);
          await waitForClosed(cycle);
          await browserCall('end',null);
        } else if (cycle===2) {
          window.dispatchEvent(new Event('wasm-agent-browser-lock-v1'));
          if(CFG.nativeTabs)await waitForClosed(cycle);
        } else {
          await browserCall('end',null);
        }
        await expectError(browserCall('snapshot',null),'USERSCRIPT_OPEN_TAB_FIRST');
        check('cycle '+cycle+' clean shutdown',true);
      }
    }
  } catch (e) {
    check(step, false, e.message);
  }
  if(CFG.device){
    const json=JSON.stringify({userAgent:navigator.userAgent,version:CFG.version,buildHash:CFG.buildHash,results},null,2);
    const link=document.getElementById('download');
    link.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));
    link.hidden=false;
    document.getElementById('run').textContent=results.some(([,ok])=>!ok)?'驗收失敗':'驗收完成';
    return;
  }
  await fetch('/results', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(results)});
})();
`;

// Mimic a site's startup router replacing the fragment while settings load.
const startupRouter = `<script>setTimeout(()=>{
    if(location.hash.includes('__wasm_agent_tab_v2='))history.replaceState(null,'','#site-route');
  },250)</script>`;
const firstPage=(second,submitted='/submitted',method='post')=>`${startupRouter}<h1>First page</h1><select aria-label="Theme"><option value="light">Light</option><option value="dark">Dark</option></select><form action="${submitted}" method="${method}"><button>Submit fixture</button></form><input aria-label="City" oninput="document.querySelector('h2').textContent=this.value"><h2></h2><button onclick="location.assign('${second}')">Go second</button><a href="${second}">Link second</a><div style="height:1800px"></div>`;
const secondPage=first=>`<h1>Second page</h1><button onclick="location.assign('${first}')">Go first</button>`;
const submittedPage='<h1>Submitted page</h1>';

function exportDeviceFixture([directory, app, targetA, targetB]) {
  const origins = [app,targetA,targetB].map(value=>{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.origin!==value)throw Error('Use exact HTTPS origins without trailing slash');
    return url.origin;
  });
  if(new Set(origins).size!==3)throw Error('The app and both targets require distinct origins');
  const first=targetA+'/index.html', second=targetB+'/index.html';
  const bundle=fs.readFileSync(BUNDLE,'utf8');
  const version=bundle.match(/@version\s+(\S+)/)?.[1];
  const buildHash=bundle.match(/companionBuildHash = '([a-f0-9]{64})'/)?.[1];
  if(!version||!buildHash)throw Error('Userscript version or build hash missing');
  const cfg={device:true,version,buildHash,cycles:3,rounds:2,first,second,echo:targetA};
  const write=(role,file,title,body)=>{
    const root=path.join(directory,role);
    fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,file),`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><body>${body}</body></html>`);
  };
  write('app','index.html','Userscripts iPad 驗收',`<h1>Userscripts iPad 驗收</h1><p>請啟用正式版 Userscripts 並授權這三個網站，將本頁 origin 加入腳本的 app origins。測試只會操作指定的測試頁。</p><p>${origins.join(' · ')}</p><button id="run" type="button">開始</button> <a id="download" download="userscripts-ipad-results.json" hidden>下載 JSON 結果</a><pre id="result" style="white-space:pre-wrap"></pre><script>${clientJs(cfg)}</script>`);
  write('target-a','index.html','First',firstPage(second,'/submitted.html','get'));
  write('target-a','submitted.html','Submitted',submittedPage);
  write('target-b','index.html','Second',secondPage(first));
}

if(process.argv[2]==='--export-device'){
  exportDeviceFixture(process.argv.slice(3));
  return;
}

(async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'ff-'));
  // CA + server cert (IP SANs: two loopback origins = cross-origin pair)
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-keyout',work+'/ca-key.pem','-out',work+'/ca.pem','-days','2','-nodes','-subj','/CN=e2e-ca','-addext','basicConstraints=critical,CA:TRUE'], {stdio:'ignore'});
  execFileSync('openssl', ['req','-newkey','rsa:2048','-keyout',work+'/key.pem','-out',work+'/csr.pem','-nodes','-subj','/CN=localhost'], {stdio:'ignore'});
  fs.writeFileSync(work+'/ext.cnf','subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost\n');
  execFileSync('openssl', ['x509','-req','-in',work+'/csr.pem','-CA',work+'/ca.pem','-CAkey',work+'/ca-key.pem','-CAcreateserial','-out',work+'/cert.pem','-days','2','-extfile',work+'/ext.cnf'], {stdio:'ignore'});
  const tls = {key: fs.readFileSync(work+'/key.pem'), cert: fs.readFileSync(work+'/cert.pem')};

  let httpsPort, echoPort, resolveResults;
  const resultsPromise = new Promise(r => resolveResults = r);
  const collect = (req,res) => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>{res.end('ok'); resolveResults(JSON.parse(b));}); };
  const store=new Map();
  const webkit=process.env.WEBKIT_BROWSER;
  const manager=async(req,res)=>{
    if(!webkit)return res.writeHead(404).end();
    if(req.url==='/bundle.js')return res.writeHead(200,{'content-type':'text/javascript'}).end(fs.readFileSync(BUNDLE));
    let body='';
    for await(const chunk of req)body+=chunk;
    const {op,key,value}=JSON.parse(body);
    // The next popup is a new physical tab. Do not reuse the previous GM tab record.
    if(op==='delete'&&key.endsWith(':registration'))store.delete('tab');
    if(op==='set')store.set(key,value);
    if(op==='delete')store.delete(key);
    res.end(JSON.stringify(store.get(key)??null));
  };
  const inject=()=>webkit?'<script>('+webkitManager+')('+JSON.stringify(appUrl)+')</script><script src="/bundle.js"></script>':'';
  const page = (t,b)=>`<!doctype html><meta charset="utf-8"><title>${t}</title>${inject()}<body>${b}</body>`;
  const target = https.createServer(tls,(req,res)=>{
    if(['/bundle.js','/manager'].includes(req.url))return manager(req,res);
    if(req.url==='/favicon.ico')return res.writeHead(204).end();
    const u=new URL(req.url,'https://x');
    if (u.pathname==='/results') return collect(req,res);
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    if (u.pathname==='/first') res.end(page('First',firstPage(`https://[::1]:${httpsPort}/second`)));
    else if (u.pathname==='/submitted') res.end(page('Submitted',submittedPage));
    else if (u.pathname==='/second') res.end(page('Second',secondPage(`https://127.0.0.1:${httpsPort}/first`)));
    else if (u.pathname==='/app') res.end(page('App',`<h1>app</h1><script>${clientJs({mode:MODE})}<\/script>`));
    else res.end(page('Other','<h1>other</h1>'));
  });
  await new Promise(r=>target.listen(0,'::',r)); httpsPort=target.address().port;
  const echo=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
    if(req.url==='/redir'){res.writeHead(302,{location:'/echo'});res.end();return;}
    res.writeHead(201,{'content-type':'application/json','x-guest':'yes'});
    res.end(JSON.stringify({method:req.method,url:req.url,body:b,range:req.headers.range||null}));
  });});
  await new Promise(r=>echo.listen(0,'127.0.0.1',r)); echoPort=echo.address().port;
  const cfg={mode:MODE,cycles:3,rounds:2,nativeTabs:!webkit, echo:`http://127.0.0.1:${echoPort}`,
    first:`https://127.0.0.1:${httpsPort}/first`, second:`https://[::1]:${httpsPort}/second`};
  let managerOpens=0,managerCloses=0;
  const app=http.createServer((req,res)=>{
    if(['/bundle.js','/manager'].includes(req.url))return manager(req,res);
    if(req.url==='/results') return collect(req,res);
    if(req.url==='/manager-closed'){
      if(req.method==='POST')managerCloses++;
      return res.end(String(managerCloses));
    }
    if(req.method==='POST'&&req.url==='/manager-opened'){
      managerOpens++;
      return res.writeHead(204).end();
    }
    if(req.url==='/favicon.ico')return res.writeHead(204).end();
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    res.end(page('App',`<h1>app</h1><script>${clientJs(cfg)}<\/script>`));
  });
  await new Promise((r,j)=>{app.once('error',j);app.listen(0,'127.0.0.1',r);});

  const appUrl='http://127.0.0.1:'+app.address().port;
  async function verify(browser,log=()=>''){
    let timer;
    try {
      const results=await Promise.race([resultsPromise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('E2E timeout '+log())),360000);
        browser.once('error',reject);
        browser.once('exit',code=>reject(Error('Browser exited '+code+' '+log())));
      })]);
      for(const [name,ok,detail] of results)console.log(ok?'PASS':'FAIL',name,ok?'':detail);
      const expected=MODE==='config'?1:4+cfg.cycles*(cfg.rounds+3);
      if(results.length!==expected||results.some(([,ok])=>!ok))throw Error('Incomplete controller run');
      if (!webkit && MODE==='main' && managerOpens!==cfg.cycles) {
        throw Error('Expected one native background tab per cycle, got '+managerOpens);
      }
      console.log(results.length+'/'+expected+' passed ('+(webkit?'WebKitGTK':'Firefox')+', '+MODE+')');
    } finally {
      clearTimeout(timer);
      browser.kill();
      for(const srv of [target,echo,app]){srv.closeAllConnections();srv.close();}
    }
  }
  if(webkit){
    const browser=spawn(webkit,['-p','--ignore-tls-errors','--javascript-can-open-windows-automatically=true',appUrl],{stdio:'inherit'});
    return verify(browser);
  }
  // test extension
  const ext=path.join(work,'ext'); fs.mkdirSync(ext);
  fs.writeFileSync(ext+'/manifest.json', JSON.stringify({
    manifest_version:2,name:'quoid-sim',version:'1.0',
    browser_specific_settings:{gecko:{id:'quoid-sim@test'}},
    permissions:['storage','tabs','<all_urls>'],
    background:{scripts:['background.js']},
    content_scripts:[{matches:['http://*/*','https://*/*'],js:['shim.js','bundle.js'],run_at:'document_start'}],
  }));
  const configuredOrigin = MODE==='config' ? `https://[::1]:${httpsPort}` : appUrl;
  fs.writeFileSync(ext+'/background.js', `
    const seeded = browser.storage.local.set({'wasm-agent:allowedOrigins':JSON.stringify(['${configuredOrigin}'])});
    const tabRecords = new Map();
    const managedTabs = new Set();
    browser.tabs.onRemoved.addListener(id=>{
      tabRecords.delete(id);
      if(managedTabs.delete(id))return fetch('${appUrl}/manager-closed',{method:'POST'});
    });
    browser.runtime.onMessage.addListener(async (msg, sender) => {
      if (msg.name==='ready') { await seeded; return true; }
      if (msg.name==='getTab') {
        if(!tabRecords.has(sender.tab.id))await new Promise(resolve=>setTimeout(resolve,2300));
        return tabRecords.get(sender.tab.id) ?? null;
      }
      if (msg.name==='saveTab') { tabRecords.set(sender.tab.id, msg.obj); return true; }
      if (msg.name==='openInTab') {
        if (msg.background !== true) throw Error('Expected Userscripts background mode');
        const tab=await browser.tabs.create({url:msg.url,active:false});
        managedTabs.add(tab.id);
        await fetch('${appUrl}/manager-opened',{method:'POST'});
        return {id:tab.id};
      }
      if (msg.name==='fixture-close-target') {
        for (const id of managedTabs)await browser.tabs.remove(id);
        return true;
      }
      if (msg.name==='closeTab') { await browser.tabs.remove(msg.tabId || sender.tab.id); return true; }
      if (msg.name==='xhr') {
        const o=msg.opts;
        const res=await fetch(o.url,{method:o.method||'GET',headers:o.headers||{},
          body:o.dataB64?Uint8Array.from(atob(o.dataB64),c=>c.charCodeAt(0)):(o.data??undefined),
          redirect:'follow',credentials:'omit'});
        const buf=new Uint8Array(await res.arrayBuffer());
        let bin=''; for (const byte of buf) bin+=String.fromCharCode(byte);
        return {status:res.status,statusText:res.statusText,responseURL:res.url,
          responseHeaders:[...res.headers].map(([k,v])=>k+': '+v).join('\\r\\n'),
          bodyB64:btoa(bin), text:new TextDecoder().decode(buf)};
      }
    });`);
  fs.writeFileSync(ext+'/shim.js', (`
    (() => {
      if(location.origin==='${appUrl}')addEventListener('message',event=>{
        if(event.origin===location.origin&&event.data?.type==='fixture-close-target'){
          void browser.runtime.sendMessage({name:'fixture-close-target'});
        }
      });
      const xhr=(details)=>{
        const dataB64=details.data instanceof ArrayBuffer?btoa(String.fromCharCode(...new Uint8Array(details.data)))
          :(ArrayBuffer.isView(details.data)?btoa(String.fromCharCode(...new Uint8Array(details.data.buffer,details.data.byteOffset,details.data.byteLength))):undefined);
        const p=browser.runtime.sendMessage({name:'xhr',opts:{url:details.url,method:details.method,
          headers:details.headers,data:typeof details.data==='string'?details.data:undefined,dataB64}}).then(r=>{
            const response=details.responseType==='arraybuffer'?Uint8Array.from(atob(r.bodyB64),c=>c.charCodeAt(0)).buffer:r.text;
            const out={status:r.status,statusText:r.statusText,responseURL:r.responseURL,
              responseHeaders:r.responseHeaders,response,responseText:r.text,readyState:4};
            details.onload?.(out); return out;
          }).catch(e=>{details.onerror?.(e); throw e;});
        p.abort=()=>{}; return p;
      };
      globalThis.GM={
        info:{scriptHandler:'Userscripts',version:'4.8.2',script:{version:'__BUNDLE_VERSION__',name:'wasm-agent provider bridge'}},
        getValue:async(k,f)=>{
          if(k==='wasm-agent:allowedOrigins'){
            await browser.runtime.sendMessage({name:'ready'});
            if(location.pathname==='/first')await new Promise(r=>setTimeout(r,1200));
          }
          const values=await browser.storage.local.get(k);
          return k in values ? values[k] : f;
        },
        setValue:(k,v)=>browser.storage.local.set({[k]:v}),
        deleteValue:k=>browser.storage.local.remove(k),
        getTab:()=>browser.runtime.sendMessage({name:'getTab'}),
        saveTab:o=>browser.runtime.sendMessage({name:'saveTab',obj:o}),
        openInTab:(url,bg)=>browser.runtime.sendMessage({name:'openInTab',url,background:bg===true}),
        closeTab:id=>browser.runtime.sendMessage({name:'closeTab',tabId:id}),
        xmlHttpRequest:xhr,
      };
      globalThis.GM_info=globalThis.GM.info;
      globalThis.GM_xmlhttpRequest=d=>{const p=xhr(d);p.catch(()=>{});return{abort:()=>{}};};
    })();`).replace('__BUNDLE_VERSION__', (fs.readFileSync(BUNDLE,'utf8').match(/@version\s+(\S+)/)||[])[1]||'0.0.0'));
  fs.copyFileSync(BUNDLE, ext+'/bundle.js');

  const profile=path.join(work,'profile'); fs.mkdirSync(profile+'/extensions',{recursive:true});
  execFileSync('python3',['-c',`
import zipfile,os,sys
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst,'w') as z:
    for name in os.listdir(src): z.write(os.path.join(src,name), name)
`, ext, profile+'/extensions/quoid-sim@test.xpi']);
  fs.writeFileSync(profile+'/prefs.js', [
    'user_pref("xpinstall.signatures.required", false);',
    'user_pref("extensions.autoDisableScopes", 0);',
    'user_pref("extensions.enabledScopes", 15);',
    'user_pref("dom.disable_open_during_load", false);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("network.proxy.type", 0);',
    'user_pref("app.update.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
  ].join('\n'));
  execFileSync('certutil',['-N','-d','sql:'+profile,'--empty-password'],{stdio:'ignore'});
  execFileSync('certutil',['-A','-d','sql:'+profile,'-n','e2e-ca','-t','CT,C,C','-i',work+'/ca.pem'],{stdio:'ignore'});

  const url = MODE==='config' ? `https://[::1]:${httpsPort}/app` : appUrl;
  const env={...process.env}; for (const k of Object.keys(env)) if (/proxy/i.test(k)) delete env[k];
  const ff=spawn(FIREFOX,['--headless','--no-remote','-profile',profile,url],
    {env, stdio:['ignore','pipe','pipe']});
  let log='';
  const record=chunk=>{log=(log+chunk).slice(-3000);};
  ff.stdout.on('data',record);
  ff.stderr.on('data',record);
  return verify(ff,()=>log);
})().catch(e=>{console.error(e.message);process.exitCode=1;});
