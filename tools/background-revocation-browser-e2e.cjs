// Integration regression for Issue #37 H1. Run against an actual Trunk
// release build: Chromium executes the shipped service worker, its real
// IndexedDB queue, and runBackgroundLocal in the built Rust/WASM runtime.
// Only the loopback model server is fake; no model credentials are used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE ||
  require.resolve('playwright', {paths: [__dirname, path.resolve('app')]}));

const dist = path.resolve(process.env.BACKGROUND_DIST || 'app/dist-release');
const mime = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript',
  '.css':'text/css', '.wasm':'application/wasm', '.json':'application/json',
  '.webmanifest':'application/manifest+json', '.png':'image/png',
  '.svg':'image/svg+xml', '.woff2':'font/woff2',
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(probe, description, timeout = 20000) {
  const expires = Date.now() + timeout;
  while (Date.now() < expires) {
    const value = await probe();
    if (value) return value;
    await sleep(100);
  }
  throw Error('Timed out: ' + description);
}
function sse(res, delta, finish) {
  if (res.destroyed || res.writableEnded) return;
  res.setHeader('Content-Type','text/event-stream');
  const emit = (delta, finish_reason) => res.write('data: ' + JSON.stringify({
    id:'chatcmpl-issue37-e2e', object:'chat.completion.chunk',
    model:'local-test-model', choices:[{index:0, delta, finish_reason}],
  }) + '\n\n');
  emit({role:'assistant', ...delta}, null);
  emit({}, finish);
  res.end('data: [DONE]\n\n');
}
function writeCanary(res, name) {
  sse(res, {tool_calls:[{index:0, id:'call-'+name, type:'function',
    function:{name:'write_file', arguments:JSON.stringify({
      path:'revocation-e2e/'+name+'.txt', content:'fixture '+name,
    })}}]}, 'tool_calls');
}

