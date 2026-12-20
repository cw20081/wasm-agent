const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE ||
  require.resolve('playwright',{paths:[__dirname,path.resolve('app')]}));

const dist = path.resolve(process.env.BACKGROUND_DIST || 'app/dist-background-e2e');
const output = path.resolve(process.env.BACKGROUND_TEST_DIR || 'app/verification');
const prefix = '/local/wasm-agent/';
const {version:extensionVersion}=require('../extension/manifest.json');
const packagePath = path.resolve(process.argv[2] ||
  path.join(output,'wasm-agent-companion-'+extensionVersion+'.zip'));
const wasm = Buffer.from([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,
  7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11]);
const sha = content => createHash('sha256').update(content).digest('hex');
const core = {manifestVersion:1,id:'test_math',name:'Test Math',version:'1.0.0',
  runtime:{type:'core',entry:'math.wasm'},integrity:{sha256:sha(wasm)},
  interface:{profile:'wasm-core',export:'add',description:'Add two integers.',
    params:[{name:'a',type:'s32'},{name:'b',type:'s32'}],result:'s32'}};
const view = Buffer.from(`<!doctype html><canvas width="160" height="100"></canvas>
<script type="module">
const {instance} = await WebAssembly.instantiate(await (await fetch('./math.wasm')).arrayBuffer());
const canvas=document.querySelector('canvas');
const ctx=canvas.getContext('2d'); ctx.fillStyle='navy';ctx.fillRect(0,0,160,100);
ctx.fillStyle='white';ctx.font='24px sans-serif';ctx.fillText('WASM: 42',18,55);
let clicked=false;
canvas.addEventListener('click',()=>{clicked=true;});
window.testRead=()=> 'Workspace WASM: '+instance.exports.add(35,7)+(clicked?' after canvas click':'')+
  ' (layout '+canvas.offsetWidth+'×'+canvas.offsetHeight+', alpha '+ctx.getImageData(1,1,1,1).data[3]+')';
</script>`);
const workspace = {manifestVersion:2,id:'test_view',name:'WASM Canvas',version:'1.0.0',
  componentWorld:'wasm-agent:ui-plugin/plugin@1.0.0',bridge:'javascript',view:'index.html',canvas:true,
  workspaceMethods:{js_read:{path:['testRead'],arguments:[]}},
  workspaceAssets:[{path:'index.html',url:'index.html',sha256:sha(view)},
    {path:'math.wasm',url:'math.wasm',sha256:sha(wasm)}],
  tools:[{name:'js_read',description:'Read workspace WASM result',inputSchema:{type:'object'},outputSchema:{type:'string'}}]};
const mime = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css',
  '.wasm':'application/wasm','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png'};
const fixtureFiles = new Map([
  ['/fixtures/core.json',Buffer.from(JSON.stringify(core))],
  ['/fixtures/view.json',Buffer.from(JSON.stringify(workspace))],
  ['/fixtures/index.html',view],['/fixtures/math.wasm',wasm],
]);

