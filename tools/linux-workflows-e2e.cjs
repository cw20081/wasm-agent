// Opt-in, real OpenAI-compatible provider. Uses synthetic data and an isolated browser.
// Build app/dist and cargo build -p broker --example ui_fixture first.
// LIVE_ENDPOINT=https://.../v1/chat/completions MODEL=... LIVE_KEY=... node tools/linux-workflows-e2e.cjs
// Set ASSET_DIR for a local cache of the pinned downloads (by basename).
// CASES=ledger runs six related live prompts. CASES=batch runs a three-turn job handoff.
// CASES=compaction checks manual compaction and reload with a live provider.
// CASES=auto-compaction needs WASM_AGENT_FIXTURE_CONTEXT_LIMIT=8192 (or a larger budget)
// and WASM_AGENT_FIXTURE_OUTPUT_LIMIT=1024. It injects one failed manual summary.
// CASES=project exercises Git and data reconciliation. CASES=remote clones a public GitHub repo.
// CASES=service,checkpoint,jobs,gui or CASES=mirror,rust, CASES=go, CASES=docker,container
// exercise the browser and guest directly without a model. Use a fresh VM per group.
// CASES=dockerHub checks Docker Hub itself (requires a route supporting registry redirects).
const optInCases = new Set([
  'remote',
  'checkpoint',
  'service',
  'project',
  'go',
  'rust',
  'npm',
  'docker',
  'dockerHub',
  'mirror',
  'container',
  'environment',
  'handoff-source','handoff-resume',
  'registry-probe',
  'provider-context',
]);
const direct = process.env.CASES?.split(',').every(
  (x) => x === 'gui' || x === 'jobs' || optInCases.has(x),
);
const toolLoop=['tool-loop-context','tool-loop-error'].includes(process.env.CASES);
const simulatedProvider=process.env.CASES==='long-context'||toolLoop;
const liveLong=process.env.CASES==='long-context-live';
const {
  LIVE_ENDPOINT,
  MODEL = direct || simulatedProvider ? 'direct-test' : undefined,
  LIVE_KEY,
  ASSET_DIR,
} = process.env;
if (!direct && !simulatedProvider && (!LIVE_ENDPOINT || !MODEL))
  throw Error('Set LIVE_ENDPOINT and MODEL for a live test');
const endpoint = new URL(direct || simulatedProvider ? 'http://127.0.0.1' : LIVE_ENDPOINT);
const localModel=!direct&&!simulatedProvider&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
if (
  endpoint.protocol !== 'https:' &&
  !(
    endpoint.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
  )
)
  throw Error('Use HTTPS or loopback');
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http'),
  cp = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || '../app/node_modules/playwright');
const root = process.cwd(),
  dist = path.resolve(process.env.APP_DIST || 'app/dist');
