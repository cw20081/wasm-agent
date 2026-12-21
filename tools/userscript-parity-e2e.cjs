// Firefox (ESR, for unsigned test extension) + quoid-simulating injection E2E.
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

const clientJs = (cfg) => `
const CFG = ${JSON.stringify(cfg)};
const results = [];
const check = (name, ok, detail='') => { results.push([name, !!ok, String(detail)]); console.log((ok?'PASS':'FAIL'), name, detail); };
const call = (operation, payload) => new Promise((resolve, reject) => {
  const channel = new MessageChannel(); const port = channel.port1;
  const chunks = []; let ready = null;
  const timer = setTimeout(()=>reject(Error('bridge timeout '+operation)), 45000);
  port.onmessage = ({data:m}) => {
    if (m.type==='connected') { port.postMessage({type:operation, payload}); return; }
    if (m.error) { clearTimeout(timer); reject(Error(m.error)); return; }
    if (m.type==='result') { clearTimeout(timer); resolve(m.value); return; }
    if (m.type==='ready') { ready=m; port.postMessage({type:'pull'}); return; }
    if (m.type==='chunk') {
      if (m.bytes) chunks.push(...m.bytes);
      if (m.done) { clearTimeout(timer); resolve({ready, text:new TextDecoder().decode(new Uint8Array(chunks))}); }
      else port.postMessage({type:'pull'});
    }
  };
  port.start();
  window.postMessage({type:'wasm-agent-userscript-connect-v1', locale:'en'}, location.origin, [channel.port2]);
});
(async () => {
  try {
    if (CFG.mode === 'config') {
      const probe = await call('probe', {});
      check('async GM origins config (quoid)', probe.http===true && probe.browser===true, JSON.stringify(probe.identity));
    } else {
      const turn='a'.repeat(32), session='e2e';
      const browserCall=(op,request)=>call('browser',{op,request,turn,session,window_options:{foreground:true}});
      const probe = await call('probe', {});
      check('probe http+browser', probe.http===true && probe.browser===true, JSON.stringify(probe));
      check('unsafe manager does not advertise guestHttp', probe.guestHttp===false, 'guestHttp='+probe.guestHttp);
      check('probe identity', probe.identity?.kind==='userscript' && probe.identity?.integrity===null);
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
      const opened = await browserCall('open',{url:CFG.first});
      check('browser open', !!opened.tab_id, JSON.stringify(opened));
      let snap = await browserCall('snapshot', null);
      check('snapshot first', /First page/.test(JSON.stringify(snap.nodes)), snap.url);
      const node = snap.nodes.find(n=>n.name==='Go second');
      const act = await browserCall('action',{request:{version:1,request_id:'r1',binding:snap.binding,action:{type:'click',node:node.id}},approved_risk:null});
      check('action click js-nav', act.success===true);
      snap = await browserCall('snapshot', null);
      check('snapshot after cross-origin js-nav (regression)', /Second page/.test(JSON.stringify(snap.nodes)), snap.url);
      const act2 = await browserCall('action',{request:{version:1,request_id:'r2',binding:snap.binding,action:{type:'navigate',url:CFG.first}},approved_risk:null});
      check('action navigate back', act2.success===true);
      snap = await browserCall('snapshot', null);
      check('snapshot after marked navigate', /First page/.test(JSON.stringify(snap.nodes)), snap.url);
      await browserCall('open',{url:CFG.second});
      snap = await browserCall('snapshot', null);
      check('open reuse other origin + snapshot', /Second page/.test(JSON.stringify(snap.nodes)), snap.url);
      await browserCall('end', null);
      check('end', true);
    }
  } catch (e) {
    check('sequence completed', false, e.message);
  }
  await fetch('/results', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(results)});
})();
`;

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
  const page = (t,b)=>`<!doctype html><title>${t}</title><body>${b}</body>`;
  const target = https.createServer(tls,(req,res)=>{
    const u=new URL(req.url,'https://x');
    if (u.pathname==='/results') return collect(req,res);
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    if (u.pathname==='/first') res.end(page('First',`<h1>First page</h1><button onclick="location.assign('https://[::1]:${httpsPort}/second')">Go second</button><a href="https://[::1]:${httpsPort}/second">Link second</a>`));
    else if (u.pathname==='/second') res.end(page('Second',`<h1>Second page</h1><button onclick="location.assign('https://127.0.0.1:${httpsPort}/first')">Go first</button>`));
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
  const cfg={mode:MODE, echo:`http://127.0.0.1:${echoPort}`,
    first:`https://127.0.0.1:${httpsPort}/first`, second:`https://[::1]:${httpsPort}/second`};
  const app=http.createServer((req,res)=>{
    if(req.url==='/results') return collect(req,res);
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    res.end(page('App',`<h1>app</h1><script>${clientJs(cfg)}<\/script>`));
  });
  // Only main mode serves the app page from the default :8080 origin;
  // config mode's app page is on the HTTPS target, so don't bind (or
  // collide on) 8080 there.
  if (MODE !== 'config')
    await new Promise((r,j)=>{app.once('error',j);app.listen(8080,'127.0.0.1',r);});

  // test extension
  const ext=path.join(work,'ext'); fs.mkdirSync(ext);
  fs.writeFileSync(ext+'/manifest.json', JSON.stringify({
    manifest_version:2,name:'quoid-sim',version:'1.0',
    browser_specific_settings:{gecko:{id:'quoid-sim@test'}},
    permissions:['storage','tabs','<all_urls>'],
    background:{scripts:['background.js']},
    content_scripts:[{matches:['http://*/*','https://*/*'],js:['shim.js','bundle.js'],run_at:'document_start'}],
  }));
  const seed = MODE==='config'
    ? `browser.storage.local.set({'wasm-agent:allowedOrigins': JSON.stringify(['https://[::1]:${httpsPort}'])});` : '';
  fs.writeFileSync(ext+'/background.js', `
    ${seed}
    const tabRecords = new Map();
    browser.runtime.onMessage.addListener(async (msg, sender) => {
      if (msg.name==='getTab') return tabRecords.get(sender.tab.id) ?? null;
      if (msg.name==='saveTab') { tabRecords.set(sender.tab.id, msg.obj); return true; }
      if (msg.name==='openInTab') { const t=await browser.tabs.create({url:msg.url,active:!msg.background}); return {id:t.id}; }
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
        getValue:async(k,f)=>{const r=await browser.storage.local.get(k);return k in r?r[k]:f;},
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

  const url = MODE==='config' ? `https://[::1]:${httpsPort}/app` : 'http://localhost:8080/';
  const env={...process.env}; for (const k of Object.keys(env)) if (/proxy/i.test(k)) delete env[k];
  const ff=spawn(FIREFOX,['--headless','--no-remote','-profile',profile,url],
    {env, stdio:['ignore','pipe','pipe']});
  let log=''; ff.stdout.on('data',d=>log+=d); ff.stderr.on('data',d=>log+=d);
  const timeout=new Promise((_,rej)=>setTimeout(()=>rej(Error('E2E timeout; firefox log tail:\n'+log.slice(-3000))),150000));
  try {
    const results=await Promise.race([resultsPromise,timeout]);
    let failed=0;
    for (const [name,ok,detail] of results){ console.log(ok?'PASS':'FAIL',name,detail||''); if(!ok)failed++; }
    console.log(`\n${results.length-failed}/${results.length} passed (mode=${MODE})`);
    process.exitCode = failed ? 1 : 0;
    setTimeout(()=>process.exit(process.exitCode), 500).unref?.();
  } finally {
    ff.kill('SIGKILL'); for (const srv of [target,echo,app]) { srv.closeAllConnections?.(); srv.close(); }
  }
})().catch(e=>{console.error(e.message);process.exit(1);});
