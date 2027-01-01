const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

const {serviceWorkerFixture}=require('./service-worker-fixture.cjs');
const assets = new Map([
  ['/pwa.js','app/js/pwa.js'],
  ['/network-policy.js','app/js/network-policy.js'],
  ['/pwa/network-policy.js','app/pwa/network-policy.js'],
  ['/javascript.js','app/js/javascript.js'],
  ['/pwa/background.js','app/pwa/background.js'],
  ['/oauth-identity.js','app/js/oauth-identity.js'],
  ['/pwa/js-sandbox.html','app/pwa/js-sandbox.html'],
  ['/runtime/agent_runtime.js','app/runtime/agent_runtime.js'],
  ['/runtime/agent_runtime_bg.wasm','app/runtime/agent_runtime_bg.wasm'],
]);
let prompts = 0;
let localJobs = 0;
const scheduledStarts = [];
const mcpRequests = [];
let handoffStarted = 0;
let handoffResumed = 0;
let forbidden = 0;
const server = http.createServer(async (req,res) => {
  const route = req.url.split('?')[0];
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Access-Control-Allow-Origin',req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers','authorization,content-type');
  if(req.method==='OPTIONS')return res.writeHead(204).end();
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  res.setHeader('X-Content-Type-Options','nosniff');
  if (route === '/forbidden') { forbidden++; return res.end('unauthorized'); }
  if (route === '/mcp-test') {
    let body='';
    for await (const chunk of req) body+=chunk;
    const frame=JSON.parse(body);
    mcpRequests.push([frame.method,req.headers.authorization]);
    if (req.headers.authorization !== 'Bearer mcp-test-value') return res.writeHead(401).end();
    if (frame.id == null) return res.writeHead(202).end();
    const result=frame.method==='initialize' ? {protocolVersion:'2025-11-25'} : {tools:[{name:'secure_tool',inputSchema:{type:'object'}}]};
    res.setHeader('Content-Type','application/json');
    return res.end(JSON.stringify({jsonrpc:'2.0',id:frame.id,result}));
  }
  if (route === '/v1/chat/completions') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const latest = request.messages.at(-1);
    const scenario = request.messages.findLast(message=>typeof message.content === 'string' && message.content.replace(/^@"P9 target" /,'').startsWith('P9_'))?.content.replace(/^@"P9 target" /,'').split('\n')[0];
    if (scenario === 'P9_PENDING') {
      handoffStarted++;
      await new Promise(resolve=>setTimeout(resolve,12000));
      if (res.destroyed) return;
    }
    if (String(latest.content).includes('Task:\nP9_PENDING')) handoffResumed++;
    const tool = {
      P9_CALCULATE: ['run_javascript',{code:'return input.reduce((a,b)=>a+b,0)',input:[12,30]}],
      P9_PROPOSE: ['propose_memory',{key:'test-language',content:'English',kind:'preference'}],
      P9_DELEGATE: ['delegate_acp',{server:'P9 target',summary:'P9 browser scenario'}],
      P9_SCHEDULE: ['manage_schedule',{action:'create',id:'p9-report',recipe:'.goose/recipes/report.yaml',start_at:new Date(Date.now()+4500).toISOString(),repeat_minutes:60}],
      P9_MCP: ['goose_settings_mcp_write',{previous:[],servers:[{name:'fixture',url:'https://mcp.example.invalid/tools'}]}],
    }[scenario];
    const trigger = scenario === 'P9_HOOK';
    const background = !trigger && (!tool || !request.tools?.length);
    if (background) {
      if (String(latest.content).includes('scheduled job')) scheduledStarts.push(Date.now());
      localJobs++;
      await new Promise(resolve=>setTimeout(resolve,400));
    }
    const [name,args] = tool ?? [];

    if (process.env.P9_TRACE) console.error('Fixture last message:',latest.role,JSON.stringify(latest.content).slice(0,400));
    let delta;
    if (trigger) {
      delta = {content:'hook trigger reply'};
    } else if (background) {
      delta = {content:String(latest.content).includes('P9_FAKE_TOOL') ? '{"tool":"browser_tab","action":"navigate"}' : 'local background done'};
    } else if (latest.role === 'tool') {
      delta = {content:'Tool output '+JSON.stringify(latest.content)};
    } else {
      assert(request.tools.some(definition=>definition.function.name === name),name+' exposed to the model');
      delta = {tool_calls:[{index:0,id:scenario,type:'function',function:{name,arguments:JSON.stringify(args)}}]};
    }
    res.setHeader('Content-Type','text/event-stream');
    const send = (delta,reason) => res.write('data: '+JSON.stringify({
      id:'chatcmpl-p9',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason:reason}],
    })+'\n\n');
    send({role:'assistant',...delta},null);
    send({},delta.tool_calls ? 'tool_calls' : 'stop');
    return res.end('data: [DONE]\n\n');
  }
  if (process.env.P9_DIST && (route === '/local/wasm-agent' || route.startsWith('/local/wasm-agent/'))) {
    const relative = route.slice('/local/wasm-agent/'.length) || 'index.html';
    const base = path.resolve(process.env.P9_DIST);
    const filename = path.resolve(base,relative);
    const contentType = {'.wasm':'application/wasm','.js':'text/javascript','.json':'application/json','.html':'text/html','.css':'text/css'};
    if (!filename.startsWith(base+path.sep) || !fs.existsSync(filename) || !fs.statSync(filename).isFile()) return res.writeHead(404).end();
    res.setHeader('Content-Type',contentType[path.extname(filename)] ?? 'application/octet-stream');
    return fs.createReadStream(filename).pipe(res);
  }
  if (['/acp','/delegate-acp'].includes(route)) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = JSON.parse(body);
    assert.equal(req.headers.authorization,route === '/acp' ? 'Bearer test-secret' : 'Bearer delegation-test');
    const answer = result => res.end(JSON.stringify({jsonrpc:'2.0',id:call.id,result}));
    const sse = data => res.write('data: '+JSON.stringify({jsonrpc:'2.0',...data})+'\n\n');
    res.setHeader('Content-Type','application/json');
    if (call.method === 'initialize') return answer({protocolVersion:1,agentInfo:{name:'test-acp',version:'1'}});
    if (call.method === 'session/new') return answer({sessionId:'123'});
    assert.equal(call.method,'session/prompt');
    assert.equal(route,'/delegate-acp');
    prompts++;
    res.setHeader('Content-Type','text/event-stream');
    sse({method:'session/update',params:{sessionId:'123',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}}});
    await new Promise(resolve=>setTimeout(resolve,900));
    sse({id:call.id,result:{stopReason:'end_turn'}});
    return res.end();
  }
  if (route === '/service-worker.js') {
    res.setHeader('Content-Type','text/javascript');
    return res.end(await serviceWorkerFixture({version:'p9-smoke',assets:['/index.html',...assets.keys()],
      fixture:'import * as test from "./runtime/agent_runtime.js"; self.__p9runtime=test;\n'}));
  }
  if (assets.has(route)) {
    res.setHeader('Content-Type',route.endsWith('.js')?'text/javascript':route.endsWith('.wasm')?'application/wasm':'text/html');
    return res.end(fs.readFileSync(assets.get(route)));
  }
  res.setHeader('Content-Type','text/html');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-w0WmC1X07ytJaCWYi7qbG13HSzBmDxIg0jzPC4Sg9l8='; worker-src 'self' blob:; frame-src 'self' blob:; frame-ancestors 'none'");
  res.end('<!doctype html><body><script src="/network-policy.js"></script><script src="/javascript.js"></script><script src="/pwa.js"></script></body>');
});

