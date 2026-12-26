// Expanded E2E scan: browser controller + guest-http capability surface,
// for both companions, in real Firefox ESR.
//   MODE=userscript FIREFOX=/path/to/firefox-esr node tools/expanded-e2e-scan.cjs
//   MODE=extension  FIREFOX=/path/to/firefox-esr node tools/expanded-e2e-scan.cjs
// userscript mode injects a quoid-faithful GM shim + the real bundle via a
// test extension (same method as tools/userscript-parity-e2e.cjs; iPad Safari
// itself cannot be tested here). extension mode loads the real extension
// source as an unsigned XPI (ESR allows xpinstall.signatures.required=false)
// and drives it through the app's own chatgpt-plan.js/proxy-client.js bridge,
// so the companion gate in proxy-client.js is exercised too.
// The app page runs the checks and POSTs results back; exit code is nonzero
// if any check fails.
const http = require('http'), https = require('https'), fs = require('fs'),
  path = require('path'), {execFileSync, spawn} = require('child_process');

const ROOT = process.env.E2E_TMP || require('os').tmpdir();
const FIREFOX = process.env.FIREFOX || 'firefox';
const MODE = process.env.MODE || 'userscript'; // userscript | extension
const REPO = path.join(__dirname, '..');

const clientJs = (cfg) => `
const CFG = ${JSON.stringify(cfg)};
const results = [];
const check = (name, ok, detail='') => { results.push([name, !!ok, String(detail).slice(0,300)]); };
const expectError = async (name, pattern, fn) => {
  try { const v = await fn(); check(name, false, 'unexpected success ' + JSON.stringify(v).slice(0,160)); }
  catch (e) { check(name, pattern.test(e.code || e.message || ''), (e.code || '') + ' ' + e.message); }
};
// Unified bridge: userscript via MessageChannel connect, extension via the
// app bridge (wasmAgentPlan, gated by proxy-client.js).
const call = CFG.mode === 'extension'
  ? async (operation, payload) => {
      const out = await wasmAgentPlan('auto', operation, JSON.stringify(payload));
      if (typeof out === 'string') return {value: JSON.parse(out)};
      const chunks = []; let size = 0;
      for (;;) { const {done, value} = await out.reader.read(); if (done) break;
        chunks.push(value); size += value.byteLength; }
      const bytes = new Uint8Array(size); let at = 0;
      for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
      return {ready: {status: out.status, url: out.url, headers: out.headers},
        text: new TextDecoder().decode(bytes), bytes: size};
    }
  : (operation, payload) => new Promise((resolve, reject) => {
      const channel = new MessageChannel(); const port = channel.port1;
      const chunks = []; let ready = null, size = 0;
      const timer = setTimeout(()=>reject(Error('bridge timeout '+operation)), 60000);
      port.onmessage = ({data:m}) => {
        if (m.type==='connected') { port.postMessage({type:operation, payload}); return; }
        if (m.error) { clearTimeout(timer); reject(Error(m.error)); return; }
        if (m.type==='result') { clearTimeout(timer); resolve({value:m.value}); return; }
        if (m.type==='ready') { ready=m; port.postMessage({type:'pull'}); return; }
        if (m.type==='chunk') {
          if (m.bytes) { chunks.push(...m.bytes); size += m.bytes.length; }
          if (m.done) { clearTimeout(timer);
            resolve({ready, text:new TextDecoder().decode(new Uint8Array(chunks)), bytes:size}); }
          else port.postMessage({type:'pull'});
        }
      };
      port.start();
      window.postMessage({type:'wasm-agent-userscript-connect-v1', locale:'en'}, location.origin, [channel.port2]);
    });
const guest = async (payload) => call('http', {route:'guest-http', headers:[], ...payload});
const b64 = (text) => btoa(text);
(async () => {
  const turn='a'.repeat(32), session='scan';
  const browserCall = async (op, request) =>
    (await call('browser', {op, request, turn, session, window_options:{foreground:true}})).value;
  let snap = null, seq = 0;
  const takeSnap = async () => { snap = await browserCall('snapshot', null); return snap; };
  const nodeNamed = (name) => snap.nodes.find(n => n.interactive && n.name === name) || snap.nodes.find(n => n.interactive && n.name.startsWith(name+' '));
  const act = (action, approved_risk=null) => browserCall('action',
    {request:{version:1, request_id:'r'+(++seq), binding:snap.binding, action}, approved_risk});
  const inspect = (action) => browserCall('inspect',
    {request:{version:1, request_id:'i'+(++seq), binding:snap.binding, action}});
  try {
    // ---- probe / capabilities ----
    const probe = (await call('probe', {})).value;
    check('probe http+browser+guestHttp', probe.http===true && probe.browser===true && probe.guestHttp===(CFG.mode==='extension'),
      JSON.stringify(probe.identity));
    if (CFG.mode === 'extension') {
      const state = await wasmAgentProbeCompanions();
      check('extension classified native', state.extensionStatus === 'native', state.extensionStatus);
      check('extension guestHttp gate open', state.extensionGuestHttp === true);
    } else {
      check('userscript identity integrity null', probe.identity?.integrity === null);
    }
    const caps0 = await browserCall('capabilities', null);
    check('capabilities before open', caps0.available === true && caps0.actions.includes('open'),
      JSON.stringify(caps0.actions));
    await expectError('snapshot before open fails', /OPEN_TAB_FIRST|NO_RECENT_WEB_TAB/,
      () => browserCall('snapshot', null));

    if (CFG.mode === 'userscript') {
      await expectError('unsafe manager refuses guest before request', /guest_redirect_unsupported/,
        () => guest({url:CFG.echo+'/redir307', method:'POST', bodyB64:b64('x')}));
      const response = await fetch(CFG.echo+'/hits');
      const hits = await response.json();
      check('unsafe manager sent no redirect destination request', hits.redirTarget===0, JSON.stringify(hits));
    } else {
    // ---- guest-http: methods ----
    for (const method of ['GET','POST','PUT','PATCH','DELETE','OPTIONS','PROPFIND']) {
      const r = await guest({url:CFG.echo+'/echo', method,
        headers:[['content-type','text/plain']],
        ...(method==='GET' ? {} : {bodyB64:b64('body-'+method)})});
      const body = JSON.parse(r.text);
      check('guest '+method, r.ready.status===201 && body.method===method &&
        (method==='GET' || body.body==='body-'+method), r.ready.status+' '+body.method);
    }
    const head = await guest({url:CFG.echo+'/echo', method:'HEAD'});
    check('guest HEAD no body', head.ready.status===201 && head.bytes===0, head.ready.status);
    const lower = await guest({url:CFG.echo+'/echo', method:'delete', bodyB64:b64('x')});
    check('guest lowercase method normalized', JSON.parse(lower.text).method==='DELETE',
      JSON.parse(lower.text).method);
    // ---- guest-http: status / redirect / errors ----
    for (const status of [404, 500]) {
      const r = await guest({url:CFG.echo+'/echo?s='+status, method:'GET'});
      check('guest non-2xx '+status+' preserved', r.ready.status===status &&
        JSON.parse(r.text).method==='GET', r.ready.status);
    }
    await expectError('guest redirect 302 refused', /guest_redirect/,
      () => guest({url:CFG.echo+'/redir302', method:'GET'}));
    await expectError('guest redirect 307 POST refused', /guest_redirect/,
      () => guest({url:CFG.echo+'/redir307', method:'POST', bodyB64:b64('x')}));
    const hits = JSON.parse((await guest({url:CFG.echo+'/hits', method:'GET'})).text);
    check('guest redirect destination not requested', hits.redirTarget===0, JSON.stringify(hits));
    await expectError('guest DNS failure is network error', /network/,
      () => guest({url:'https://nonexistent.invalid/', method:'GET'}));
    await expectError('guest connection refused is network error', /network/,
      () => guest({url:'http://127.0.0.1:1/', method:'GET'}));
    await expectError('guest TRACE refused', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'TRACE'}));
    await expectError('guest CONNECT refused', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'CONNECT'}));
    await expectError('guest GET with body refused', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'GET', bodyB64:b64('x')}));
    await expectError('guest lowercase get with body refused', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'get', bodyB64:b64('x')}));
    await expectError('guest invalid base64 refused cleanly', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'POST', bodyB64:'!!!not-b64!!!'}));
    await expectError('guest oversized request body refused', /invalid_request/,
      () => guest({url:CFG.echo+'/echo', method:'POST', bodyB64:'A'.repeat(1400000)}));
    await expectError('guest disallowed header refused', /invalid_header/,
      () => guest({url:CFG.echo+'/echo', method:'GET', headers:[['x-custom','1']]}));
    await expectError('guest header CRLF refused', /invalid_header/,
      () => guest({url:CFG.echo+'/echo', method:'GET', headers:[['accept','a\\r\\nInjected: 1']]}));
    await expectError('guest auth over http refused', /invalid_header/,
      () => guest({url:CFG.echo+'/echo', method:'GET', headers:[['authorization','Bearer x']]}));
    await expectError('guest credentials in URL refused', /invalid_url/,
      () => guest({url:'https://user:pass@127.0.0.1:'+CFG.httpsPort+'/echo-https', method:'GET'}));
    await expectError('guest fragment URL refused', /invalid_url/,
      () => guest({url:CFG.echo+'/echo#frag', method:'GET'}));
    const dup = await guest({url:CFG.echo+'/echo', method:'GET',
      headers:[['range','bytes=0-3'],['Range','bytes=4-7']]});
    check('guest duplicate headers combined', JSON.parse(dup.text).range==='bytes=0-3, bytes=4-7',
      JSON.parse(dup.text).range);
    const authHttps = await guest({url:CFG.firstOrigin+'/echo-https', method:'GET',
      headers:[['authorization','Bearer scan-token']]});
    check('guest auth over https forwarded', JSON.parse(authHttps.text).auth===true, authHttps.text);
    const big = await guest({url:CFG.echo+'/big', method:'GET'});
    check('guest 2MiB response streamed', big.bytes===2*1024*1024, big.bytes);
    const bigReq = await guest({url:CFG.echo+'/echo', method:'POST',
      bodyB64:btoa('x'.repeat(1024*1024))});
    check('guest 1MiB request body accepted', JSON.parse(bigReq.text).bodyLength===1024*1024,
      JSON.parse(bigReq.text).bodyLength);

    }
    // ---- browser: open / redirect chain ----
    await expectError('open javascript: refused', /UNSUPPORTED_BROWSER_URL|USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED|INVALID/,
      () => browserCall('open', {url:'javascript:alert(1)'}));
    await expectError('open app origin refused', /UNSUPPORTED_BROWSER_URL|USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED/,
      () => browserCall('open', {url:location.origin+'/'}));
    if (CFG.mode === 'userscript')
      await expectError('open http target refused (userscript https-only)',
        /USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED/,
        () => browserCall('open', {url:CFG.echo+'/echo'}));
    const opened = await browserCall('open', {url:CFG.firstOrigin+'/redir1'});
    check('open redirect chain', !!opened.tab_id, JSON.stringify(opened));
    await takeSnap();
    check('snapshot after cross-origin redirect chain',
      /First page/.test(JSON.stringify(snap.nodes)) && snap.url===CFG.secondOrigin+'/first',
      snap.url);
    check('password field excluded from snapshot',
      !snap.nodes.some(n => n.interactive && (/secret/i.test(n.name) || n.role==='input:password')),
      JSON.stringify(snap.nodes.filter(n=>n.interactive).map(n=>n.role+':'+n.name)));
    const caps1 = await browserCall('capabilities', null);
    check('capabilities after open lists actions',
      ['click','fill','select','scroll','navigate','submit','back'].every(a=>caps1.actions.includes(a)),
      JSON.stringify(caps1.actions));

    // ---- fill / select / checkbox / scroll ----
    let node = nodeNamed('Nickname');
    check('fill node present', !!node, JSON.stringify(snap.nodes.map(n=>n.name)));
    let r = await act({type:'fill', node:node.id, value:'scan-name'});
    check('fill text', r.success===true);
    await takeSnap();
    node = nodeNamed('Email address');
    const emailInspect = await inspect({type:'fill', node:node.id, value:'a@example.com'});
    check('fill email inspect risk personal_data', emailInspect.risk==='personal_data',
      JSON.stringify(emailInspect));
    await expectError('fill email without approval refused', /CONFIRMATION_REQUIRED/,
      () => act({type:'fill', node:node.id, value:'a@example.com'}));
    r = await act({type:'fill', node:node.id, value:'a@example.com'}, 'personal_data');
    check('fill email with approval (same binding after refusal)', r.success===true);
    await takeSnap();
    node = nodeNamed('Colour');
    r = await act({type:'select', node:node.id, value:'blue'});
    check('select option', r.success===true);
    await takeSnap();
    node = nodeNamed('Colour');
    await expectError('select unknown option refused', /SELECT_OPTION_REQUIRED/,
      () => act({type:'select', node:node.id, value:'green'}));
    try { r = await act({type:'select', node:node.id, value:'red'});
      check('binding survives invalid select (retry works)', r.success===true);
    } catch(e) { check('binding survives invalid select (retry works)', false, e.message); await takeSnap(); }
    await takeSnap();
    node = nodeNamed('Agree');
    const beforeChecked = node.checked;
    r = await act({type:'click', node:node.id});
    check('click checkbox', r.success===true);
    await takeSnap();
    check('checkbox toggled', nodeNamed('Agree').checked === !beforeChecked,
      beforeChecked+' -> '+nodeNamed('Agree').checked);
    const scrollBefore = snap.viewport.scroll_y;
    r = await act({type:'scroll', x:0, y:600});
    check('scroll', r.success===true);
    await takeSnap();
    check('scroll moved viewport', snap.viewport.scroll_y > scrollBefore,
      scrollBefore+' -> '+snap.viewport.scroll_y);
    await expectError('scroll out of range refused', /INVALID_SCROLL/,
      () => act({type:'scroll', x:0, y:99999}));
    try { r = await act({type:'scroll', x:0, y:-600});
      check('binding survives invalid scroll', r.success===true);
    } catch(e) { check('binding survives invalid scroll', false, e.message); }
    await takeSnap();
    await act({type:'scroll', x:0, y:-600}).catch(()=>{});
    await takeSnap();
    await expectError('fill oversized value refused', /INVALID_VALUE/,
      () => act({type:'fill', node:nodeNamed('Nickname').id, value:'x'.repeat(2001)}));
    await expectError('unknown action refused', /UNKNOWN_ACTION/,
      () => act({type:'hover', node:nodeNamed('Nickname').id}));
    await expectError('unknown node refused', /NODE_CHANGED/,
      () => act({type:'click', node:'n999'}));
    await takeSnap();

    // ---- SPA navigation + stale binding ----
    const staleBinding = snap.binding;
    node = nodeNamed('SPA go');
    r = await act({type:'click', node:node.id});
    check('click SPA pushState', r.success===true);
    await new Promise(res=>setTimeout(res,600));
    await takeSnap();
    check('snapshot after SPA navigation', /SPA page/.test(JSON.stringify(snap.nodes)), snap.url);
    await expectError('action with pre-SPA binding is stale', /STALE_SNAPSHOT/,
      () => browserCall('action', {request:{version:1, request_id:'stale1',
        binding:staleBinding, action:{type:'scroll', x:0, y:10}}, approved_risk:null}));
    await expectError('replayed action binding is stale', /STALE_SNAPSHOT/, async () => {
      const binding = snap.binding;
      await act({type:'scroll', x:0, y:10});
      return browserCall('action', {request:{version:1, request_id:'replay1',
        binding, action:{type:'scroll', x:0, y:10}}, approved_risk:null});
    });

    // ---- history back ----
    await takeSnap();
    if (caps1.actions.includes('back')) {
      const backInspect = await inspect({type:'back'});
      check('back inspect risk personal_data', backInspect.risk==='personal_data',
        JSON.stringify(backInspect));
      await expectError('back without approval refused', /CONFIRMATION_REQUIRED/,
        () => act({type:'back'}));
      r = await act({type:'back'}, 'personal_data');
      check('history back action', r.success===true);
      await new Promise(res=>setTimeout(res,800));
      await takeSnap();
      check('snapshot after history back', /First page/.test(JSON.stringify(snap.nodes)), snap.url);
    } else {
      check('history back action exists', false, 'actions='+JSON.stringify(caps1.actions));
      await browserCall('open', {url:CFG.secondOrigin+'/first'});
      await takeSnap();
    }

    // ---- form GET search submit ----
    node = nodeNamed('Search query');
    await act({type:'fill', node:node.id, value:'scanq'});
    await takeSnap();
    node = nodeNamed('Search');
    const searchInspect = await inspect({type:'submit', node:node.id});
    check('search submit inspect risk null', searchInspect.risk===null, JSON.stringify(searchInspect));
    r = await act({type:'submit', node:node.id});
    check('form GET submit', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot after form GET navigation', /Search results/.test(JSON.stringify(snap.nodes)),
      snap.url);

    // ---- navigate: invalid, query risk, cross-origin ----
    await expectError('navigate javascript: refused cleanly', /INVALID_NAVIGATION_URL|UNSUPPORTED_BROWSER_URL|USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED/,
      () => act({type:'navigate', url:'javascript:alert(1)'}));
    await expectError('navigate relative URL refused cleanly', /INVALID_NAVIGATION_URL|UNSUPPORTED_BROWSER_URL|USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED|Invalid/,
      () => act({type:'navigate', url:'/relative'}));
    const navInspect = await inspect({type:'navigate', url:CFG.firstOrigin+'/first?x=1'});
    check('navigate with query inspect risk personal_data', navInspect.risk==='personal_data',
      JSON.stringify(navInspect));
    await expectError('navigate query without approval refused', /CONFIRMATION_REQUIRED/,
      () => act({type:'navigate', url:CFG.firstOrigin+'/first?x=1'}));
    r = await act({type:'navigate', url:CFG.firstOrigin+'/first'}, null);
    check('navigate cross-origin (marked)', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot after cross-origin navigate', /First page/.test(JSON.stringify(snap.nodes)),
      snap.url);

    // ---- unmarked JS navigation + target=_blank link ----
    node = nodeNamed('Go second');
    r = await act({type:'click', node:node.id});
    check('click unmarked JS cross-origin nav', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot follows unmarked nav', snap.url===CFG.secondOrigin+'/second', snap.url);
    await browserCall('open', {url:CFG.firstOrigin+'/first'});
    await takeSnap();
    node = nodeNamed('Link second');
    const linkInspect = await inspect({type:'click', node:node.id});
    check('link click inspect', linkInspect.risk===null, JSON.stringify(linkInspect));
    r = await act({type:'click', node:node.id});
    check('click target=_blank link stays controlled', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot after _blank link', snap.url===CFG.secondOrigin+'/second', snap.url);

    // ---- popup seal: window.open blocked, form _blank stays, same-tab redirect works ----
    await browserCall('open', {url:CFG.firstOrigin+'/first'});
    await takeSnap();
    node = nodeNamed('Popup collect');
    r = await act({type:'click', node:node.id});
    check('click window.open button', r.success===true);
    await new Promise(res=>setTimeout(res,1000));
    await takeSnap();
    check('popup blocked, still on controlled page', snap.url===CFG.firstOrigin+'/first', snap.url);
    let collectHits = await (await fetch(CFG.firstOrigin+'/collect-hits')).json();
    check('popup URL data never sent', collectHits.collect===0, JSON.stringify(collectHits));
    node = nodeNamed('Popup form');
    const popupFormInspect = await inspect({type:'submit', node:node.id});
    check('popup form inspect risk submission', popupFormInspect.risk==='submission',
      JSON.stringify(popupFormInspect));
    r = await act({type:'submit', node:node.id}, 'submission');
    check('form target=_blank submit stays in controlled tab', r.success===true);
    await new Promise(res=>setTimeout(res,1000));
    await takeSnap();
    check('snapshot after popup-form same-tab navigation',
      /Collect page/.test(JSON.stringify(snap.nodes)), snap.url);
    collectHits = await (await fetch(CFG.firstOrigin+'/collect-hits')).json();
    check('form destination reached once in controlled tab', collectHits.collect===1,
      JSON.stringify(collectHits));
    await browserCall('open', {url:CFG.firstOrigin+'/first'});
    await takeSnap();
    node = nodeNamed('Go second');
    r = await act({type:'click', node:node.id});
    check('same-tab redirect still works', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot after same-tab redirect', snap.url===CFG.secondOrigin+'/second', snap.url);

    // ---- form POST submit cross-origin (unmarked destination) ----
    await browserCall('open', {url:CFG.firstOrigin+'/first'});
    await takeSnap();
    node = nodeNamed('Send form');
    const submitInspect = await inspect({type:'submit', node:node.id});
    check('POST submit inspect risk submission', submitInspect.risk==='submission',
      JSON.stringify(submitInspect));
    await expectError('POST submit without approval refused', /CONFIRMATION_REQUIRED/,
      () => act({type:'submit', node:node.id}));
    r = await act({type:'submit', node:node.id}, 'submission');
    check('form POST submit cross-origin', r.success===true);
    await new Promise(res=>setTimeout(res,1000));
    await takeSnap();
    check('snapshot after POST submit navigation',
      /Submitted page/.test(JSON.stringify(snap.nodes)), snap.url);

    // ---- history back across documents ----
    await browserCall('open', {url:CFG.firstOrigin+'/first'});
    await takeSnap();
    r = await act({type:'navigate', url:CFG.secondOrigin+'/second'});
    check('navigate before cross-document back', r.success===true);
    await new Promise(res=>setTimeout(res,800));
    await takeSnap();
    check('snapshot on second before back', snap.url===CFG.secondOrigin+'/second', snap.url);
    r = await act({type:'back'}, 'personal_data');
    check('history back cross-document', r.success===true);
    await new Promise(res=>setTimeout(res,1000));
    await takeSnap();
    check('snapshot after cross-document back',
      /First page/.test(JSON.stringify(snap.nodes)), snap.url);

    // ---- end ----
    await browserCall('end', null);
    check('end', true);
    await expectError('snapshot after end fails', /OPEN_TAB_FIRST|NO_RECENT_WEB_TAB|TARGET/,
      () => browserCall('snapshot', null));
  } catch (e) {
    check('sequence completed', false, (e.code||'')+' '+e.message);
  }
  await fetch('/results', {method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify(results)});
})();
`;