const blocked=process.env.BLOCKED_CLICK==='1';
async function main() {
  fs.mkdirSync(output,{recursive:true});
  const addOn = fs.mkdtempSync(path.join(output,'extension-'));
  execFileSync('unzip',['-q',packagePath,'-d',addOn]);
  let context, agent, witness, popup;
  let clickCount = 0, handlerError;
  const invoked = [];
  let task;
  const complete = 'Background complete: binary WASM 42, workspace WASM 42, canvas image and browser click verified.';
  const reminderText = 'PWA service worker reminder received';
  const server = http.createServer((req,res) => void handle(req,res).catch(error=>{
    handlerError ??= error;
    console.error(error);
    res.writeHead(500).end(String(error));
  }));
  async function handle(req,res) {
    const url = new URL(req.url,'http://localhost');
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Access-Control-Allow-Origin',req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Headers','authorization,content-type');
    res.setHeader('Cross-Origin-Resource-Policy','cross-origin');
    if (req.method==='OPTIONS') return res.writeHead(204).end();
    const route = url.pathname.startsWith(prefix) ? '/'+url.pathname.slice(prefix.length) : url.pathname;
    if (route==='/pressed') {clickCount++; return res.end('ok');}
    if (route==='/manual') {
      res.setHeader('Content-Type',mime['.html']);
      return res.end('<button onclick="this.textContent=\'Done\'">Find</button>');
    }
    if (route==='/controlled') {
      res.setHeader('Content-Type',mime['.html']);
      return res.end(`<!doctype html><title>Background Browser Controller</title>
      <body style="font:24px system-ui;padding:40px"><h1>Browser Controller fixture</h1>
      <${blocked?'button type="button"':'a href="/controlled#ok"'} style="font:inherit;padding:12px" onclick="this.nextElementSibling.textContent='Click received';fetch('/pressed')">Run browser check</${blocked?'button':'a'}>
      <p role="status">Waiting for background task</p>
      ${process.env.SHADOW_TARGET==='1' ? `<script>
        const host = document.body.appendChild(document.createElement('section'));
        const root = host.attachShadow({mode:'open'});
        root.append(document.querySelector('a,button'),document.querySelector('p'));
      </script>` : ''}</body>`);
    }
    if (route==='/v1/chat/completions') {
      let body=''; for await (const chunk of req) body+=chunk;
      const {messages,tools} = JSON.parse(body);
      assert.equal(req.headers.authorization,'Bearer p5-fake-api-key');
      const last = messages.at(-1);
      const background = messages.some(message=>message.role==='user' && String(message.content).includes(task));
      const reminder = String(messages.findLast(message=>message.role==='user')?.content).includes('reminder');
      const schedule = reminder ? ['manage_schedule',{action:'create',id:'pwa-reminder-e2e',
        notify_only:true,message:reminderText,start_at:new Date(Date.now()+50000).toISOString()}] :
        ['manage_schedule',{action:'create',id:'background-tools-e2e',
        recipe:'.goose/recipes/background-e2e.yaml',start_at:new Date(Date.now()+45000).toISOString(),
        scope:{tools:['browser_open','browser_snapshot','browser_action'],
          browserActions:['click'],
          plugins:['test_math:add','test_view:js_read','test_view:canvas_snapshot','test_view:canvas_click']}}];
      let next, reply;
      if (!background) {
        if (last.role==='tool') {
          assert(String(last.content).includes(schedule[1].id),schedule[1].id+': '+String(last.content));
          reply=reminder?'Scheduled the PWA reminder.':'Scheduled background browser and WASM checks.';
        } else next=schedule;
      } else {
        assert.equal(agent.isClosed(),true,'agent tab must be closed for the entire background run');
        const step=messages.filter(message=>message.role==='tool').length;
        if (step===0) next=['wasm_ui_test_math__add',{a:19,b:23}];
        if (step===1) {
          assert.match(JSON.stringify(last.content),/42/);
          next=['wasm_ui_test_view__js_read',{}];
        }
        if (step===2) {
          assert.match(JSON.stringify(last.content),/Workspace WASM: 42/);
          console.log('Workspace canvas probe:',last.content);
          next=['wasm_ui_test_view__canvas_snapshot',{}];
        }
        if (step===3) {
          assert.match(JSON.stringify(last.content),/base64|image|width/i);
          next=['wasm_ui_test_view__canvas_click',{x:0.5,y:0.5}];
        }
        if (step===4) next=['wasm_ui_test_view__js_read',{}];
        if (step===5) {
          assert.match(JSON.stringify(last.content),/Workspace WASM: 42 after canvas click/);
          next=['browser_open',{url:controlledOrigin+'/controlled',transport:'extension'}];
        }
        if (step===6) next=['browser_snapshot',{transport:'extension'}];
        if (step===7) {
          const envelope=String(last.content).match(/^<untrusted_tool_output [^\n]+>\n([\s\S]*?)\n<\/untrusted_tool_output>/);
          const snapshot=JSON.parse(envelope?.[1] ?? last.content);
          const node=snapshot.nodes.find(item=>item.name==='Run browser check');
          assert(node,'controller snapshot contains the button');
          next=['browser_action',{transport:'extension',request:{version:1,request_id:'e2e-click',
            binding:snapshot.binding,action:{type:'click',node:node.id}}}];
        }
        if (step===8 && blocked) {
          assert.match(JSON.stringify(last.content),/BG_NETWORK_AUTHORIZATION_REQUIRED/);
          reply='No click made';
        }else if (step===8) {
          assert.match(JSON.stringify(last.content),/"?success"?.*true/);
          const deadline=Date.now()+3000;
          while (clickCount!==1 && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,100));
          assert.equal(clickCount,1);
          await new Promise(resolve=>setTimeout(resolve,1200));
          reply=complete;
        }
      }
      if(next){
        const [name,args]=next;
        assert(tools.some(definition=>definition.function.name===name),name+' exposed to the model');
        if(background) invoked.push(name);
      }
      const delta = next ? {tool_calls:[{index:0,id:'call-'+(background?invoked.length:schedule[1].id),
        type:'function',function:{name:next[0],arguments:JSON.stringify(next[1])}}]} : {content:reply};
      res.setHeader('Content-Type','text/event-stream');
      const emit=(delta,finish_reason)=>res.write('data: '+JSON.stringify({
        id:'chatcmpl-background-e2e',object:'chat.completion.chunk',
        choices:[{index:0,delta,finish_reason}],
      })+'\n\n');
      emit({role:'assistant',...delta},null);
      emit({},next?'tool_calls':'stop');
      return res.end('data: [DONE]\n\n');
    }
    if (fixtureFiles.has(route)) {
      res.setHeader('Content-Type',mime[path.extname(route)]);
      return res.end(fixtureFiles.get(route));
    }
    if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end();
    const file=path.resolve(dist,route.slice(1)||'index.html');
    if (!file.startsWith(dist+path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Content-Type',mime[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  }
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const controlledOrigin='http://localhost:'+server.address().port;
  task = 'Check the WASM tools and click the browser test button at '+controlledOrigin+'/controlled, then report the results.';
  const app=origin+prefix;
  const fixture=JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',app+'v1'],
    {encoding:'utf8'}));
  let resultPage;
  try {
    context=await chromium.launchPersistentContext('',{headless:true,channel:'chromium',
      ignoreDefaultArgs:['--disable-extensions'],
      viewport:{width:1280,height:800},
      executablePath:process.env.CHROMIUM_EXECUTABLE,
      args:['--no-sandbox','--disable-dev-shm-usage','--disable-extensions-except='+addOn,'--load-extension='+addOn]});
    const worker=context.serviceWorkers().find(item=>item.url().startsWith('chrome-extension:'))
      ?? await context.waitForEvent('serviceworker',{predicate:item=>item.url().startsWith('chrome-extension:')});
    await worker.evaluate(origin=>chrome.storage.local.set({appOrigins:[origin]}),origin);
    if (process.env.TEST_HANDOFF==='1') {
      const target=await context.newPage(), settings=await context.newPage();
      await target.goto(controlledOrigin+'/manual');
      await settings.goto(new URL('/options.html',worker.url()).href);
      const toggle=settings.locator('#control-toggle');
      const send=(op,request)=>worker.evaluate(async ({origin,op,request})=>{
        const tab=(await chrome.tabs.query({})).find(tab=>tab.url===origin+'/manual');
        return chrome.tabs.sendMessage(tab.id,{type:'wasm-agent-browser-target-v1',
          origin,owner:'manual',tabId:tab.id,op,request},{frameId:0});
      },{origin:controlledOrigin,op,request});
      const action=({value})=>({request:{version:1,request_id:'manual',binding:value.binding,
        action:{type:'click',node:value.nodes.find(n=>n.name==='Find').id}}});
      const old=action(await send('snapshot'));
      await toggle.click();
      await settings.waitForSelector('#control-toggle[data-paused=true]');
      assert.equal((await send('action',old)).error,'BROWSER_CONTROL_PAUSED');
      await settings.reload();
      await settings.waitForSelector('#control-toggle[data-paused=true]');
      assert.equal((await send('snapshot')).error,'BROWSER_CONTROL_PAUSED');
      await toggle.click();
      await settings.waitForSelector('#control-toggle[data-paused=false]');
      assert.equal((await send('action',old)).error,'STALE_SNAPSHOT');
      assert.equal(await target.locator('button').textContent(),'Find');
      assert.equal((await send('action',action(await send('snapshot')))).value.success,true);
      assert.equal(await target.locator('button').textContent(),'Done');
      await settings.close();
      await target.close();
      console.log('PASS: extension pause persists, blocks reads and clicks, resume requires fresh snapshot');
    }
    await context.grantPermissions(['notifications'],{origin});
    context.on('page',page=>{
      if(page!==agent && page!==witness) {
        if(page.url()===controlledOrigin+'/controlled') popup=page;
        page.on('framenavigated',frame=>{
          if(frame===page.mainFrame()&&frame.url()===controlledOrigin+'/controlled') popup=page;
        });
      }
    });
    const unlock = async page=>{
      page.on('pageerror',error=>console.error('page error:',error.message));
      page.on('console',message=>{
        if(message.type()==='error' || process.env.BACKGROUND_TRACE) console.error(message.text().slice(0,700));
      });
      page.on('dialog',dialog=>dialog.accept());
      await page.goto(app);
      await page.waitForFunction(()=>navigator.serviceWorker.controller && document.documentElement.dataset.clientReady==='true');
      await page.locator('#key').fill(fixture.recovery);
      await page.locator('#recovery').click();
      await page.locator('#prompt').waitFor();
    };
    agent=context.pages()[0] || await context.newPage();
    await agent.addInitScript(vault=>{
      if (self !== top || location.origin === 'null') return;
      if (!localStorage.getItem('wasm-agent/vault/v1')) localStorage.setItem('wasm-agent/vault/v1',vault);
    },fixture.vault);
    await unlock(agent);
    await agent.evaluate(async ({origin,task})=>{
      const probe=JSON.parse(await wasmAgentPlan('auto','probe','{}'));
      if (wasmAgentClassifyCompanion('extension',probe)!=='native') throw Error('Packaged extension integrity failed');
      for(const name of ['core','view']){
        await wasmAgentUiTools(JSON.stringify({action:'call',name:'wasm_ui_plugin__install',
          revision:'builtin:plugin-management:1',arguments:{source:origin+'/fixtures/'+name+'.json'}}),
          AbortSignal.timeout(20000));
      }
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace','.goose','recipes']) dir=await dir.getDirectoryHandle(part,{create:true});
      const file=await dir.getFileHandle('background-e2e.yaml',{create:true});
      const writer=await file.createWritable();
      await writer.write('version: "1.0.0"\ntitle: Background E2E\ndescription: Browser and WASM integration check\nprompt: '+task+'\n');
      await writer.close();
      await wasmAgentBackgroundRequest(JSON.stringify({action:'policy',enabled:true,notifications:true,locale:'en'}));
    },{origin,task});
    if (!blocked) {
      await agent.locator('#settings-toggle').click();
      await agent.getByRole('tab',{name:/^(Agent|代理)$/}).click();
      const panel=agent.locator('#settings-background');
      const toggle=panel.getByText(/Limit reminders to local hours|提醒限裝置當地時段/);
      await toggle.click();
      for(const [name,hour] of [[/Start \(inclusive\)|開始通知/,'21:00'],[/End \(exclusive\)|停止通知/,'06:00']]){
        const field=panel.getByRole('textbox',{name});
        await field.click();
        await panel.getByRole('option',{name:hour,exact:true}).click();
        await agent.waitForFunction(([id,hour])=>document.getElementById(id)?.value===hour,
          [await field.getAttribute('id'),hour]);
      }
      await toggle.click();
      await panel.getByRole('textbox',{name:/Start \(inclusive\)|開始通知/}).waitFor({state:'hidden'});
      const policy=await agent.evaluate(async()=>JSON.parse(await wasmAgentBackgroundRequest('{"action":"policy"}')));
      assert.deepEqual([policy.daytime,policy.startHour,policy.endHour],[false,21,6]);
      await agent.locator('#settings-close').click();
      console.log('PASS reminder window in application settings');
    }
    const scheduleThroughChat = async (prompt,response) => {
      await agent.locator('#prompt').fill(prompt);
      await agent.locator('#send').click();
      const allow=agent.locator('[data-kind="allow_once"]').first();
      const scheduled=agent.getByText(response,{exact:true});
      await Promise.race([allow.waitFor(),scheduled.waitFor()]);
      if(await allow.isVisible()) await allow.click();
      await scheduled.waitFor();
    };
    await scheduleThroughChat('Schedule a PWA reminder.','Scheduled the PWA reminder.');
    await scheduleThroughChat('Schedule the browser and WASM integration checks.',
      'Scheduled background browser and WASM checks.');
    await agent.waitForTimeout(1200);
    await agent.close();
    assert.equal(context.pages().filter(page=>page.url().startsWith(app)).length,0);
    witness=await context.newPage();
    await witness.setContent('<body style="background:#121723;color:#e6ecfb;font:24px system-ui;padding:48px"><h1>Background E2E</h1><p id="state">Agent tab closed. Waiting for extension alarm.</p><ol id="steps"></ol></body>');
    console.log('Agent tab closed. Waiting for background extension alarm.');
    let shown=0;
    let previousState;
    const until=Date.now()+105000;
    let notices, pwaNotified=false;
    while(Date.now()<until) {
      if(handlerError) throw handlerError;
      popup ??= context.pages().find(page=>page.url()===controlledOrigin+'/controlled');
      for(const tool of invoked.slice(shown)) {
        await witness.evaluate(tool=>{
          const row=document.createElement('li'); row.textContent=tool;
          document.querySelector('#steps').append(row);
        },tool);
        shown++;
        console.log(tool);
      }
      notices=await worker.evaluate(()=>chrome.notifications.getAll());
      const pwa=context.serviceWorkers().find(item=>item.url().startsWith(app));
      if (!pwaNotified && pwa) {
        pwaNotified=await pwa.evaluate(async message=>
          (await self.registration.getNotifications()).some(item=>item.body===message),reminderText);
        if (pwaNotified) {
          console.log(reminderText);
          await witness.locator('#state').evaluate((el,text)=>{el.textContent=text;},reminderText);
        }
      }
      if(!blocked && Object.keys(notices).length && pwaNotified) break;
      const queue=await worker.evaluate(async scope=>{
        const db=await new Promise((resolve,reject)=>{
          const request=indexedDB.open('wasm-agent-job:'+scope);
          request.onsuccess=()=>resolve(request.result);
          request.onerror=()=>reject(request.error);
        });
        try {
          return await new Promise((resolve,reject)=>{
            const request=db.transaction('jobs').objectStore('jobs').getAll();
            request.onsuccess=()=>resolve(request.result.filter(row=>row.ticket)
              .map(({id,state,error,attempts})=>({id,state,error,attempts})));
            request.onerror=()=>reject(request.error);
          });
        } finally {db.close();}
      },app);
      if (JSON.stringify(queue)!==previousState) {
        previousState=JSON.stringify(queue);
        console.log('Extension queue:',previousState);
      }
      if(blocked && queue.some(row=>row.state==='needs_attention')){
        assert(queue.some(row=>row.error==='BG_NETWORK_AUTHORIZATION_REQUIRED' && row.attempts===1));
        assert.equal(clickCount,0);
        console.log('PASS: unknown button destination blocked, exact receipt, zero external clicks');
        return;
      }
      assert(!queue.some(row=>['needs_attention','failed','expired'].includes(row.state)),previousState);
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    assert.ifError(handlerError);
    assert.equal(clickCount,1);
    assert.equal(invoked.length,8);
    assert(pwaNotified,'PWA service worker posted its reminder while the app was closed');
    assert.equal(context.pages().filter(page=>page.url().startsWith(app)).length,0);
    assert.equal(await worker.evaluate(async target=>
      (await chrome.tabs.query({})).some(tab=>tab.url===target),controlledOrigin+'/controlled'),
    false,'the controller tab was cleaned up after the run');
    const id=Object.keys(notices).find(id=>id.startsWith('wasm-agent-job:'));
    assert(id,'background completion notification was created');
    await witness.locator('#state').evaluate(el=>{
      el.textContent='PWA and extension notifications received. Browser click recorded. No Agent tab was open.';
    });
    await witness.waitForTimeout(1800);
    await witness.close();
    resultPage=await context.newPage();
    await unlock(resultPage);
    await resultPage.evaluate(id=>{location.hash='background='+encodeURIComponent('ext:'+id.slice('wasm-agent-job:'.length));},id);
    await resultPage.getByText(complete,{exact:true}).waitFor();
    await resultPage.getByText(task,{exact:true}).waitFor();
    await resultPage.locator('.inline-activity > summary').click();
    await resultPage.locator('.inline-activity summary').filter({hasText:'browser_action'}).waitFor();
    await resultPage.waitForTimeout(2100);
    console.log('PASS: packaged extension, signed schedule, real binary and canvas WASM, controller click, notification and reopened result');
    await context.close();
    context=null;
  } finally {
    await context?.close();
    server.close();
    fs.rmSync(addOn,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