(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+server.address().port;
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  const context = await browser.newContext({locale:'zh-TW'});
  context.on('console', message => { if (message.type() === 'error' || process.env.P9_TRACE) console.error(message.text()); });
  context.on('requestfailed', request => { if (process.env.P9_TRACE) console.error(request.url(),request.failure()); });
  let page = await context.newPage();
  const open = async () => {
    await page.goto(origin);
    await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  };
  try {
    await open();
    const execute = (code,input) => page.evaluate(async ({code,input}) => {
      return JSON.parse(await wasmAgentRunJavaScript(JSON.stringify({code,input}),new AbortController().signal));
    },{code,input});
    await assert.rejects(execute('return 42;',{}),/JS_DISABLED/);
    await page.evaluate(()=>wasmAgentSetJavaScriptEnabled(true));
    const running = assert.rejects(execute('for (;;) {}',{}),/JS_DISABLED/);
    await page.waitForSelector('iframe',{state:'attached'});
    await page.evaluate(()=>wasmAgentSetJavaScriptEnabled(false));
    await running;
    await page.evaluate(()=>wasmAgentSetJavaScriptEnabled(true));
    assert.equal(await execute('return input.reduce((x,y)=>x+y,0);',[9,15,18]),42);
    assert.deepEqual(await execute("try { await Object.getPrototypeOf(self).fetch(input); return 'allowed'; } catch { return [typeof indexedDB,typeof document]; }",origin+'/forbidden'),['undefined','undefined']);
    await assert.rejects(execute('return "x".repeat(70000);'),/JS_OUTPUT_LIMIT/);
    await assert.rejects(execute('for (;;) {}'),/JS_TIMEOUT/);
    assert.equal(forbidden,0);
    const call = (action,params={}) => page.evaluate(async params => JSON.parse(await wasmAgentBackgroundRequest(JSON.stringify(params))),{action,...params});
    const profile = {enabled:true,endpoint:origin+'/acp',cwd:'/work',secret:'Bearer test-secret'};
    const crossOrigin=origin.replace('127.0.0.1','localhost');
    await page.evaluate(value=>wasmAgentNetworkPolicy.add(value),crossOrigin);
    const provider = JSON.stringify([{kind:'openai',base_url:crossOrigin+'/v1',model:'test-local',requires_auth:true},'local-test-key']);
    await assert.rejects(call('hold',{job:{provider,task:'disabled task',read_workspace:false}}),/BG_DISABLED/);
    await call('policy',{enabled:true});
    if (process.env.JS_POLICY_ONLY === '1') {
      await assert.rejects(call('hold',{job:{provider,task:'unsigned',read_workspace:false}}),/BG_TICKET_INVALID/);
      console.log('PASS default deny, active cancellation, JSON, network isolation, output limit, timeout and unsigned job rejection');
      return;
    }
    const job = await call('hold',{job:{provider,task:'test-plaintext-marker',read_workspace:false}});
    await call('wake');
    assert.equal(job.state,'held');
    assert.equal(localJobs,0,'the open page retains ownership');
    const due = Date.now()+1700;
    const queued = await call('schedule-create',{schedule:{id:'smoke-report'},job:{provider,task:'scheduled job',read_workspace:false,due}});
    assert.equal(queued.due,due);
    assert.equal(queued.state,'scheduled');
    await page.close();
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert(scheduledStarts.every(time=>time>=due),'scheduled job is not run before its due time');
    page = await context.newPage();
    await open();
    await new Promise(resolve=>setTimeout(resolve,800));
    await call('wake');
    let rows;
    for (let attempt=0;attempt<40;attempt++) {
      rows = await call('list');
      if (rows.length === 2 && rows.every(row=>row.state === 'completed')) break;
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    if (process.env.P9_TRACE && rows.some(row=>row.state !== 'completed')) {
      console.error('Background results:',await Promise.all(rows.map(row=>call('read',{id:row.id}))));
      const worker = context.serviceWorkers()[0];
      if (worker) {
        await worker.evaluate(async provider=>{
          const runtime = self.__p9runtime;
          await runtime.default();
          return await runtime.runBackgroundLocal(JSON.stringify({provider,task:'debug task',read_workspace:false}));
        },provider).then(value=>console.error('Direct runtime:',value),error=>console.error('Direct runtime:',error.message));
      }
    }
    assert.deepEqual(rows.map(row=>row.state),['completed','completed']);
    assert.equal(scheduledStarts.length,1);
    assert.equal((await call('read',{id:job.id})).text,'local background done');
    assert.equal(prompts,0);
    assert.equal(localJobs,2);
    assert.equal(await page.evaluate(async()=>{
      const db = await new Promise(resolve=>{ const request=indexedDB.open('wasm-agent-local-background:'+location.origin+'/',1); request.onsuccess=()=>resolve(request.result); });
      const rows = await new Promise(resolve=>{ const request=db.transaction('jobs').objectStore('jobs').getAll();request.onsuccess=()=>resolve(request.result); });
      db.close();
      const jobs = rows.filter(row=>row.id !== 'background-policy');
      return jobs.length === 2 && jobs.every(row=>!row.payload && row.key?.extractable === false && row.result?.cipher instanceof ArrayBuffer);
    }),true);
    await call('remove',{id:job.id});
    await call('remove',{id:rows.find(row=>row.scheduleId === 'smoke-report').id});
    await page.evaluate(value=>wasmAgentNetworkPolicy.remove(value),crossOrigin);
    await call('schedule-create',{schedule:{id:'denied-network'},job:{provider,task:'not authorized',read_workspace:false,due:Date.now()+800}});
    await new Promise(resolve=>setTimeout(resolve,1100));await call('wake');
    let denied;
    for(let i=0;i<40;i++){denied=(await call('list')).find(row=>row.scheduleId==='denied-network'&&row.state==='failed');if(denied)break;await new Promise(resolve=>setTimeout(resolve,250));}
    assert(denied,'background request without authorization must fail closed');
    assert.equal(localJobs,2,'unapproved background provider was never contacted');
    await call('remove',{id:denied.id});
    await page.evaluate(value=>wasmAgentNetworkPolicy.add(value),crossOrigin);
    const fake = await call('schedule-create',{schedule:{id:'fake-tool'},job:{provider,task:'P9_FAKE_TOOL',read_workspace:false,due:Date.now()+1700}});
    await new Promise(resolve=>setTimeout(resolve,2000));
    await call('wake');
    let failure;
    for(let i=0;i<60;i++){
      failure=(await call('list')).find(row=>row.scheduleId==='fake-tool'&&row.state==='failed');
      if(failure)break;
      await new Promise(resolve=>setTimeout(resolve,200));
    }
    assert(failure,'printed tool calls must not be reported as successful execution');
    assert.equal((await call('read',{id:failure.id})).error,'BG_TOOL_CALLS_UNEXECUTED');
    await call('remove',{id:failure.id});
    assert.deepEqual(await call('list'),[]);
    if (process.env.P9_DIST) {
      const fixture = JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1'],{encoding:'utf8'}));
      await page.evaluate(value=>localStorage.setItem('wasm-agent/vault/v1',value),fixture.vault);
      await page.goto(origin+'/local/wasm-agent/?ui=html');
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await page.waitForSelector('#send');
      await page.waitForFunction(()=>document.querySelector('#send').disabled === false);
      const send = async (input,output) => {
        await page.locator('#prompt').fill(input);
        await page.locator('#send').click();
        await page.waitForFunction(text=>document.querySelector('#history').textContent.includes(text),output);
      };
      await send('P9_CALCULATE','Tool output "42"');
      await page.locator('#settings-toggle').click();
      await page.getByRole('tab',{name:'驗證',exact:true}).click();
      await page.getByLabel('憑證名稱').fill('mcp_token');
      await page.getByLabel('憑證值').fill('mcp-test-value');
      await page.getByRole('tabpanel').getByRole('button',{name:'儲存',exact:true}).click();
      assert.equal(await page.getByLabel('憑證值').inputValue(),'');
      assert(!await page.evaluate(()=>JSON.stringify(localStorage).includes('mcp-test-value')));
      const mcpUrl=origin+'/mcp-test';
      await page.getByRole('tab',{name:'擴充功能',exact:true}).click();
      await page.locator('.settings-block > summary').getByText('MCP',{exact:true}).click();
      await page.getByLabel('Streamable HTTP (JSON)').fill(JSON.stringify([
        {type:'http',name:'locked',url:mcpUrl,headers:[{name:'Authorization',value:'Bearer !secret.mcp_token'}]},
      ]));
      await page.locator('.settings-block').filter({has:page.locator('summary',{hasText:/^MCP$/})})
        .getByRole('button',{name:'儲存',exact:true}).click();
      await page.getByText('已儲存',{exact:true}).waitFor();
      await page.getByRole('textbox',{name:/測試已儲存/}).click();
      await page.getByRole('option',{name:'locked'}).click();
      await page.getByRole('button',{name:'測試連線'}).click();
      await page.getByText('secure_tool',{exact:true}).waitFor();
      assert.deepEqual(mcpRequests.map(([method])=>method),['initialize','notifications/initialized','tools/list']);
      assert(mcpRequests.every(([,authorization])=>authorization==='Bearer mcp-test-value'));
      await page.getByRole('tab',{name:'代理',exact:true}).click();
      const backgroundTab = async () => {
        await page.locator('#settings-toggle').click();
        await page.getByRole('tab',{name:'代理',exact:true}).click();
      };
      assert.equal(await page.locator('#settings-background').getByRole('textbox').count(),0);
      await page.getByText('允許本機背景執行',{exact:true}).click();
      await page.waitForFunction(()=>document.querySelector('[role="switch"]:checked:not(:disabled)'));
      await page.locator('#settings-close').click();
      await page.evaluate(async()=>{
        let directory = await navigator.storage.getDirectory();
        for (const name of ['wasm-agent','workspace','.goose']) directory = await directory.getDirectoryHandle(name,{create:true});
        const recipes = await directory.getDirectoryHandle('recipes',{create:true});
        const write = async (parent,path,value) => {
          const file = await parent.getFileHandle(path,{create:true});
          const writer = await file.createWritable();
          await writer.write(value);
          await writer.close();
        };
        await write(recipes,'report.yaml','version: "1.0.0"\ntitle: Report\ndescription: Test report\nprompt: scheduled job\n');
        await write(directory,'browser-hooks.json',JSON.stringify({review_durable_updates:true,after_turn_background:{task:'legacy hook',provider_id:'default'}}));
      });
      const approve = async (input,output) => {
        await page.locator('#prompt').fill(input);
        await page.locator('#send').click();
        await page.locator('#permissions button').first().click();
        await page.locator('#history').getByText(output,{exact:false}).first().waitFor();
        await page.waitForFunction(()=>!document.querySelector('#send').disabled);
      };
      await approve('P9_SCHEDULE','p9-report');
      await send('P9_HOOK','hook trigger reply');
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
      assert(!(await call('list')).some(row=>row.source==='hook'), 'foreground completion does not create a hook job');
      await page.locator('#prompt').fill('P9_PENDING');
      await page.locator('#send').click();
      for (let i=0;handoffStarted<1 && i<80;i++) await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(handoffStarted,1);
      await page.locator('#cancel').click();
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
      await page.locator('#prompt').fill('P9_PENDING');
      await page.locator('#send').click();
      for (let i=0;handoffStarted<2 && i<80;i++) await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(handoffStarted,2);
      const closed = page.waitForEvent('close');
      await page.close({runBeforeUnload:true});
      await closed;
      for (let i=0;handoffResumed<1 && i<80;i++) await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(handoffResumed,1,'background inference started with the app closed');
      page = await context.newPage();
      await page.goto(origin+'/local/wasm-agent/?ui=html');
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await call('wake');
      await page.getByText('local background done',{exact:true}).waitFor();
      assert.equal(handoffResumed,1,'only the in-progress turn continues after closing the page');
      assert.equal(await page.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1').includes('P9_PENDING')),false);
      assert.equal(scheduledStarts.length,2,'the agent-created recipe schedule also ran');
      const run=(await call('list')).find(row=>row.scheduleId==='p9-report'&&row.state==='completed');
      assert(run);
      // Synchronization must publish the encrypted result without a notification click.
      await page.locator('#local-session-items').getByText('背景執行 · p9-report',{exact:true}).first().waitFor({timeout:20000});
      const beforeNotification=await page.locator('#local-session-items .session-row').count();
      await page.evaluate(id=>{location.hash='background='+id;},run.id);
      await page.locator('#history').getByText('scheduled job',{exact:true}).waitFor();
      await page.locator('#history').getByText('local background done',{exact:true}).waitFor();
      const count=await page.locator('#local-session-items .session-row').count();
      assert.equal(count,beforeNotification,'notification opens the previously synchronized session');
      await backgroundTab();
      await page.getByText(/p9-report · 已完成/).locator('..').getByRole('button',{name:'開啟對話'}).click();
      await page.locator('#settings').waitFor({state:'hidden'});
      assert.equal(await page.locator('#local-session-items .session-row').count(),count);
      await send('P9_PROPOSE','Candidate staged for review');
      await page.locator('#settings-toggle').click();
      await page.getByRole('tab',{name:'代理',exact:true}).click();
      await page.locator('.settings-block > summary').getByText('記憶',{exact:true}).click();
      await page.locator('#settings').getByText(/^test-language ·/).waitFor();
      await page.getByRole('button',{name:'接受',exact:true}).click();
      await page.getByText('目前沒有待審核的提案。',{exact:true}).waitFor();
      await page.getByRole('tab',{name:'擴充功能',exact:true}).click();
      await page.locator('.settings-block > summary').getByText('MCP',{exact:true}).click();
      await page.getByLabel('Streamable HTTP (JSON)').fill('[]');
      await page.locator('.settings-block').filter({has:page.locator('summary',{hasText:/^MCP$/})})
        .getByRole('button',{name:'儲存',exact:true}).click();
      await page.getByText('已儲存',{exact:true}).waitFor();
      await page.getByRole('tab',{name:'代理',exact:true}).click();
      const delegation=page.locator('#settings .settings-block').filter({has:page.getByText('ACP 伺服器',{exact:true})}).first();
      await delegation.getByLabel('伺服器名稱').fill('P9 target');
      await delegation.getByLabel('ACP 端點網址').fill(origin+'/delegate-acp');
      await delegation.getByLabel('遠端工作區絕對路徑').fill('/work');
      await delegation.getByLabel(/憑證（Bearer/).fill('Bearer delegation-test');
      await delegation.getByRole('button',{name:'儲存',exact:true}).click();
      await delegation.getByText('已儲存',{exact:true}).waitFor();
      await page.locator('#settings-close').click();
      await approve('@"P9 target" P9_DELEGATE','Tool output "done"');
      assert.equal(prompts,1);
      await approve('P9_MCP','mcp.example.invalid/tools');
      console.log('PASS deployed subpath: agent JS, encrypted credential storage, agent-created schedule, close-and-resume in the same session, and schedule result navigation');
    }
    console.log('PASS isolated browser JS and encrypted local background work after closing the page');
  } catch (error) {
    if (!page.isClosed()) console.error('Conversation:',(await page.locator('#history').textContent({timeout:1000}).catch(()=>''))?.slice(-1500));
    if (!page.isClosed()) console.error('Settings:',(await page.locator('#settings[open]').textContent({timeout:1000}).catch(()=>''))?.slice(-2000));
    throw error;
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
})().catch(error=>{console.error(error); process.exitCode=1;});