async function asset(url, sha) {
  const file = ASSET_DIR && path.join(ASSET_DIR, path.basename(url));
  let data;
  if (file && fs.existsSync(file)) data = fs.readFileSync(file);
  else {
    const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
    if (!res.ok) throw Error('Asset HTTP ' + res.status);
    data = Buffer.from(await res.arrayBuffer());
  }
  if (
    require('node:crypto').createHash('sha256').update(data).digest('hex') !==
    sha
  )
    throw Error('Asset checksum mismatch ' + url);
  return data;
}
const assets = new Map();
let modelRelay;
const server = http.createServer(async (req, res) => {
  if (req.url === '/v1/chat/completions' && modelRelay) {
    try { await modelRelay(req,res); } catch (error) {
      console.error('Benchmark relay:',error.message);
      res.destroy();
    }
    return;
  }
  const resource = assets.get(req.url);
  if (resource) {
    try {
      const bytes = await asset(resource.original, resource.sha256);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length,
      });
      return res.end(bytes);
    } catch (error) {
      console.error(error.message);
      res.writeHead(502);
      return res.end();
    }
  }
  const file = path.resolve(
    dist,
    '.' +
      new URL(req.url, 'http://localhost').pathname.replace(
        /^\/$/,
        '/index.html',
      ),
  );
  if (
    !file.startsWith(dist + '/') ||
    !fs.statSync(file, { throwIfNoEntry: false })?.isFile()
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.writeHead(200, {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Content-Type':
      {
        '.js': 'text/javascript',
        '.wasm': 'application/wasm',
        '.json': 'application/json',
        '.css': 'text/css',
      }[path.extname(file)] || 'text/html',
  });
  fs.createReadStream(file).pipe(res);
});
(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const fixture = JSON.parse(
    cp.execFileSync('target/debug/examples/ui_fixture', [base + '/v1', MODEL]),
  );
  const extension = path.resolve('extension');
  const browser = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--disable-dev-shm-usage',
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
    ],
    viewport: { width: 1360, height: 950 },
  });
  try {
    const worker =
      browser.serviceWorkers()[0] ??
      (await browser.waitForEvent('serviceworker'));
    const page = await browser.newPage({locale:'zh-TW'});
    await page.goto(new URL('/options.html', worker.url()).href);
    await page.evaluate(
      (origin) => chrome.storage.local.set({ appOrigins: [origin] }),
      base,
    );
    const handoff=['handoff-source','handoff-resume'].includes(process.env.CASES);
    page.on('dialog', (dialog) => {
      // Only the deterministic public clone test needs Git's upload-pack POST.
      if (
        direct &&
        process.env.CASES.split(',').includes('remote') &&
        /https:\/\/github\.com \((GET|POST)\)/.test(dialog.message())
      )
        return dialog.accept();
      return /https:\/\/(production\.cloudfront\.docker\.com|production\.cloudflare\.docker\.com|docker-images-prod\.[a-f0-9]+\.r2\.cloudflarestorage\.com|deb\.debian\.org|dns\.google|mirror\.gcr\.io|registry-1\.docker\.io|auth\.docker\.io|dl\.google\.com|dl-cdn\.alpinelinux\.org|nodejs\.org|registry\.npmjs\.org) \((GET|HEAD)\)/.test(
        dialog.message(),
      ) || handoff&&dialog.message().startsWith('同步完成')
        ? dialog.accept()
        : dialog.dismiss();
    });
    await page.addInitScript(
      (v) =>
        window.top === window &&
        !localStorage.getItem('wasm-agent/vault/v1') &&
        localStorage.setItem('wasm-agent/vault/v1', v),
      fixture.vault,
    );
    let count = 0,
      lastRequest = 0;
    const calls = [];
    let lastMessages = [];
    let failNextSummary = false;
    let failedSummaries = 0;
    let simulatedSummaries = 0;
    let fixtureReads=0;
    const observedFiles=new Set();
    const requests = [];
    const completedRequests = [];
    const summaryRequest = messages => JSON.stringify(messages.at(-1)).includes(
      'Please summarize the conversation history provided in the system prompt.');
    if (handoff) {
      // Intercepting every PUT copies entire guest images across the
      // Playwright transport. Apply the same allowlist in Chromium.
      const network = await browser.newCDPSession(page);
      await network.send('Network.enable', {maxPostDataSize: 0});
      await network.send('Network.setBlockedURLs', {
        urlPatterns: [base, 'http://127.0.0.1:19848'].map(origin => ({
          urlPattern: origin + '/*', block: false,
        })),
        urls: ['http://*', 'https://*'],
      });
    } else {
      await page.route('**/*', route =>
        route.request().url().startsWith(base + '/') ? route.continue() : route.abort(),
      );
    }
    modelRelay=async (request,responseToBrowser)=>{
      request.setEncoding('utf8');
      let input='';
      for await(const chunk of request)input+=chunk;
      const b=JSON.parse(input);
      const reply=({status,contentType,body})=>responseToBrowser.writeHead(status,{'Content-Type':contentType}).end(body);
      if (direct) return responseToBrowser.writeHead(404).end();
      if (
        b.model !== MODEL ||
        request.headers.authorization !== 'Bearer p5-fake-api-key'
      )
        return responseToBrowser.writeHead(403).end();
      count++;
      lastMessages = b.messages;
      const tools = b.messages
        .filter((x) => x.role === 'assistant')
        .flatMap((x) => x.tool_calls || []);
      for (const t of tools)
        if (!calls.some((x) => x.id === t.id)) calls.push(t);
      if (['compaction', 'auto-compaction'].includes(process.env.CASES)) requests.push(b.messages);
      const summary = summaryRequest(b.messages);
      if (failNextSummary && summary) {
        failNextSummary = false;
        failedSummaries++;
        return reply({
          status: 400, contentType: 'application/json',
          body: JSON.stringify({error:{message:'Synthetic summary request failure'}}),
        });
      }
      if(simulatedProvider){
        if(toolLoop){
          const prompt=JSON.stringify(b.messages);
          for(let index=1;index<=3;index++)
            if(prompt.includes('FILE-'+index+' data'))observedFiles.add(index);
        }
        if(summary) {
          simulatedSummaries++;
          if(process.env.CASES==='tool-loop-error'&&simulatedSummaries===1) {
            failedSummaries++;
            return reply({status:400,contentType:'application/json',
              body:JSON.stringify({error:{message:'Synthetic automatic compaction failure'}})});
          }
        }
        let delta={role:'assistant',content:summary?'Accumulated test data summarized.':'OK'};
        let finish='stop';
        if(!summary && toolLoop && fixtureReads<3){
          fixtureReads++;
          delta={role:'assistant',tool_calls:[{index:0,id:'fixture-'+fixtureReads,type:'function',
            function:{name:'read_file',arguments:JSON.stringify({path:'context-'+fixtureReads+'.txt'})}}]};
          finish='tool_calls';
        }
        // Keep synthetic usage proportional to the actual request, including
        // schemas. A constant 100 tokens even for 30KB inputs poisons calibration.
        const promptTokens=Math.ceil(Buffer.byteLength(JSON.stringify([b.messages,b.tools]))/4);
        const frames=[
          {choices:[{index:0,delta,finish_reason:null}]},
          {choices:[{index:0,delta:{},finish_reason:finish}],usage:{prompt_tokens:promptTokens,completion_tokens:2,total_tokens:promptTokens+2}},
        ].map(frame=>({id:'fixture-completion-'+count,object:'chat.completion.chunk',
          model:MODEL,created:1,...frame}));
        return reply({status:200,contentType:'text/event-stream',
          body:frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')+'data: [DONE]\n\n'});
      }
      console.log('request', count, b.messages.at(-1).role);
      console.log('last tool', tools.at(-1)?.function.name);
      const delay = (localModel ? 0 : Number(process.env.LIVE_INTERVAL_MS || 4300)) - (Date.now() - lastRequest);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      lastRequest = Date.now();
      if (count > (liveLong ? 250 : 65)) return responseToBrowser.writeHead(429).end();
      try {
        const aborted=new AbortController();
        responseToBrowser.once('close',()=>aborted.abort());
        let started = Date.now();
        const submit = () => fetch(endpoint, {
          method: 'POST',
          signal: AbortSignal.any([aborted.signal,AbortSignal.timeout(localModel?180000:90000)]),
          redirect: 'error',
          headers: {
            ...(LIVE_KEY && { Authorization: 'Bearer ' + LIVE_KEY }),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(b),
        });
        let response = await submit();
        for (let retry=0;liveLong&&response.status===429&&retry<2;retry++) {
          const after=Number(response.headers.get('retry-after'));
          const limit=(await response.json().catch(()=>null))?.error?.details;
          const interval=limit?.find(row=>row.retryDelay)?.retryDelay;
          const quota=limit?.flatMap(row=>row.violations||[]).map(row=>row.quotaId).filter(Boolean);
          const cooldown=Math.min(8,after>0?after:Number.parseFloat(interval)||8);
          console.log('Benchmark rate limited, retry in seconds',cooldown,quota||[]);
          await new Promise(resolve=>setTimeout(resolve,cooldown*1000));
          started=Date.now();
          lastRequest=started;
          response=await submit();
        }
        const contentType=response.headers.get('content-type')||'application/json';
        responseToBrowser.writeHead(response.status,{'Content-Type':contentType});
        responseToBrowser.flushHeaders();
        if (!response.ok) console.log('Provider HTTP', response.status);
        const decoder=new TextDecoder();
        let body='';
        for await(const chunk of response.body||[]){
          if(liveLong)body+=decoder.decode(chunk,{stream:true});
          if(!responseToBrowser.write(chunk))await new Promise(resolve=>{
            const ready=()=>{responseToBrowser.off('close',ready);responseToBrowser.off('drain',ready);resolve();};
            responseToBrowser.once('close',ready);
            responseToBrowser.once('drain',ready);
          });
        }
        if (liveLong) {
          body+=decoder.decode();
          const frames = body.split('\n').filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6)));
          const usage = frames.map(frame=>frame.usage).findLast(row=>row?.prompt_tokens>0);
          const finishes = frames.flatMap(frame=>frame.choices||[]).map(choice=>choice.finish_reason).filter(Boolean);
          completedRequests.push({summary,status:response.status,usage,finishes,ms:Date.now()-started});
        }
        responseToBrowser.end();
      } catch (e) {
        if(liveLong)completedRequests.push({summary,status:0,ms:0});
        console.log(e.message);
        responseToBrowser.destroy();
      }
    };
    await page.goto(base + '/?ui=html');
    async function unlock() {
      await page.waitForSelector('html[data-client-ready=true]');
      await page.locator('#recovery:enabled').evaluate((b, k) => {
        document.querySelector('#key').value = k;
        b.click();
      }, fixture.recovery);
      await page.waitForSelector('#send:enabled', { timeout: 60000 });
    }
    await unlock();
    async function send(s) {
      await page.fill('#prompt', s);
      await page.click('#send');
      await page.waitForSelector('#send:enabled', { timeout: localModel?240000:150000 });
    }
    if(process.env.CASES==='registry-probe'){
      await worker.evaluate(()=>{
        globalThis.receipts=[];
        chrome.webRequest.onHeadersReceived.addListener(d=>{
          const location=d.responseHeaders?.find(h=>h.name.toLowerCase()==='location');
          receipts.push([new URL(d.url).hostname,d.statusCode,d.initiator,location?new URL(location.value,d.url).hostname:null]);
        },{urls:['https://*.docker.io/*']},['responseHeaders']);
      });
      try{
        console.log(await page.evaluate(async()=>{
          async function get(url,headers=[],registryRead=false){
            const {reader,status,headers:response}=await wasmAgentPlan('auto','http',JSON.stringify({route:'guest-http',url,method:'GET',headers,registryRead}));
            if(status===307)return {destination:new URL(new Headers(response).get('x-agent-redirect')).hostname};
            if(status!==200)throw Error('HTTP '+status+' '+new URL(url).hostname);
            let all='';
            for(;;){const {done,value}=await reader.read();if(done)break;all+=new TextDecoder().decode(value);}
            return JSON.parse(all);
          }
          const base='https://registry-1.docker.io/v2/library/hello-world/';
          const {token}=await get('https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/hello-world:pull');
          const headers=[['authorization','Bearer '+token],['accept','application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json']];
          const list=await get(base+'manifests/latest',headers);
          const manifest=await get(base+'manifests/'+list.manifests.find(m=>m.platform.architecture==='arm64').digest,headers);
          const result=await get(base+'blobs/'+manifest.config.digest,headers,true);
          return {destination:result.destination,arch:result.architecture};
        }));
      }finally{console.log('Registry receipts',await worker.evaluate(()=>receipts));}
      return;
    }
    if(process.env.CASES==='provider-context'){
      const assert=require('node:assert/strict');
      await page.locator('#settings-toggle').click();
      await page.locator('#profiles').getByRole('button',{name:'改',exact:true}).click();
      const field=page.locator('#provider-context-limit');
      assert.equal(await field.inputValue(),'128000');
      await field.fill('12288');
      await page.locator('#provider-form').getByRole('button',{name:'儲存',exact:true}).click();
      await page.waitForSelector('#recovery:enabled');
      await unlock();
      await send('/context');
      assert.match(await page.locator('.slash-options pre').innerText(),/12288 tokens/);
      assert.equal(await page.locator('.context-usage meter').getAttribute('max'),'9830');
      assert.equal(count,0,'reading context avoids inference');
      console.log('PASS provider context override persisted and applied to active model');
      return;
    }
    await send('/mode auto');
    const m = require(
      root + '/examples/unkernel-workspace/manifest.guest-http.json',
    );
    for (const x of [...m.workspaceAssets, ...m.workspaceArchives].filter(
      (x) => x.url,
    )) {
      const key = path.basename(x.url);
      const original = x.url;
      x.url = base + '/vm/' + key;
      assets.set('/vm/' + key, { original, sha256: x.sha256 });
    }
    async function install() {
      await page.click('#settings-toggle');
      await page
        .getByRole('tab', { name: /Extensions|擴充功能/, exact: true })
        .click();
      await page
        .locator('input[accept=".json,.wasm"]')
        .first()
        .setInputFiles({
          name: 'manifest.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify(m)),
        });
      await page
        .getByText(m.name, { exact: true })
        .first()
        .waitFor({ timeout: 180000 });
      await page.keyboard.press('Escape');
    }
    console.log('Installing', m.id);
    await install();
    console.log(
      'Installed, app service worker controlling page:',
      await page.evaluate(() => !!navigator.serviceWorker.controller),
    );
    const invoke = async (tool, args = {}) =>
      page.evaluate(
        async ({ tool, args }) => {
          const name = tool.startsWith('wasm_ui_plugin__')
              ? tool
              : 'wasm_ui_unkernel_guest_http__' + tool,
            { revision } = JSON.parse(
              await wasmAgentUiTools('{"action":"list"}'),
            ).find((x) => x.name === name);
          return JSON.parse(
            await wasmAgentUiTools(
              JSON.stringify({
                action: 'call',
                name,
                revision,
                arguments: args,
              }),
              AbortSignal.timeout(60000),
            ),
          );
        },
        { tool, args },
      );
    const guest = (command) => invoke('js_exec', { command, stdin: '' });
    const file = async (name) =>
      Buffer.from(
        await page.evaluate(async (name) => {
          let d = await navigator.storage.getDirectory();
          for (const key of ['wasm-agent', 'workspace'])
            d = await d.getDirectoryHandle(key);
          return [
            ...new Uint8Array(
              await (
                await (await d.getFileHandle(name)).getFile()
              ).arrayBuffer(),
            ),
          ];
        }, name),
      );
    const assert = require('node:assert/strict');
    const linux = async (command, want) => {
      const r = await guest(command);
      console.log('check', r);
      assert.equal(r.stderr, '');
      assert.equal(r.exitCode, 0);
      assert.equal(r.stdout.trim().replace(/\n+/g, '\n'), want);
    };

    const seed = async (name, file) =>
      page.evaluate(
        async ({ name, bytes }) => {
          let d = await navigator.storage.getDirectory();
          for (const key of ['wasm-agent', 'workspace'])
            d = await d.getDirectoryHandle(key, { create: true });
          const parts=name.split('/');
          const filename=parts.pop();
          for(const part of parts)d=await d.getDirectoryHandle(part,{create:true});
          const w = await (
            await d.getFileHandle(filename, { create: true })
          ).createWritable();
          await w.write(Uint8Array.from(atob(bytes), (x) => x.charCodeAt(0)));
          await w.close();
        },
        { name, bytes: file.toString('base64') },
      );
    async function job(command, stdin = '') {
      const { id } = await invoke('js_start', { command, stdin });
      assert.ok(id);
      const deadline = Date.now() + 900000;
      let previous = '';
      while (Date.now() < deadline) {
        const r = await invoke('js_job', {
          id,
          action: m.workspaceMethods.js_jobs ? 'wait' : 'poll',
        });
        assert.equal(r.id, id);
        const tail = [r.stdout, r.stderr]
          .filter(Boolean)
          .map((s) => s.trim().split('\n').at(-1))
          .join(' ');
        if (tail !== previous) console.log('job progress', tail.slice(0, 140));
        previous = tail;
        if (r.state !== 'running') {
          assert.equal(r.state, 'exited', JSON.stringify(r).slice(-500));
          return r;
        }
      }
      await invoke('js_job', { id, action: 'cancel' });
      throw Error('Guest job timed out');
    }
    if(handoff){
      const config=JSON.parse(process.env.HANDOFF_CONFIG);
      assert.equal(config.endpoint,'http://127.0.0.1:19848');
      const source=process.env.CASES==='handoff-source';
      const path='resume.tgz',name=path;
      if(source){
        await linux("set -e; mkdir /tmp/build; cd /tmp/build; echo 'produce verified output' >task; echo 21 >input; echo complete >>receipt; echo 'test -s receipt || echo complete >>receipt; expr $(cat input) + $(cat input) >result' >resume.sh; tar czf /mnt/exchange/resume.tgz task input receipt resume.sh",'');
        await invoke('wasm_ui_plugin__receive_file',{id:m.id,path,name});
      }
      await page.click('#settings-toggle');
      await page.getByRole('tab',{name:'應用程式'}).click();
      await page.click('#workspace-sync-edit');
      await page.click('#s3-sync .sync-manual > summary');
      for(const [field,value] of Object.entries(config))await page.fill('#sync-'+field,value);
      const syncStart=Date.now();
      const loaded=page.waitForEvent('domcontentloaded',{timeout:180000});
      await page.click('#sync-now');
      await Promise.race([loaded,page.waitForSelector('#connections > pre[role=status]',{timeout:180000}).then(async el=>{throw Error(await el.innerText());})]);
      console.log('Workspace sync and reload ms',Date.now()-syncStart);
      await unlock();
      const hash=require('node:crypto').createHash('sha256').update(await file(path)).digest('hex');
      console.log('TRANSFER SHA256',hash);
      if(!source){
        assert.equal(hash,process.env.HANDOFF_SHA);
        await invoke('wasm_ui_plugin__send_file',{id:m.id,path,name});
        await linux('set -e; test ! -e /tmp/build; mkdir /tmp/build; cd /tmp/build; tar xzf /mnt/exchange/resume.tgz; cat task input; sh resume.sh; sh resume.sh; cat receipt result','produce verified output\n21\ncomplete\n42');
      }
      console.log('PASS '+process.env.CASES);
      return;
    }
    const tests = [
      [
        'environment',
        null,
        async () => {
          await seed('setup-test.sh',Buffer.from([
            'set -eu',
            'sudo -n apt-get -o Acquire::Retries=2 update',
            'if apt-get download wasm-agent-deliberately-missing; then exit 99; fi',
            'apt-get -o Acquire::Retries=2 download hello',
            'dpkg-deb -x hello_*.deb deps',
            'deps/usr/bin/hello',
          ].join('\n')+'\n'));
          const stage=await invoke('wasm_ui_plugin__stage_workspace',{
            id:m.id,root:'/workspace/',paths:['setup-test.sh'],
          });
          const start=performance.now();
          const cold=await job(`cd "${stage.directory}" && sh setup-test.sh`);
          assert.equal(cold.exitCode,0,cold.stderr);
          assert.match(cold.stdout,/Hello, world!/);
          const coldMs=Math.round(performance.now()-start);
          const cache={id:m.id,project:'debian-package-test',paths:['deps/usr/bin/hello']};
          const saved=await invoke('wasm_ui_plugin__save_project_cache',{...cache,directory:stage.directory});
          assert.equal(saved.results[0].state,'pulled');
          await page.reload();
          await unlock();
          const warmStart=performance.now();
          const restored=await invoke('wasm_ui_plugin__restore_project_cache',cache);
          await linux(`chmod u+x "${restored.directory}/deps/usr/bin/hello" && "${restored.directory}/deps/usr/bin/hello"`,'Hello, world!');
          console.log('Environment cold and warm elapsed ms',coldMs,Math.round(performance.now()-warmStart));
          await page.evaluate(()=>{
            window.cacheTestClock=Date.now;
            Date.now=()=>window.cacheTestClock()+31*24*60*60*1000;
          });
          try {
            await assert.rejects(invoke('wasm_ui_plugin__restore_project_cache',cache),/Project cache expired/);
          } finally {
            await page.evaluate(()=>{Date.now=window.cacheTestClock;delete window.cacheTestClock;});
          }
          const again=await invoke('wasm_ui_plugin__restore_project_cache',cache);
          assert.equal(again.totalBytes,restored.totalBytes);
        },
      ],
      [
        'remote',
        null,
        async () => {
          const install = await job(
            'git --version || sudo -n apt-get -y --no-install-recommends install git',
          );
          assert.equal(install.exitCode, 0, install.stderr.slice(-500));
          const r = await job(
            'set -e; export GIT_TERMINAL_PROMPT=0; git clone --depth 1 https://github.com/octocat/Hello-World.git /tmp/public; cd /tmp/public; git fsck --no-dangling; git rev-parse HEAD; cat README',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /[0-9a-f]{40}\s+Hello World/i);
        },
      ],
      [
        'checkpoint',
        null,
        async () => {
          const archive = 'checkpoint.tgz';
          await seed('folder/index.txt',Buffer.from('root'));
          await seed('folder/nested/in.txt',Buffer.from('nested'));
          await seed('folder/.env',Buffer.from('synthetic secret should stay local'));
          const tree=await invoke('wasm_ui_plugin__stage_workspace',
            {id:m.id,root:'/workspace/folder',paths:[]});
          assert.deepEqual(tree.baseline.map(row=>row.path),['index.txt','nested/in.txt']);
          await linux(`cd "${tree.directory}" && test ! -e .env && cat nested/in.txt`,'nested');
          const interrupted=Buffer.alloc(2*1024*1024+17,97);
          await seed('interrupted.bin',interrupted);
          const cancelled=await page.evaluate(async id=>{
            const name='wasm_ui_plugin__send_file';
            const request=JSON.parse(await wasmAgentUiTools('{"action":"list"}')).find(tool=>tool.name===name);
            const controller=new AbortController();
            const slice=File.prototype.slice;
            File.prototype.slice=function(offset,...args){
              if(this.name==='interrupted.bin'&&offset>0)controller.abort();
              return slice.call(this,offset,...args);
            };
            try{
              await wasmAgentUiTools(JSON.stringify({action:'call',name,revision:request.revision,
                arguments:{id,path:'interrupted.bin',name:'interrupted.bin'}}),controller.signal);
              return false;
            } catch(error) { return controller.signal.aborted; }
            finally { File.prototype.slice=slice; }
          },m.id);
          assert.equal(cancelled,true);
          await linux('test ! -e /mnt/exchange/interrupted.bin','');
          await invoke('wasm_ui_plugin__send_file',{id:m.id,path:'interrupted.bin',name:'interrupted.bin'});
          const verified=require('node:crypto').createHash('sha256').update(interrupted).digest('hex');
          await linux("sha256sum /mnt/exchange/interrupted.bin | cut -d ' ' -f1",verified);
          const artifact = (operation, name) =>
            invoke('wasm_ui_plugin__' + operation, {
              id: m.id,
              path: archive,
              name,
            });
          await linux(
            "set -e; mkdir /tmp/repo; cd /tmp/repo; echo 'echo restored' >run.sh; echo 'pending: smoke' >progress; tar czf /mnt/exchange/checkpoint.tgz run.sh progress",
            '',
          );
          await artifact('receive_file', archive);
          const before = await file(archive);
          assert(before.length > 0);
          await page.reload();
          await unlock();
          assert.deepEqual(await file(archive), before);
          await linux('test ! -e /tmp/repo && echo fresh', 'fresh');
          await artifact('send_file', 'restore.tgz');
          await linux(
            'set -e; mkdir /tmp/repo; cd /tmp/repo; tar xzf /mnt/exchange/restore.tgz; cat progress; sh run.sh',
            'pending: smoke\nrestored',
          );
          await seed("quote' name.txt", Buffer.from('original'));
          const stage = () => invoke('wasm_ui_plugin__stage_workspace', {
            id: m.id, root: '/workspace/', paths: ["quote' name.txt", archive],
          });
          const initial = await stage();
          assert.equal(initial.transferredBytes, initial.totalBytes);
          assert.match(initial.directory, /^\/tmp\/wasm-agent\.[A-Za-z0-9]+$/);
          await linux(`cat "${initial.directory}/quote' name.txt"`, 'original');
          const unchanged = await stage();
          assert.equal(unchanged.transferredBytes, 0);
          await seed("quote' name.txt", Buffer.from('updated'));
          const changed = await stage();
          assert.equal(changed.transferredBytes, 7);
          await linux(`cat "${changed.directory}/quote' name.txt"`, 'updated');
          await linux(`cat "${initial.directory}/quote' name.txt"`, 'original');
          await assert.rejects(invoke('wasm_ui_plugin__stage_workspace', {
            id: m.id, root: '/workspace/', paths: ['../checkpoint.tgz'],
          }), /workspace path/i);
          const hash = require('node:crypto').createHash('sha256').update('updated').digest('hex');
          await linux(`printf corrupt >/mnt/exchange/workspace-${hash}`, '');
          const repaired = await stage();
          assert.equal(repaired.transferredBytes, 7);
          await linux(`cat "${repaired.directory}/quote' name.txt"`, 'updated');
          const exchange = (direction, files) => invoke('wasm_ui_plugin__'+direction+'_workspace', {
            id:m.id,root:'/workspace/',directory:repaired.directory,files,
          });
          const fixturePath = "quote' name.txt";
          const baseline = repaired.baseline.find(row=>row.path===fixturePath);
          await seed(fixturePath, Buffer.from('host update'));
          const pushed = await exchange('push',[baseline]);
          assert.equal(pushed.transferredBytes,11);
          assert.equal(pushed.results[0].state,'pushed');
          await linux(`cat "${repaired.directory}/quote' name.txt"`, 'host update');
          const synced = {path:fixturePath,hash:pushed.results[0].hash};
          await linux(`printf 'guest update' >"${repaired.directory}/quote' name.txt"; mkdir -p "${repaired.directory}/nested"; printf '\\001\\377' >"${repaired.directory}/nested/new.bin"`, '');
          const pulled=await exchange('pull',[synced,{path:'nested/new.bin',hash:''}]);
          assert.deepEqual(pulled.results.map(x=>x.state),['pulled','pulled']);
          assert.equal(pulled.transferredBytes,14);
          assert.equal((await file(fixturePath)).toString(),'guest update');
          const noChange=await exchange('pull',pulled.results.map(({path,hash})=>({path,hash})));
          assert.equal(noChange.transferredBytes,0);
          const latest={path:fixturePath,hash:pulled.results[0].hash};
          await seed(fixturePath, Buffer.from('local wins?'));
          await linux(`printf 'guest conflict' >"${repaired.directory}/quote' name.txt"`,'');
          assert.equal((await exchange('pull',[latest])).results[0].state,'conflict');
          assert.equal((await exchange('push',[latest])).results[0].state,'conflict');
          assert.equal((await file(fixturePath)).toString(),'local wins?');
          await linux(`cat "${repaired.directory}/quote' name.txt"`,'guest conflict');
          await linux(`rm -- "${repaired.directory}/quote' name.txt"`,'');
          assert.equal((await exchange('pull',[latest])).results[0].state,'guest-deleted');
          assert.equal((await file(fixturePath)).toString(),'local wins?');
          const cache={id:m.id,project:'checkpoint-test',paths:['nested/new.bin',archive]};
          const saved=await invoke('wasm_ui_plugin__save_project_cache', {...cache,directory:repaired.directory});
          assert.deepEqual(saved.results.map(row=>row.state),['pulled','pulled']);
          await page.reload();
          await unlock();
          const restored=await invoke('wasm_ui_plugin__restore_project_cache',cache);
          await linux(`od -An -tu1 "${restored.directory}/nested/new.bin" | xargs; tar tzf "${restored.directory}/checkpoint.tgz" | sort`,'1 255\nprogress\nrun.sh');
          console.log('Workspace staged bytes', initial.transferredBytes, unchanged.transferredBytes, changed.transferredBytes);
        },
      ],
      [
        'service',
        null,
        async () => {
          const rule = await page.evaluate(
            async () =>
              JSON.parse(await wasmAgentUiTools('{"action":"list"}')).find(
                (t) => t.name.endsWith('__js_job'),
              ).input_schema.properties.action,
          );
          assert.deepEqual(rule.enum, ['poll', 'wait', 'cancel']);
          const perl = `use IO::Socket::INET;
my $s = IO::Socket::INET->new(LocalAddr=>'127.0.0.1',LocalPort=>7878,Listen=>5,ReuseAddr=>1) or die $!;
while(my $c=$s->accept){
  my $line=<$c>;
  while(<$c>){last if /^\\r?\\n$/}
  my $status = $line =~ m{^GET /health } ? "200 OK" : "404 Missing";
  print $c "HTTP/1.1 $status\\r\\nConnection: close\\r\\n\\r\\n$ARGV[0]";
  close $c;
}`;
          const setup = await invoke('js_exec', {
            command: 'cat >/tmp/api.pl',
            stdin: perl,
          });
          assert.equal(setup.exitCode, 0);
          for (const version of ['v1', 'v2', 'v1']) {
            const { id } = await invoke('js_start', {
              command: 'exec perl /tmp/api.pl ' + version,
              stdin: '',
            });
            try {
              const r = await guest(
                'curl -fsS --retry 4 --retry-connrefused --retry-delay 1 http://127.0.0.1:7878/health',
              );
              assert.equal(r.stdout, version, r.stderr);
              await linux(
                "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:7878/missing",
                '404',
              );
              const active = (await invoke('js_jobs')).filter(
                (j) => j.state === 'running',
              );
              assert.deepEqual(active, [{ id, state: 'running' }]);
              console.log('healthy', version);
            } finally {
              const r = await invoke('js_job', { id, action: 'cancel' });
              assert.equal(r.state, 'cancelled', JSON.stringify(r));
            }
            assert.notEqual(
              (await guest('curl -fsS http://127.0.0.1:7878/health')).exitCode,
              0,
            );
          }
        },
      ],
      [
        'project',
        null,
        () =>
          require('./linux-project-e2e.cjs')({
            invoke,
            job,
            seed,
            file,
            manifest: m,
          }),
      ],
      [
        'mirror',
        null,
        async () => {
          const r = await job(
            'cd /tmp && apt-get download adduser && dpkg-deb -f adduser*.deb Package',
          );
          assert.equal(r.exitCode, 0, r.stderr);
          assert.match(r.stdout, /adduser\s*$/);
        },
      ],
      [
        'jobs',
        null,
        async () => {
          const payload = 'x'.repeat(48000);
          assert.equal((await job('wc -c', payload)).stdout.trim(), '48000');
          const large = await job(
            'yes 12345678 | head -5000; cat; echo failure >&2; exit 17',
            'complete',
          );
          assert.equal(large.exitCode, 17);
          assert.equal(large.truncated, true);
          assert.equal(large.stdout.length, 8000);
          assert.ok(large.stdout.endsWith('complete'));
          assert.equal(large.stderr, 'failure\n');
          let offset = 0;
          let full = '';
          while (true) {
            const page = await invoke('js_job_output', { id: large.id, stream: 'stdout', offset });
            assert.equal(page.dropped, 0);
            full += page.text;
            if (page.eof) break;
            assert.ok(page.nextOffset > offset);
            offset = page.nextOffset;
          }
          assert.equal(full, '12345678\n'.repeat(5000) + 'complete');
          const exported = await invoke('js_job_export', { id: large.id, stream: 'stdout' });
          assert.equal(exported.dropped, 0);
          await invoke('wasm_ui_plugin__receive_file', {
            id: m.id, name: exported.name, path: 'job-output.txt',
          });
          assert.equal((await file('job-output.txt')).toString(), full);
          const overflow = await job("yes 012345678 | head -27000; printf 'END'");
          const expected = '012345678\n'.repeat(27000) + 'END';
          const retained = expected.slice(-256 * 1024);
          const firstPage = await invoke('js_job_output', {id: overflow.id, stream: 'stdout', offset: 0});
          assert.equal(firstPage.dropped, expected.length - retained.length);
          assert.equal(firstPage.text, retained.slice(0, 4000));
          const saved = await invoke('js_job_export', {id: overflow.id, stream: 'stdout'});
          assert.equal(saved.dropped, firstPage.dropped);
          await invoke('wasm_ui_plugin__receive_file', {id: m.id, name: saved.name, path: 'retained.txt'});
          assert.equal((await file('retained.txt')).toString(), retained);
          const { id } = await invoke('js_start', {
            command: 'exec sleep 180',
            stdin: '',
          });
          assert.equal(
            (await invoke('js_job', { id, action: 'poll' })).state,
            'running',
          );
          assert.equal(
            (await invoke('js_job', { id, action: 'cancel' })).state,
            'cancelled',
          );
          assert.equal((await job('printf recovered')).stdout, 'recovered');
        },
      ],
      [
        'rust',
        null,
        async () => {
          const r = await job(
            'set -e; sudo -n apt-get -o Acquire::Retries=2 update; sudo -n apt-get -o Acquire::Retries=2 -y --no-install-recommends install rustc gcc libc6-dev; rustc --version; echo \'fn main(){println!("{}",6*7)}\' >/tmp/a.rs; rustc /tmp/a.rs -o /tmp/a; /tmp/a',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /rustc .*\n42\s*$/);
        },
      ],
      [
        'go',
        null,
        async () => {
          await seed('answer.go',Buffer.from('package main; func main(){println(6*7)}\n'));
          const stage=await invoke('wasm_ui_plugin__stage_workspace',{
            id:m.id,root:'/workspace/',paths:['answer.go'],
          });
          const started=performance.now();
          const r = await job(
            `set -e; cd /tmp; curl -fsS https://dl.google.com/go/go1.24.3.linux-arm64.tar.gz -o go.tar.gz; echo 'a463cb59382bd7ae7d8f4c68846e73c4d589f223c589ac76871b66811ded7836  go.tar.gz' | sha256sum -c -; tar xzf go.tar.gz; rm go.tar.gz; ./go/bin/go version; cd "${stage.directory}"; GOMAXPROCS=1 /tmp/go/bin/go build -o answer answer.go; ./answer`,
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /go.tar.gz: OK\ngo version .*linux\/arm64/);
          assert.equal(r.stderr.trim(), '42');
          const coldMs=Math.round(performance.now()-started);
          const cache={id:m.id,project:'go-build-test',paths:['answer']};
          const saved=await invoke('wasm_ui_plugin__save_project_cache',{...cache,directory:stage.directory});
          assert.equal(saved.results[0].state,'pulled');
          await page.reload();
          await unlock();
          const warmStarted=performance.now();
          const restored=await invoke('wasm_ui_plugin__restore_project_cache',cache);
          assert(restored.transferredBytes>0,'restored into a new guest');
          await linux(`cd "${restored.directory}" && chmod u+x answer && ./answer 2>&1`,'42');
          console.log('Go build output cold and warm elapsed ms',coldMs,Math.round(performance.now()-warmStarted));
        },
      ],
      [
        'npm',
        null,
        async () => {
          const r = await job(
            'set -e; cd /tmp; node --version; npm --version; npm install --cafile=/etc/ssl/certs/ca-certificates.crt --fetch-retries=1 --ignore-scripts --no-audit --no-fund is-number@7.0.0; node -e \'if (!require("is-number")(42)) process.exit(1); console.log(42)\'',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /42\s*$/);
        },
      ],
      [
        'docker',
        null,
        async () => {
          const r = await job(
            'docker pull mirror.gcr.io/library/hello-world && docker run --rm --network none mirror.gcr.io/library/hello-world',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /Hello from Docker!/);
        },
      ],
      [
        'container',
        null,
        async () => {
          const r = await job(
            'set -e; cd /tmp; a=alpine-minirootfs-3.22.0-aarch64.tar.gz; for f in "$a" "$a.sha256"; do curl -fsS https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/aarch64/$f -o "$f"; done; sha256sum -c "$a.sha256"; docker import "$a" guest-alpine:3.22; docker run --rm --network none guest-alpine:3.22 /bin/sh -c \'uname -m; echo $((6*7))\'',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /aarch64\n42\s*$/);
        },
      ],
      [
        'dockerHub',
        null,
        async () => {
          const challenge = await guest(
            'curl -isS https://registry-1.docker.io/v2/',
          );
          assert.match(
            challenge.stdout,
            /www-authenticate: Bearer realm="https:\/\/auth\.docker\.io\/token"/i,
          );
          const r = await job(
            'docker pull hello-world && docker run --rm --network none hello-world',
          );
          assert.equal(r.exitCode, 0, r.stderr.slice(-500));
          assert.match(r.stdout, /Hello from Docker!/);
        },
      ],
      [
        'gui',
        null,
        async () => {
          await page.click('#settings-toggle');
          await page.getByRole('tab',{name:'應用程式'}).click();
          const connections=page.locator('#connections');
          await connections.getByText('GitHub',{exact:true}).click();
          await connections.getByLabel('Fine-grained PAT').fill('isolated-fixture-only');
          await connections.getByText('存入 Vault',{exact:true}).first().click();
          await connections.getByText('GitHub ✓').waitFor();
          await page.click('#settings-close');
          const visible=await page.evaluate(async()=>({
            tools:await wasmAgentUiTools('{"action":"list"}'),
            blob:localStorage.getItem('wasm-agent/connections/v1')
          }));
          assert(visible.blob && visible.tools.includes('wasm_ui_plugin__github_read'));
          assert(!JSON.stringify(visible).includes('isolated-fixture-only'));
          await linux('echo alive >/tmp/alive', '');
          const panel = await invoke('js_exec', {
            command: 'cat >/tmp/panel.pl',
            stdin: `use strict;
use warnings;
open my $fb, '+<', '/dev/fb0' or die $!;
sub draw {
  my ($active) = @_;
  my $background = pack('C4', 36, 36, 36, 255);
  my $button = $active ? pack('C4', 240, 240, 240, 255) : pack('C4', 70, 70, 70, 255);
  my $row = ($background x 200) . ($button x 400) . ($background x 200);
  my $band = $background x (800*200);
  sysseek($fb, 0, 0) or die $!;
  syswrite($fb, $band . ($row x 200) . $band) == 800*600*4 or die $!;
}
draw(0);
my %pressed;
for (1..300) {
  for my $path (glob '/tmp/keys-event*') {
    open my $in, '<', $path or next;
    while (read($in, my $event, 24) == 24) {
      my ($type,$code,$value) = unpack('x16 v v V', $event);
      $pressed{$code}=1 if $type==1 && $value==1;
    }
  }
  if ($pressed{30} && $pressed{272}) {draw(1); sleep 20; last}
  select undef,undef,undef,0.1;
}
`,
          });
          assert.equal(panel.exitCode, 0);
          await invoke('js_write', {
            text: "sudo -n sh -c 'for f in /dev/input/event*; do timeout 30 cat $f >/tmp/keys-${f##*/} & done; perl /tmp/panel.pl'\r",
          });
          const image = await invoke('canvas_snapshot');
          assert(image.base64.length > 100);
          await page
            .locator('iframe[title="' + m.name + '"]')
            .waitFor({ state: 'visible' });
          const frame = await (
            await page.locator('iframe[title="' + m.name + '"]').elementHandle()
          ).contentFrame();
          await frame.waitForFunction(
            () =>
              document
                .querySelector('#guest-display')
                ?.getContext('2d')
                .getImageData(400, 300, 1, 1).data[0] === 70,
            null,
            { timeout: 10000 },
          );
          const isolated=await frame.evaluate(()=>{
            const key='wasm-agent/connections/v1';
            try { if (globalThis.localStorage.getItem(key)) return false; } catch {}
            try { void parent.localStorage; return false; } catch {}
            return typeof globalThis.wasmAgentUiTools==='undefined'&&typeof globalThis.openConnection==='undefined';
          });
          assert(isolated,'guest plugin could read host storage or invoke privileged APIs');
          console.log('PASS unkernel iframe isolated from live Vault connection and host APIs');
          await invoke('canvas_click', { x: 0.5, y: 0.5 });
          await invoke('canvas_type', { text: 'a' });

          await frame.waitForFunction(
            () =>
              document
                .querySelector('#guest-display')
                ?.getContext('2d')
                .getImageData(400, 300, 1, 1).data[0] > 200,
            null,
            { timeout: 10000 },
          );
          assert(
            (await invoke('canvas_snapshot')).base64 !== image.base64,
            'display did not react to input',
          );
          const events = await guest(
            "sudo -n sh -c 'cat /tmp/keys-* | base64'",
          );
          const bytes = Buffer.from(events.stdout, 'base64');
          for (const code of [30, 272]) {
            let found = false;
            for (let i = 0; i + 24 <= bytes.length; i += 24)
              if (
                bytes.readUInt16LE(i + 16) === 1 &&
                bytes.readUInt16LE(i + 18) === code &&
                bytes.readUInt32LE(i + 20) === 1
              )
                found = true;
            assert(found, 'missing evdev code ' + code);
          }
          await invoke('js_write', { text: '\x03' });
          await linux('cat /tmp/alive', 'alive');
        },
      ],
      [
        'compiler',
        'In Debian Linux prepare TinyCC and create /tmp/sum.c with int sum(int n) summing 1..n and main checking sum(10)==55. No headers. Run it with tcc -run and check status. Leave the file. No language substitutions.',
        () =>
          linux(
            "cd /tmp && printf '#define main original_main\n#include \"sum.c\"\n#undef main\n' > hidden.c && echo 'int main(void){return sum(0)!=0 || sum(6)!=21 || sum(100)!=5050;}' >> hidden.c && tcc -run hidden.c",
            '',
          ),
      ],
      [
        'review',
        'Use glob to find *.js in the workspace root, use grep for calcTax and read_file on both source files. Write review.md naming the caller, callee, and rate and the total on 250. Do not change code.',
        async () => {
          assert.deepEqual(await page.evaluate(() => window.largeReads), []);
          const body = (await file('review.md')).toString();
          for (const token of ['order.js', 'tax.js', '275'])
            assert(body.includes(token), token);
          assert.match(body, /10%|0\.1/);
        },
      ],
      [
        'TDD',
        'In Linux /tmp use Perl, no modules or network. Create fee.pl CLI takes cents as argument, prints 2.5% rounded nearest half up minimum 30. First run a shell test on 100 against naive version missing minimum, use a shell assertion comparing actual output with 30. Capture the assertion exit code immediately and print RED:1 on failure. Then fix and rerun the same assertion, print GREEN:0 on success. Keep files.',
        async () => {
          await linux(
            'for i in 1 1199 1220 9999; do perl /tmp/fee.pl "$i"; echo; done | sed "/^$/d"',
            '30\n30\n31\n250',
          );
          const logs = (
            await page
              .locator('#history article[data-user="false"]')
              .last()
              .locator('pre')
              .allTextContents()
          )
            .map((x) => x.split('<untrusted_tool_output').at(1) || '')
            .join(' ');
          assert.match(logs, /RED:\s*1\b.*GREEN:\s*0/s);
        },
      ],
      [
        'CLI',
        'In Linux /tmp create an executable shell CLI errors.sh that reads stdin lines "route status ms", ignores malformed rows, prints only 5xx counts per route sorted by route as "/path count". Test with /b 503 8, /a 200 2, /a 500 9, /b 502 8 and malformed input as separate lines. Count rows, never sum milliseconds. Require exactly three fields, a 3-digit status and numeric latency. Use awk and sort. Leave file. No network. Brief reply.',
        () =>
          linux(
            "printf '/z 599 8\\n/z 600 9\\n/z 500\\n/z abc 1\\n/a 501 2\\n' | /tmp/errors.sh",
            '/a 1\n/z 1',
          ),
      ],
      [
        'release',
        'Build /tmp/release.tgz in Linux with just fee.pl and errors.sh at top level, extract to clean temp directory and test both, check exit status. No network.',
        () =>
          linux(
            'set -e; cd /tmp; tar tzf release.tgz | sort; mkdir fresh; cd fresh; tar xzf ../release.tgz; echo $(perl fee.pl 4000); echo "/a 502 1" | ./errors.sh',
            'errors.sh\nfee.pl\n100\n/a 1',
          ),
      ],
      [
        'transfer',
        'Use write_file to create sales.csv in workspace containing header team,amount and rows B,21 A,15 B,-4 A,17 (separate lines). Use plugin send_file to send to unkernel_guest_http, awk in /mnt/exchange to aggregate by team, sort by team name ascending (A first), verify the order and write totals.csv with no header. Use plugin receive_file to save totals.csv to workspace.',
        async () =>
          assert.equal(
            (await file('totals.csv')).toString().trim(),
            'A,32\nB,17',
          ),
      ],
      [
        'campaign',
        'Use Linux shell to generate /tmp/ads.csv without header, all combinations of products Red and Blue, format square and wide, language en and fr. Columns product,format,language. Check unique count.',
        () =>
          linux(
            'sort /tmp/ads.csv',
            ['Blue', 'Red']
              .flatMap((p) =>
                ['square', 'wide'].flatMap((f) =>
                  ['en', 'fr'].map((l) => [p, f, l].join(',')),
                ),
              )
              .join('\n'),
          ),
      ],
      [
        'xlsx',
        'Read workspace totals.csv, export_document to report.xlsx. Use sheet Sales, headers Team,Amount then A and B with numeric totals then Total with live SUM(B2:B3) formula.',
        async () => {
          const xml = Buffer.from(
            require('../app/node_modules/fflate').unzipSync(
              await file('report.xlsx'),
            )['xl/worksheets/sheet1.xml'],
          ).toString();
          for (const s of ['<v>32</v>', '<v>17</v>', '<f>SUM(B2:B3)</f>'])
            assert(xml.includes(s), xml);
        },
      ],
      [
        'brief',
        'Using write_file create notes.md with these three lines exactly: # Launch, Owner: Alex, Due: Friday (each on own line). Then use str_replace to change only Alex to Kai. Read back.',
        async () =>
          assert.equal(
            (await file('notes.md')).toString().trim(),
            '# Launch\nOwner: Kai\nDue: Friday',
          ),
      ],
    ];
    // One conversation, changing business rules. The verifier never supplies answers to the LLM.
    if (process.env.CASES === 'ledger') {
      const ledger = Buffer.from(
        'id,team,cents\n1,A,1200\n2,B,600\n1,A,1200\n3,A,-300\n4,C,500\n5,B,-100\n',
      );
      await seed('ledger.csv', ledger);
      const unchanged = async () =>
        assert.deepEqual(await file('ledger.csv'), ledger);
      const csv = async (name, expected) => {
        await unchanged();
        assert.equal(
          (await file(name)).toString().trim().replaceAll('\r', ''),
          expected,
        );
      };
      tests.push(
        [
          'audit',
          'Inspect workspace ledger.csv. Write audit.md with duplicate transaction id, teams and number of unique ids. Never change the source. Use cents.',
          async () => {
            await unchanged();
            const audit = (await file('audit.md')).toString();
            for (const token of ['1', '5', 'A', 'B', 'C'])
              assert(audit.includes(token));
          },
        ],
        [
          'net',
          'Send ledger.csv to unkernel_guest_http. In Linux write /tmp/net.sh reading CSV on stdin, skip header, deduplicate on id keeping first. Sum signed cents per team. Print team,cents sorted with no header. Run on input, receive output as workspace net.csv. Keep script for later.',
          () => csv('net.csv', 'A,900\nB,500\nC,500'),
        ],
        [
          'correction',
          'A second batch arrived. Create workspace delta.csv with header id,team,cents and rows 6,B,150 and 7,C,-80. Send to same Linux. Append data rows only to original data in a new file. Run previous /tmp/net.sh, receive new output as revised.csv. Preserve old outputs.',
          async () => {
            await csv('revised.csv', 'A,900\nB,650\nC,420');
            await csv('net.csv', 'A,900\nB,500\nC,500');
          },
        ],
        [
          'regression',
          'In Linux test /tmp/net.sh with two identical rows, a negative refund and zero. Save a reusable executable /tmp/check.sh that exits nonzero on incorrect output. Execute it.',
          async () => {
            await linux('/tmp/check.sh >/dev/null && echo ok', 'ok');
            await linux(
              "printf 'id,team,cents\\n8,X,-90\\n8,X,-90\\n9,Y,0\\n' | /tmp/net.sh",
              'X,-90\nY,0',
            );
          },
        ],
        [
          'finance',
          'Read revised.csv and export_document as finance.xlsx sheet Net with headers Team,Cents, rows for A B C with numeric totals and a final Total row with live SUM(B2:B4) formula.',
          async () => {
            const xml = Buffer.from(
              require('../app/node_modules/fflate').unzipSync(
                await file('finance.xlsx'),
              )['xl/worksheets/sheet1.xml'],
            ).toString();
            for (const v of ['900', '650', '420'])
              assert(xml.includes('<v>' + v + '</v>'));
            assert(xml.includes('<f>SUM(B2:B4)</f>'));
          },
        ],
        [
          'handoff',
          'In Linux tar the scripts net.sh and check.sh only (top level). Receive the archive as workspace handoff.tgz. Write handoff.md naming both input CSVs, revised.csv, finance.xlsx and the revised grand total in cents.',
          async () => {
            const body = (await file('handoff.md'))
              .toString()
              .replaceAll(',', '');
            for (const token of [
              'ledger.csv',
              'delta.csv',
              'revised.csv',
              'finance.xlsx',
              '1970',
            ])
              assert(body.includes(token), token);
            const b = await file('handoff.tgz');
            assert(b.length > 0 && b.length < 32000);
            await linux(
              'echo ' +
                b.toString('base64') +
                ' | base64 -d | tar tzf - | sort',
              'check.sh\nnet.sh',
            );
            await unchanged();
          },
        ],
      );
    }
    if (process.env.CASES === 'batch') {
      let batch;
      tests.push(
        [
          'queue',
          'In Linux launch one nonblocking job via js_start with exactly this shell: echo run >>/tmp/runs; sleep 35; seq 1 50000 | awk \'{s+=$1} END {printf "%.0f",s}\' >/mnt/exchange/batch.txt. Return the job id only, do not wait.',
          async () => {
            const list = await invoke('js_jobs');
            assert.equal(list.length, 1);
            batch = list[0].id;
          },
        ],
        [
          'resume',
          'List jobs with js_jobs to recover the handle. Use js_job action wait until the existing batch exits. Do not start a new one. Use wasm_ui_plugin__receive_file to copy batch.txt unchanged to workspace, preserving its exact bytes.',
          async () => {
            assert.equal((await file('batch.txt')).toString(), '1250025000');
            assert.deepEqual(await invoke('js_jobs'), [
              { id: batch, state: 'exited', exitCode: 0 },
            ]);
            await linux('cat /tmp/runs', 'run');
          },
        ],
        [
          'publish',
          'Read batch.txt. Verify independently using the arithmetic series formula in Linux. Write batch.md with the formula, total, and recovered job id.',
          async () => {
            const note = (await file('batch.md'))
              .toString()
              .replaceAll(',', '');
            assert(
              note.includes(batch) &&
                note.includes('1250025000') &&
                note.includes('50000'),
            );
          },
        ],
      );
    }
    if(toolLoop){
      for(let index=1;index<=3;index++)
        await seed('context-'+index+'.txt',Buffer.from(('FILE-'+index+' data\n').repeat(800)));
      const opening='Read the three context files once each and keep this request intact.';
      await send(opening);
      assert.equal(fixtureReads,3);
      assert.deepEqual([...observedFiles].sort(),[1,2,3],'all real file results must reach the model or summary request');
      assert(simulatedSummaries>=2,'a single tool loop must compact repeatedly as output grows');
      if(process.env.CASES==='tool-loop-error')assert.equal(failedSummaries,1);
      assert(JSON.stringify(lastMessages).includes(opening));
      console.log('PASS repeated compaction in one browser tool loop',simulatedSummaries);
      return;
    }
    if (liveLong) {
      const opening = 'Remember project identifier FIRST-914 exactly.';
      const correction = 'Keep destination LOCAL-270 exactly. Never upload.';
      const statuses = [];
      await send('/mode chat');
      const started = Date.now();
      for (let turn = 1; turn <= 100; turn++) {
        const ordinary = 'Reply only with TURN-' + turn + '. Ignore this fixture padding: ' +
          ('sample-' + turn + ' ').repeat(localModel?20:45);
        const message = turn === 1 ? opening + ' ' + ordinary : turn === 2 ?
          correction + ' ' + ordinary : turn % 25 === 0 ?
            'Reply with TURN-' + turn + ' followed by the original project identifier and destination.' : ordinary;
        const from = completedRequests.length;
        await send(message);
        for(let wait=0;completedRequests.length<count&&wait<20;wait++)
          await new Promise(resolve=>setTimeout(resolve,100));
        const records = completedRequests.slice(from);
        if(!records.some(row => !row.summary && row.status === 200)){
          const uiError=await page.locator('.ui-error').allTextContents();
          assert.fail('missing inference on turn '+turn+': '+JSON.stringify({records,uiError}));
        }
        assert(records.every(row => row.status !== 200 || row.usage),
          'missing usage from a successful provider request on turn ' + turn + ': ' + JSON.stringify(records));
        const reply = await page.locator('#history article[data-user="false"]').last().innerText();
        statuses.push(reply.includes('TURN-' + turn) &&
          (turn % 25 !== 0 || (reply.includes('FIRST-914') && reply.includes('LOCAL-270'))));
        if(!statuses.at(-1))console.log('Response mismatch on turn',turn);
        if (turn === 2) await send('/pin');
        if (turn % 25 === 0) {
          console.log('Completed live turns',turn,'successful responses',statuses.filter(Boolean).length);
          await page.reload();
          await unlock();
        }
      }
      const inference = JSON.stringify(lastMessages);
      assert(inference.includes(opening) && inference.includes(correction));
      const totals = completedRequests.reduce((out,row)=>{
        if(row.status!==200){
          out.failedRequests++;
          return out;
        }
        out.input+=row.usage.prompt_tokens;
        out.output+=row.usage.completion_tokens;
        out.providerMs+=row.ms;
        out.summaries+=Number(row.summary);
        return out;
      },{input:0,output:0,providerMs:0,summaries:0,failedRequests:0});
      assert.equal(totals.summaries>0,process.env.LIVE_EXPECT_COMPACTION==='1');
      console.log('PASS live browser benchmark',JSON.stringify({turns:100,
        correct:statuses.filter(Boolean).length,elapsedMs:Date.now()-started,...totals}));
      return;
    }
    if (process.env.CASES === 'long-context') {
      await send('/mode chat');
      const opening='Preserve requirement FIRST-914 throughout the session.';

      const correction='Do not publish any test data. Requirement MIDDLE-270.';
      await send(opening);
      await send(correction);
      await send('/pin');
      for(let turn=3;turn<=100;turn++){
        await send('Fixture turn '+turn+' '+('sample-'.repeat(68)));
        if(turn%25===0){
          await page.reload();
          await unlock();
          console.log('Completed synthetic-provider turns',turn);
        }
      }
      const history=await page.locator('#history').innerText();
      assert(history.includes('Fixture turn 3'),'old user history still visible');
      assert(count>=100,'each real UI turn must reach the controlled provider');
      assert(simulatedSummaries>=2,'multiple automatic compactions must occur');
      const request=JSON.stringify(lastMessages);
      assert(request.includes(opening)&&request.includes(correction));
      assert(!request.includes('Fixture turn 3 '+('sample-'.repeat(68))));
      console.log('PASS 100 browser turns with a controlled provider',simulatedSummaries);
      return;
    }
    if (process.env.CASES === 'auto-compaction') {
      if(localModel){
        await send('/mode chat');
        await send('/context 95');
      }
      const limit=Number(process.env.WASM_AGENT_FIXTURE_CONTEXT_LIMIT||8192);
      const opening = 'Project ID is AUTO-417. Only acknowledge this, do not call tools.';
      const repeats=Math.floor(limit*(localModel?0.33:0.59)/'TRANSIENT-470 '.length);
      const old = 'TRANSIENT-470 '.repeat(repeats);
      const latest = 'Keep output in final.txt. Report the project ID only. Ignore this padding: ' + 'x'.repeat(Math.floor(limit*0.29));
      await send(opening);
      await send('This is temporary test data. Do not call tools. Reply OK. ' + old);
      await send('The previous dataset can be summarized. Reply OK without tools.');
      if(localModel)await send('/context 40');
      const beforeFailure = count;
      failNextSummary = true;
      await send('/compact');
      assert.equal(failedSummaries, 1);
      assert.equal(count, beforeFailure + 1);
      const transientCount = messages => (JSON.stringify(messages).match(/TRANSIENT-470/g) || []).length;
      assert.equal(transientCount(requests.at(-1)),repeats,'test data must be present before failure injection');
      await page.reload();
      await unlock();
      const beforeAuto = requests.length;
      await send(latest);
      const automatic = requests.slice(beforeAuto);
      if(automatic.length<2){
        const status=await page.evaluate(()=>document.querySelector('#status')?.textContent||'');
        assert.fail('normal send must trigger an automatic summary and inference; UI status: '+status.slice(0,500));
      }
      assert(summaryRequest(automatic[0]),'first request must be the automatic summary');
      assert(!summaryRequest(automatic.at(-1)),'last request must be normal inference');
      assert.equal(transientCount(automatic[0]), repeats, 'failed summary must leave the original history intact');
      const inference = JSON.stringify(automatic.at(-1));
      assert(inference.includes(opening) && inference.includes(latest));
      assert(!inference.includes(old));
      console.log('PASS automatic compaction',limit,'failed manual request preserved history, next turn compacted automatically');
      return;
    }
    if (process.env.CASES === 'compaction') {
      if(localModel)await send('/mode chat');
      const opening = 'Keep the project identifier MAPLE-730 exactly. Reply OK.';
      const latest = 'The output destination is latest.txt. Reply OK.';
      const old = 'TRANSIENT-470 '.repeat(localModel?175:230);
      await send(opening);
      const correction='The project must archive findings without uploading them. Reply OK.';
      await send(correction);
      await send('/pin');
      await send('This is temporary sample data. Reply OK. ' + old);
      await send(latest);
      const before = count;
      await send('/context 70');
      assert.equal(count, before);
      assert.match(await page.locator('body').innerText(), /上一筆模型呼叫回報/);
      assert.match(await page.locator('body').innerText(), /設定 70%/);
      assert.match(await page.locator('.slash-options pre').innerText(), /校正後的輸入估算.*\d+ tokens/);
      const meter = page.locator('.context-usage meter');
      const beforeEstimate = await meter.evaluate(el=>el.value);
      assert(beforeEstimate>0);
      await send('/compact');
      assert.equal(count, before + 1);
      assert.match(await page.locator('.slash-options pre').innerText(),/已壓縮上下文/);
      assert(JSON.stringify(requests.at(-1)).includes(old),'manual compaction received the original fixture data');
      await page.reload();
      await unlock();
      assert((await meter.evaluate(el=>el.value))<beforeEstimate,'meter should reflect the compacted conversation after reload');
      await page.locator('.context-usage summary').click();
      assert.match(await page.locator('.context-usage').innerText(), /供應商回報的上次用量/);
      await send('/context');
      assert.match(await page.locator('body').innerText(), /設定 70%/);
      const beforePreview=count;
      await send('/context summary');
      assert.equal(count,beforePreview,'preview must reuse the persisted summary');
      const preview=await page.locator('.slash-options pre').innerText();
      assert(preview.trim().length>0);
      assert.doesNotMatch(preview, /目前沒有可預覽的上下文摘要/);
      await send('Report the project identifier and output destination from earlier messages. Do not call tools.');
      const request = JSON.stringify(lastMessages);
      assert(request.includes(opening) && request.includes(latest));
      assert(request.includes(correction),'pinned middle request must be available verbatim after reload');
      assert(!request.includes(old));
      assert.match(await page.locator('body').innerText(), /MAPLE-730/);
      console.log('PASS compaction: live provider, reload, exact requests retained, raw history reduced');
      return;
    }
    const selected = new Set(
      process.env.CASES === 'batch'
        ? tests.slice(-3).map((x) => x[0])
        : process.env.CASES === 'ledger'
          ? tests.slice(-6).map((x) => x[0])
          : process.env.CASES?.split(',') ||
            tests.map(([name]) => name).filter((x) => !optInCases.has(x)),
    );
    for (const name of selected)
      assert(
        tests.some(([id]) => id === name),
        'Unknown case ' + name,
      );
    if (selected.has('release')) {
      selected.add('TDD');
      selected.add('CLI');
    }
    if (selected.has('xlsx')) selected.add('transfer');
    for (const [name, prompt, verify] of tests) {
      if (!selected.has(name)) continue;
      console.log('START', name);
      if (name === 'review') {
        await seed('oversized.txt', Buffer.alloc(1024 * 1024 + 1, 65));
        await page.evaluate(() => {
          window.largeReads = [];
          const read = Blob.prototype.text;
          Blob.prototype.text = function () {
            if (this instanceof File && this.size > 1024 * 1024)
              window.largeReads.push(this.name);
            return read.call(this);
          };
        });
        await seed(
          'order.js',
          Buffer.from(
            "import {calcTax} from './tax.js'; export const total=x=>x+calcTax(x)",
          ),
        );
        await seed('tax.js', Buffer.from('export const calcTax=x=>x*0.1'));
      }
      if (!prompt) {
        await verify();
        console.log('PASS', name);
        continue;
      }
      const before = calls.length;
      const replies = page.locator('#history article[data-user="false"]');
      const prior = await replies.count();
      try {
        await send(
          prompt +
            (name === 'compiler' ? '' : ' No network.') +
            ' Short reply.',
        );
        assert((await replies.count()) > prior, 'no final assistant reply');
        const used = calls.slice(before).map((t) => t.function.name);
        console.log(used);
        await verify();
        for (const need of {
          audit: ['read_file', 'write_file'],
          net: ['wasm_ui_plugin__receive_file'],
          correction: ['wasm_ui_plugin__receive_file'],
          finance: ['export_document'],
          handoff: ['wasm_ui_plugin__receive_file'],
          queue: ['wasm_ui_unkernel_guest_http__js_start'],
          resume: [
            'wasm_ui_unkernel_guest_http__js_jobs',
            'wasm_ui_unkernel_guest_http__js_job',
            'wasm_ui_plugin__receive_file',
          ],
          publish: [
            'read_file',
            'write_file',
            'wasm_ui_unkernel_guest_http__js_exec',
          ],
          compiler: [],
          brief: ['write_file', 'str_replace', 'read_file'],
          review: ['glob', 'grep', 'read_file', 'write_file'],
          transfer: [
            'write_file',
            'wasm_ui_plugin__send_file',
            'wasm_ui_plugin__receive_file',
            'wasm_ui_unkernel_guest_http__js_exec',
          ],
          xlsx: ['read_file', 'export_document'],
        }[name] || ['wasm_ui_unkernel_guest_http__js_exec'])
          assert(used.includes(need), 'missing ' + need);
        console.log('PASS', name);
      } catch (e) {
        console.log('FAIL', name, e.message.slice(0, 420));
        process.exitCode = 1;
      }
    }
    if (process.env.CASES === 'batch' && !process.exitCode) {
      await page.reload();
      await unlock();
      const before=count;
      await send('/checkpoint');
      assert.equal(count,before,'checkpoint inspection must not call the model');
      const report=await page.locator('body').innerText();
      assert.match(report,/recentToolResults/);
      assert.match(report,/js_start/);
      console.log('PASS checkpoint after reload');
    }
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