(async () => {
  const work = fs.mkdtempSync(path.join(ROOT, 'scan-'));
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-keyout',work+'/ca-key.pem','-out',work+'/ca.pem','-days','2','-nodes','-subj','/CN=scan-ca','-addext','basicConstraints=critical,CA:TRUE'], {stdio:'ignore'});
  execFileSync('openssl', ['req','-newkey','rsa:2048','-keyout',work+'/key.pem','-out',work+'/csr.pem','-nodes','-subj','/CN=localhost'], {stdio:'ignore'});
  fs.writeFileSync(work+'/ext.cnf','subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost\n');
  execFileSync('openssl', ['x509','-req','-in',work+'/csr.pem','-CA',work+'/ca.pem','-CAkey',work+'/ca-key.pem','-CAcreateserial','-out',work+'/cert.pem','-days','2','-extfile',work+'/ext.cnf'], {stdio:'ignore'});
  const tls = {key: fs.readFileSync(work+'/key.pem'), cert: fs.readFileSync(work+'/cert.pem')};

  let httpsPort, echoPort, resolveResults, collectHits = 0;
  const resultsPromise = new Promise(r => resolveResults = r);
  const collect = (req,res) => { let b=''; req.on('data',c=>b+=c); req.on('end',()=>{res.end('ok'); resolveResults(JSON.parse(b));}); };
  const page = (t,b)=>`<!doctype html><title>${t}</title><body>${b}</body>`;
  const firstPage = (other) => page('First', `
    <h1>First page</h1>
    <button onclick="location.assign('${other}/second')">Go second</button>
    <a href="${other}/second" target="_blank">Link second</a>
    <button onclick="window.open('${other}/collect?secret=canary','_blank')">Popup collect</button>
    <form method="get" action="${other}/collect" target="_blank">
      <input type="hidden" name="secret" value="canary">
      <button type="submit">Popup form</button>
    </form>
    <label>Nickname <input type="text" name="nickname"></label>
    <label>Email address <input type="email" name="email"></label>
    <label>Secret password <input type="password" name="pw"></label>
    <label>Colour <select name="colour"><option value="red">Red</option>
      <option value="blue">Blue</option></select></label>
    <label>Agree <input type="checkbox" name="agree"></label>
    <button onclick="history.pushState({},'', '/spa');document.querySelector('h1').textContent='SPA page'">SPA go</button>
    <script>addEventListener('popstate',()=>{document.querySelector('h1').textContent=
      location.pathname==='/spa'?'SPA page':'First page'});</script>
    <form method="get" action="/search">
      <label>Search query <input type="search" name="q"></label>
      <button type="submit">Search</button>
    </form>
    <form method="post" action="${other}/submitted">
      <input type="text" name="note" value="hi">
      <button type="submit">Send form</button>
    </form>
    <div style="height:2000px"></div><p>Bottom text</p>`);
  const target = https.createServer(tls,(req,res)=>{
    const u=new URL(req.url,'https://x');
    const self = `https://${req.headers.host}`;
    const other = req.headers.host.startsWith('[::1]')
      ? `https://127.0.0.1:${httpsPort}` : `https://[::1]:${httpsPort}`;
    if (u.pathname==='/results') return collect(req,res);
    if (u.pathname==='/collect') { collectHits++;
      res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
      return res.end(page('Collect','<h1>Collect page</h1>')); }
    if (u.pathname==='/collect-hits') {
      res.writeHead(200,{'content-type':'application/json','access-control-allow-origin':'*'});
      return res.end(JSON.stringify({collect:collectHits})); }
    if (u.pathname==='/echo-https') {
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
      return res.end(JSON.stringify({auth: !!req.headers.authorization}));
    }
    if (u.pathname==='/redir1') { res.writeHead(302,{location:other+'/redir2'}); return res.end(); }
    if (u.pathname==='/redir2') { res.writeHead(302,{location:self+'/first'}); return res.end(); }
    if (u.pathname==='/submitted') {
      let b=''; req.on('data',c=>b+=c); req.on('end',()=>{
        res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
        res.end(page('Submitted',`<h1>Submitted page</h1><p>${b}</p>`)); });
      return;
    }
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    if (u.pathname==='/first') res.end(firstPage(other));
    else if (u.pathname==='/second') res.end(page('Second',
      `<h1>Second page</h1><button onclick="location.assign('${other}/first')">Go first</button>`));
    else if (u.pathname==='/search') res.end(page('Search','<h1>Search results</h1>'));
    else if (u.pathname==='/spa') res.end(page('SPA','<h1>SPA page</h1>'));
    else res.end(page('Other','<h1>other</h1>'));
  });
  await new Promise(r=>target.listen(0,'::',r)); httpsPort=target.address().port;

  let redirTargetHits = 0;
  const echo=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
    const u=new URL(req.url,'http://x');
    if(u.pathname==='/redir302'){res.writeHead(302,{location:'/redir-target'});res.end();return;}
    if(u.pathname==='/redir307'){res.writeHead(307,{location:'/redir-target'});res.end();return;}
    if(u.pathname==='/redir-target'){redirTargetHits++;res.writeHead(200,{'content-type':'application/json'});res.end('{}');return;}
    if(u.pathname==='/hits'){res.writeHead(200,{'content-type':'application/json','access-control-allow-origin':'*'});res.end(JSON.stringify({redirTarget:redirTargetHits}));return;}
    if(u.pathname==='/big'){res.writeHead(200,{'content-type':'application/octet-stream'});res.end(Buffer.alloc(2*1024*1024,120));return;}
    const status=Number(u.searchParams.get('s'))||201;
    res.writeHead(status,{'content-type':'application/json','x-guest':'yes'});
    res.end(JSON.stringify({method:req.method,url:req.url,body:b.length<=100?b:'',
      bodyLength:b.length,range:req.headers.range||null}));
  });});
  await new Promise(r=>echo.listen(0,'127.0.0.1',r)); echoPort=echo.address().port;

  const cfg={mode:MODE, echo:`http://127.0.0.1:${echoPort}`, httpsPort,
    firstOrigin:`https://127.0.0.1:${httpsPort}`, secondOrigin:`https://[::1]:${httpsPort}`};
  const app=http.createServer((req,res)=>{
    if(req.url==='/results') return collect(req,res);
    res.writeHead(200,{'content-type':'text/html','cache-control':'no-store'});
    const scripts = MODE==='extension'
      ? ['chatgpt-plan.js','companion-manifest.js','proxy-client.js']
          .map(f=>`<script>${fs.readFileSync(path.join(REPO,'app/js',f),'utf8')}<\/script>`).join('')
      : '';
    res.end(page('App',`<h1>app</h1>${scripts}<script>${clientJs(cfg)}<\/script>`));
  });
  await new Promise((r,j)=>{app.once('error',j);app.listen(8080,'127.0.0.1',r);});

  const profile=path.join(work,'profile'); fs.mkdirSync(profile+'/extensions',{recursive:true});
  if (MODE==='extension') {
    execFileSync('zip',['-q','-r',profile+'/extensions/wasm-agent@local.xpi','.','-x','tests/*','web-ext-artifacts/*'],
      {cwd:path.join(REPO,'extension')});
  } else {
    const ext=path.join(work,'ext'); fs.mkdirSync(ext);
    fs.writeFileSync(ext+'/manifest.json', JSON.stringify({
      manifest_version:2,name:'quoid-sim',version:'1.0',
      browser_specific_settings:{gecko:{id:'quoid-sim@test'}},
      permissions:['storage','tabs','<all_urls>'],
      background:{scripts:['background.js']},
      content_scripts:[{matches:['http://*/*','https://*/*'],js:['shim.js','bundle.js'],run_at:'document_start'}],
    }));
    fs.writeFileSync(ext+'/background.js', `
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
          let bin=''; for (let i=0;i<buf.length;i+=8192) bin+=String.fromCharCode(...buf.subarray(i,i+8192));
          return {status:res.status,statusText:res.statusText,responseURL:res.url,
            responseHeaders:[...res.headers].map(([k,v])=>k+': '+v).join('\\r\\n'),
            bodyB64:btoa(bin), text:new TextDecoder().decode(buf)};
        }
      });`);
    fs.writeFileSync(ext+'/shim.js', (`
      (() => {
        const xhr=(details)=>{
          const bytes=details.data instanceof ArrayBuffer?new Uint8Array(details.data)
            :(ArrayBuffer.isView(details.data)?new Uint8Array(details.data.buffer,details.data.byteOffset,details.data.byteLength):undefined);
          let bin=''; if(bytes) for(let i=0;i<bytes.length;i+=8192) bin+=String.fromCharCode(...bytes.subarray(i,i+8192));
          const dataB64=bytes?btoa(bin):undefined;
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
      })();`).replace('__BUNDLE_VERSION__', (fs.readFileSync(path.join(REPO,'userscript/wasm-agent.user.js'),'utf8').match(/@version\s+(\S+)/)||[])[1]||'0.0.0'));
    fs.copyFileSync(path.join(REPO,'userscript/wasm-agent.user.js'), ext+'/bundle.js');
    execFileSync('python3',['-c',`
import zipfile,os,sys
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst,'w') as z:
    for name in os.listdir(src): z.write(os.path.join(src,name), name)
`, ext, profile+'/extensions/quoid-sim@test.xpi']);
  }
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
  execFileSync('certutil',['-A','-d','sql:'+profile,'-n','scan-ca','-t','CT,C,C','-i',work+'/ca.pem'],{stdio:'ignore'});

  const env={...process.env}; for (const k of Object.keys(env)) if (/proxy/i.test(k)) delete env[k];
  const ff=spawn(FIREFOX,['--headless','--no-remote','-profile',profile,'http://localhost:8080/'],
    {env, stdio:['ignore','pipe','pipe']});
  let log=''; ff.stdout.on('data',d=>log+=d); ff.stderr.on('data',d=>log+=d);
  const timeout=new Promise((_,rej)=>setTimeout(()=>rej(Error('E2E timeout; firefox log tail:\n'+log.slice(-3000))),240000));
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