async function main() {
  assert(fs.statSync(path.join(dist,'service-worker.js')).isFile(), 'build the actual Trunk dist before running');
  const signals = new Map(), calls = [], held = new Map();
  let handlerError;
  const cases = ['ticket-revoked', 'epoch-revoked', 'control-before-epoch', 'control-after-epoch'];
  const server = http.createServer((req,res) => void handle(req,res).catch(error => {
    handlerError ??= error;
    if (!res.headersSent) res.writeHead(500);
    res.end(String(error));
  }));
  async function handle(req,res) {
    const {pathname} = new URL(req.url,'http://localhost');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      let data = '';
      for await (const chunk of req) data += chunk;
      const payload = JSON.parse(data);
      assert.equal(req.headers.authorization, undefined, 'fake provider is explicitly keyless');
      const text = JSON.stringify(payload.messages);
      const name = cases.find(key => text.includes('fixture-job:'+key));
      assert(name, 'only the intended fixture job reaches the loopback provider');
      const n = calls.filter(call => call.name === name).length + 1;
      const last = payload.messages.at(-1);
      calls.push({name, n, role:last?.role});
      console.log('provider call', name, n, last?.role);
      if (name.endsWith('-revoked')) {
        // Hold the first provider response, including response headers, while
        // the browser revokes the running ticket. If network cancellation
        // does not close the socket, explicitly offer a late write_file call
        // after observing an independent completed job.
        if (n !== 1) return sse(res, {content:'UNEXPECTED follow-up'}, 'stop');
        assert(payload.tools.some(def => def.function?.name === 'write_file'),
          'revoked job was genuinely eligible to write to its scoped OPFS path');
        const item = {res, closed:false};
        held.set(name, item);
        res.once('close', () => { item.closed = true; });
        signals.set(name, true);
        return;
      }
      if (n === 1) {
        assert(payload.tools.some(def => def.function?.name === 'write_file'),
          'positive control can call the same tool');
        return writeCanary(res, name);
      }
      assert.equal(n, 2, 'positive control makes one tool call then finishes');
      assert.equal(last.role, 'tool');
      assert.match(String(last.content), /wrote \d+ bytes to revocation-e2e\//);
      return sse(res, {content:'success '+name}, 'stop');
    }
    if (pathname === '/v1/models' && req.method === 'GET')
      return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({
        object:'list', data:[{id:'local-test-model',object:'model'}],
      }));
    const file = path.resolve(dist, decodeURIComponent(pathname).slice(1) || 'index.html');
    if (!file.startsWith(dist+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile())
      return res.writeHead(404).end();
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Content-Type',mime[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  }
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({
      headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE,
      args:['--no-sandbox','--disable-dev-shm-usage',
        ...(process.env.CHROMIUM_SINGLE_PROCESS==='1' ? ['--single-process','--disable-gpu'] : [])],
    });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    page.on('pageerror', error => console.error('page error:',error.message));
    page.on('console', msg => {
      if (process.env.BACKGROUND_TRACE || msg.type()==='error') console.error('page:',msg.text().slice(0,500));
    });
    await page.goto(origin+'/', {waitUntil:'load'});
    await page.waitForFunction(() => navigator.serviceWorker.controller &&
      typeof wasmAgentBackgroundRequest === 'function', null, {timeout:45000});
    assert(ctx.serviceWorkers().some(worker => worker.url()===origin+'/service-worker.js'),
      'real PWA service worker controls the browser');
    console.log('PWA service worker installed, activated and controlling test page');
    // Fixture tickets use real WebCrypto HMAC signing, equivalent to the
    // background ticket wire format; the app's vault is not involved.
    await page.evaluate(async origin => {
      const canonical = value => value===null || typeof value!=='object' ? JSON.stringify(value) :
        Array.isArray(value) ? '['+value.map(canonical).join(',')+']' :
          '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
      const signKey = await crypto.subtle.importKey('raw',raw,{name:'HMAC',hash:'SHA-256'},false,['sign']);
      const providerRef = {profileId:'test-provider',credentialEpoch:'test-configuration'};
      const bundle = {
        providerRef,
        provider: JSON.stringify([{kind:'openai',base_url:origin+'/v1',model:'local-test-model',
          requires_auth:false,max_tokens:1024},'']),
        kind:'OpenAi',secret:false,extensionProxy:false,userscriptProxy:false,
      };
      window.bgSend = async request => JSON.parse(await wasmAgentBackgroundRequest(JSON.stringify(request)));
      window.bgProvision = async epoch => bgSend({action:'provision',macKey:b64(raw),
        credentials:[bundle],revokeEpoch:epoch});
      window.bgTicket = async epoch => {
        const ticket = {v:2,ticketId:crypto.randomUUID(),issuedBy:'app',parentTicketId:null,
          providerRef,secret:false,tier:'B',revokeEpoch:epoch,expiresAt:Date.now()+300000,
          budget:{maxTurns:8,maxRuns:2,maxWallMs:180000,perRunDeadlineMs:90000},
          scope:{tools:['write_file'],writePaths:['revocation-e2e'],readPaths:['revocation-e2e'],
            origins:[origin],browserOrigins:[],browserActions:[],plugins:[],memory:'none'}};
        ticket.mac=b64(await crypto.subtle.sign('HMAC',signKey,new TextEncoder().encode(canonical(ticket))));
        return ticket;
      };
      window.bgEnqueue = (ticket, name) => bgSend({action:'enqueue',ticket,
        payload:{task:'fixture-job:'+name+' Carry out the fixture provider instructions.',readWorkspace:true}});
      window.bgReadCanary = async name => {
        try {
          let dir=await navigator.storage.getDirectory();
          for(const part of ['wasm-agent','workspace','revocation-e2e']) dir=await dir.getDirectoryHandle(part);
          return await (await (await dir.getFileHandle(name+'.txt')).getFile()).text();
        }catch(error) {if(error.name==='NotFoundError')return null;throw error;}
      };
      await bgSend({action:'policy',enabled:true,notifications:false});
      await bgProvision(0);
    },origin);
    const send = request => page.evaluate(request=>bgSend(request),request);
    const listRow = async id => (await send({action:'list'})).find(row=>row.id===id);
    const readCanary = name => page.evaluate(name=>bgReadCanary(name),name);
    const enqueue = async (name,epoch) => {
      const ticket = await page.evaluate(epoch=>bgTicket(epoch),epoch);
      const row = await page.evaluate(({ticket,name})=>bgEnqueue(ticket,name),{ticket,name});
      return {ticket,row};
    };
    const awaitState = async (id,state,timeout) => until(async()=>{
      if(handlerError)throw handlerError;
      const row=await listRow(id);
      if(row?.state===state)return row;
      if(row && ['failed','needs_attention','cancelled','completed'].includes(row.state))
        assert.fail('Unexpected terminal state: '+JSON.stringify(row));
      return false;
    },'job '+id+' -> '+state,timeout);
    const assertRejectedTicket = async ({ticket},name) => {
      await assert.rejects(
        page.evaluate(({ticket,name})=>bgEnqueue(ticket,name),{ticket,name}),
        /BG_TICKET_REVOKED/, 'replayed revoked ticket must stay invalid');
    };
    async function revokeAndCheck(name,{epoch,control,raiseEpoch}) {
      const job=await enqueue(name,epoch);
      await until(()=>{if(handlerError)throw handlerError; return signals.get(name);},
        'real wasm provider call '+name,30000);
      assert.equal((await listRow(job.row.id)).state,'running');
      const revokedAt=Date.now();
      if(raiseEpoch) await page.evaluate(epoch=>bgProvision(epoch),epoch+1);
      else assert.equal(await send({action:'revoke',ticketId:job.ticket.ticketId}),1,
        'user ticket revoke must count the running row');
      const stopped=await awaitState(job.row.id,'cancelled',10000);
      assert.equal(stopped.error,'BG_TICKET_REVOKED');
      assert.equal(await send({action:'read',id:job.row.id}),null,'no readable result remained');
      await assertRejectedTicket(job,name);
      assert.equal(await readCanary(name),null);
      console.log('cancelled with BG_TICKET_REVOKED after',Date.now()-revokedAt,'ms');
      // Do not release the stalled response yet. A queue only marking the
      // row cancelled, but keeping the actual WASM run stuck, cannot finish
      // this positive control before the old 90s per-run deadline.
      const independent=await enqueue(control,epoch+(raiseEpoch?1:0));
      await awaitState(independent.row.id,'completed',25000);
      const result=await send({action:'read',id:independent.row.id});
      assert.equal(result.text,'success '+control);
      assert.equal(await readCanary(control),'fixture '+control,
        'live control proves that actual WASM and scoped file writes work');
      const stale=held.get(name);
      writeCanary(stale.res,name); // no-op for a physically closed connection
      await sleep(750);
      assert.equal(calls.filter(call=>call.name===name).length,1,'revoked model never follows up');
      assert.equal(await readCanary(name),null,'late write tool was never executed');
      assert.equal((await listRow(job.row.id)).state,'cancelled');
      assert.equal(await send({action:'read',id:job.row.id}),null);
      console.log('PASS',name,'control completed while old response withheld, late output ignored');
    }
    await revokeAndCheck('ticket-revoked',{epoch:0,control:'control-before-epoch',raiseEpoch:false});
    await revokeAndCheck('epoch-revoked',{epoch:0,control:'control-after-epoch',raiseEpoch:true});
    assert.equal(calls.length,6,'two stalled requests and two real two-turn positive controls');
    if(handlerError)throw handlerError;
    console.log('PASS actual Chromium PWA service worker + IndexedDB + WASM: ticket and epoch revocation, cancelled rows, no late tool/action/model follow-up, fresh jobs still complete.');
  } finally {
    for (const {res} of held.values()) if (!res.writableEnded) res.destroy();
    await browser?.close();
    server.closeAllConnections?.();
    await new Promise(resolve=>server.close(resolve));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
