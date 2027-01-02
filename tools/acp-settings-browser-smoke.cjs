const assert = require('node:assert/strict');
const {execFileSync,spawn} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

const dist = path.resolve(process.env.DIST || 'app/dist');
const base = process.env.APP_TEST_SCOPE || '/';
const types = {'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm'};
const loads = [];
let appSession = 0;
const delegations = [];
const providerRequests = [];
const rpcRoutes = [];
let nativePort, native, nativeDir;
const server = http.createServer(async (req,res) => {
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  const pathname = new URL(req.url,'http://localhost').pathname;
  if (pathname === '/acp/stock' && nativePort) {
    const upstream = http.request({hostname:'127.0.0.1',port:nativePort,path:'/acp',
      method:req.method,headers:{...req.headers,host:'127.0.0.1:'+nativePort}}, reply=>{
      res.writeHead(reply.statusCode,reply.headers);
      reply.pipe(res);
    });
    upstream.on('error',()=>res.writeHead(502).end());
    res.on('close',()=>upstream.destroy());
    req.pipe(upstream);
    return;
  }
  if (pathname.startsWith(base) && !pathname.startsWith('/v1/') && !pathname.startsWith('/acp/') && pathname!=='/mcp') {
    const file = path.resolve(dist,pathname.slice(base.length) || 'index.html');
    if (!file.startsWith(dist+path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream');
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'DELETE') return res.writeHead(204).end();
  if (req.method === 'GET' && pathname.startsWith('/acp/')) {
    rpcRoutes.push([pathname.split('/').at(-1), req.headers['x-fixture-route'] || 'direct', 'GET']);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(': connected\n\n');
    return;
  }
  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) body += chunk;
  if (pathname === '/v1/chat/completions') {
    const request = JSON.parse(body);
    providerRequests.push(request);
    if (JSON.stringify(request.messages).includes('Handoff task: REJECT_SUMMARY'))
      return res.writeHead(400).end('summary refused by test provider');
    const last = request.messages.at(-1);
    const input = request.messages.filter(message=>message.role==='user')
      .flatMap(message=>typeof message.content==='string'?message.content.split('\n'):
        (message.content||[]).flatMap(block=>block.text?.split('\n')||[])).findLast(text=>
        /^(SAVE_MEMORY$|CREATE_ARTIFACT$|CREATE_PLAN$|ACP_FIRST|ACP_PIN|Please summarize)/.test(text));
    const call = (tool,args,id=tool+'-smoke')=>({tool_calls:[{
      index:0,id,type:'function',function:{name:tool,arguments:JSON.stringify(args)},
    }]});
    let delta;
    if (request.model === 'stock-goose-fixture') delta={content:'STOCK_EVIDENCE'};
    else if (last.tool_call_id==='plan-create') delta=call('task_plan',{action:'start',id:'artifact'},'plan-start');
    else if (last.tool_call_id==='plan-start') delta=call('task_plan',{action:'verify',id:'artifact',evidence:'Verified handoff.txt exists'},'plan-verified');
    else if (last.tool_call_id==='plan-verified') delta={content:'PLAN_VERIFIED'};
    else if (last.role === 'tool') delta={content:'Tool result '+last.content};
    else if (input === 'SAVE_MEMORY') delta=call('remember',{key:'from-agent',content:'remembered before opening settings'});
    else if (input === 'CREATE_ARTIFACT') delta=call('write_file',{path:'handoff.txt',content:'PRIVATE_FILE_BODY'});
    else if (input === 'CREATE_PLAN') delta=call('task_plan',{action:'create',title:'Verify handoff',items:[
      {id:'artifact',goal:'Prepare the report',accept:'Check handoff.txt exists',execution:'lead'},
    ]},'plan-create');
    else if (input?.startsWith('ACP_')) delta={content:'ACK'};
    else if (input?.startsWith('Please summarize')) delta={content:'Prepared project rules and verified artifact for the requested task.'};
    else return res.writeHead(400).end('Unexpected fixture prompt');
    res.setHeader('Content-Type','text/event-stream');
    for (const [data,finish] of [[{role:'assistant',...delta},null],[{},delta.tool_calls?'tool_calls':'stop']]) {
      res.write('data: '+JSON.stringify({
        id:'mock-provider',object:'chat.completion.chunk',choices:[{index:0,delta:data,finish_reason:finish}],
      })+'\n\n');
    }
    return res.end('data: [DONE]\n\n');
  }
  if (pathname==='/mcp') {
    rpcRoutes.push(['mcp',req.headers['x-fixture-route'] || 'direct']);
    const {id,method}=JSON.parse(body);
    if (id==null) return res.writeHead(202).end();
    const result=method==='initialize'
      ? {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}
      : {tools:[{name:'fixture_status',inputSchema:{type:'object'}}]};
    return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
  }
  if (!pathname.startsWith('/acp/')) return res.writeHead(404).end();
  const serverName = pathname.split('/').at(-1);
  rpcRoutes.push([serverName, req.headers['x-fixture-route'] || 'direct']);
  const {id,method,params} = JSON.parse(body);
  const header = req.headers['x-secret-key'];
  if (header !== 'test-acp-'+serverName) return res.writeHead(401).end();
  if (id == null) return res.writeHead(202).end();
  const answer = result => {
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  };
  if (method === 'initialize') {
    if (serverName==='three') res.setHeader('Acp-Connection-Id','fixture-connection');
    return answer({
      protocolVersion:1,agentInfo:{name:'test-acp',version:'1'},
      agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}}},
    });
  }
  if (method === 'session/list') return answer({sessions:[{sessionId:'same-id',cwd:'/test',title:'Session '+serverName}]});
  if (method === 'session/load') {
    loads.push(serverName);
    return answer({});
  }
  if (method === 'session/new') {
    assert.equal(params.cwd,'/test');
    return answer({sessionId: serverName==='one'?'app-'+(++appSession):'delegate-id'});
  }
  if (method === 'session/prompt') {
    delegations.push([serverName,params.sessionId,params.prompt]);
    res.setHeader('Content-Type','text/event-stream');
    const sse = frame=>res.write('data: '+JSON.stringify({jsonrpc:'2.0',...frame})+'\n\n');
    if (serverName==='two' && params.prompt[0].text.includes('PARTIAL_FAILURE')) {
      sse({id,error:{code:-32603,message:'agent unavailable'}});
      return res.end();
    }
    const prompt=params.prompt[0].text;
    let text='DELEGATED_'+serverName;
    if(prompt.startsWith('# Loaded Skill: numeric-report'))
      text=JSON.stringify({title:'ACP report',label:'Orchid',value:'13',unit:'kg',order:'desc'});
    if(prompt.startsWith('# Loaded Skill: campaign-role')){
      const {assignment}=JSON.parse(prompt.split('\n').at(-1));
      text=assignment.startsWith('Paid media')?'50':assignment.startsWith('Strategist')?'1':'Role '+delegations.length;
    }
    sse({method:'session/update',params:{sessionId:params.sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text},
    }}});
    sse({id,result:{stopReason:'end_turn'}});
    return res.end();
  }
  return answer({});
});

(async () => {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+server.address().port;
  let browser;
  let page;
  try {
    if (process.env.GOOSE_TEST_BINARY) {
      nativeDir=fs.mkdtempSync('/tmp/wasm-agent-acp-native-');
      const reserve=http.createServer();
      await new Promise(resolve=>reserve.listen(0,'127.0.0.1',resolve));
      nativePort=reserve.address().port;
      await new Promise(resolve=>reserve.close(resolve));
      native=spawn(process.env.GOOSE_TEST_BINARY,['serve','--port',String(nativePort)],{
        cwd:nativeDir,stdio:['ignore','ignore','inherit'],
        env:{...process.env,XDG_CONFIG_HOME:nativeDir,XDG_DATA_HOME:nativeDir,XDG_STATE_HOME:nativeDir,
          GOOSE_PROVIDER:'openai',GOOSE_MODEL:'stock-goose-fixture',OPENAI_HOST:origin,
          OPENAI_API_KEY:'synthetic-stock-provider',GOOSE_SERVER__SECRET_KEY:'synthetic-stock-acp'},
      });
      let listening=false;
      for(let attempt=0;attempt<100&&!listening;attempt++){
        listening=await fetch('http://127.0.0.1:'+nativePort+'/status',{
          headers:{'X-Secret-Key':'synthetic-stock-acp'},signal:AbortSignal.timeout(1000),
        }).then(response=>response.ok,()=>false);
        if(!listening)await new Promise(resolve=>setTimeout(resolve,200));
      }
      assert(listening,'native Goose listener did not become ready');
    }
    const fixture=JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',
      origin+'/v1','fixture-model','--legacy-acp'],{encoding:'utf8'}));
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
    const viewport={width:1280,height:900};
    const video=require('./e2e-video.cjs').recording('campaign',viewport);
    page=await browser.newPage({locale:'zh-TW',viewport,...video.options});
    const mark=(label,hold)=>video.mark(page,label,hold);
    await mark('start');
    page.setDefaultTimeout(process.env.E2E_VIDEO_DIR ? 90000 : 20000);
    const discard=require('../crates/ui-i18n/locales/zh-Hant.json')['ui.team.discard'];
    page.on('dialog',d=>d.message().includes(origin)||d.message()===discard?d.accept():d.dismiss());
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(vault=>{
      if(location.protocol.startsWith('http')&&!localStorage.getItem('wasm-agent/vault/v1'))localStorage.setItem('wasm-agent/vault/v1',vault);
      addEventListener('message',event=>{
        const kind = event.data?.type==='wasm-agent-plan-connect-v1' ? 'extension' : null;
        const port = event.ports[0];
        if (!kind || !port || event.origin!==location.origin) return;
        const controller = new AbortController();
        let reader;
        port.onmessage = async ({data})=>{
          try {
            if(data.type==='probe') return port.postMessage({type:'result',value:{http:true,rpcHttp:true}});
            if(data.type==='cancel'){ controller.abort(); return port.close(); }
            if(data.type==='pull'){
              const {done,value}=await reader.read();
              return port.postMessage({type:'chunk',done,bytes:value ? Array.from(value) : []});
            }
            if(data.type!=='http' || data.payload.route!=='agent-rpc')return;
            const {url,method,body,headers}=data.payload;
            const response=await fetch(url,{method,body:method==='POST'?body:undefined,
              headers:[...headers,['X-Fixture-Route',kind]],signal:controller.signal});
            reader=(response.body || new Response('').body).getReader();
            port.postMessage({type:'ready',url:response.url,status:response.status,headers:[...response.headers]});
          } catch (error) {
            if (!controller.signal.aborted) port.postMessage({error:error.message});
          }
        };
        port.postMessage({type:'connected'});
      });
    },fixture.vault);
    const userscript=fs.readFileSync('userscript/wasm-agent.user.js','utf8');
    const mockManager = () => {
      window.GM_getValue = name => name==='wasm-agent:allowedOrigins' ? [location.origin] : undefined;
      window.GM_xmlhttpRequest = options => {
        const controller = new AbortController();
        void (async ()=>{
          const response = await fetch(options.url, {
            method:options.method, body:options.data, redirect:options.redirect,
            headers:{...options.headers,'X-Fixture-Route':'userscript'},
            signal:controller.signal, credentials:'omit',
          });
          const state = {
            status:response.status, finalUrl:response.url, responseText:'',
            responseHeaders:Array.from(response.headers, pair=>pair.join(': ')).join('\r\n'),
          };
          if (response.body) {
            const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
            while (true) {
              const chunk=await reader.read();
              if (chunk.done) break;
              state.responseText+=chunk.value;
              options.onprogress?.(state);
            }
          }
          options.onload?.(state);
        })().catch(()=>{if(!controller.signal.aborted)options.onerror?.();});
        return {abort:()=>controller.abort()};
      };
    };
    await page.addInitScript({content:`(${mockManager})();\n${userscript}`});
    await page.goto(origin+base);
    const unlock=async()=>{
      await page.waitForSelector('html[data-client-ready=true]');
      await page.locator('#key').evaluate((input,key)=>{
        input.value=key;
        document.getElementById('recovery').click();
      },fixture.recovery);
      await page.locator('#prompt').waitFor({state:'visible'});
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    };
    await unlock();
    assert.deepEqual(await page.locator('#sessions > section').evaluateAll(nodes=>nodes.map(node=>node.id)),['local-sessions','remote-sessions']);
    const acp=page.locator('#acp-session-server');
    const connect=async()=>{
      await page.waitForFunction(()=>!document.querySelector('#refresh-sessions')?.disabled);
      if(await page.locator('#remote-sessions').getAttribute('data-connected')!=='true')await page.click('#refresh-sessions');
    };
    await connect();
    await page.getByRole('button',{name:'Session one',exact:true}).waitFor();
    assert.deepEqual(await acp.locator('option').allTextContents(),['Remote ACP','Delegation ACP']);
    await page.getByRole('button',{name:'Session one',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session one');
    await acp.selectOption({label:'Delegation ACP'});
    await connect();
    await page.getByRole('button',{name:'Session two',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Session one',exact:true}).count(),0);
    await page.getByRole('button',{name:'Session two',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session two');
    assert.deepEqual(loads,['one','two']);
    await acp.selectOption({label:'Remote ACP'});
    const settings=page.locator('#settings');
    const tab=name=>settings.getByRole('tab',{name,exact:true});
    const agentSettings=async()=>{
      await page.locator('#settings-toggle').click();
      await tab('代理').click();
    };
    await agentSettings();
    const connection=settings.getByRole('textbox',{name:'連線方式',exact:true});
    const selectConnection=async name=>{
      await connection.click();
      await settings.getByRole('option',{name,exact:true}).click();
    };
    await settings.getByRole('textbox',{name:'編輯伺服器（切換請用側邊欄）',exact:true}).click();
    await settings.getByRole('option',{name:'Delegation ACP',exact:true}).click();
    await selectConnection('Userscript');
    await settings.getByRole('button',{name:'儲存',exact:true}).click();
    await settings.getByText('已儲存',{exact:true}).waitFor();
    await settings.getByRole('button',{name:'新增伺服器',exact:true}).click();
    await selectConnection('Extension');
    await settings.getByLabel('伺服器名稱',{exact:true}).fill('Third');
    await settings.getByLabel('ACP 端點網址').fill(origin+'/acp/three');
    await settings.getByRole('textbox',{name:/絕對路徑/}).fill('/test');
    await settings.locator('input').and(settings.getByLabel(/憑證（Bearer/)).fill('test-acp-three');
    await settings.getByRole('button',{name:'儲存',exact:true}).click();
    await settings.getByText('已儲存',{exact:true}).waitFor();
    await page.locator('#settings-close').click();
    assert.deepEqual(await acp.locator('option').allTextContents(),['Remote ACP','Delegation ACP','Third']);
    const send=async (prompt,result,approve=false)=>{
      await page.locator('#prompt').fill(prompt);
      await page.locator('#send').click();
      if(approve)await page.locator('#permissions').getByRole('button',{name:'允許一次',exact:true}).click();
      await page.locator('#history').getByText(result,{exact:false}).waitFor();
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    };
    await send('SAVE_MEMORY','Tool result',true);
    const first='ACP_FIRST Wait for explicit dispatch before connecting.';
    const pinned='ACP_PIN Keep the report local unless explicitly requested. '+ '保留'.repeat(1300);
    await send(first,'ACK');
    await send(pinned,'ACK');
    await page.locator('#prompt').fill('/pin');
    await page.locator('#send').click();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    await send('CREATE_ARTIFACT','Tool result',true);
    await send('CREATE_PLAN','PLAN_VERIFIED');
    const beforeUnknown=providerRequests.length;
    await page.locator('#prompt').fill('@Unknown Inspect this fixture');
    await page.locator('#send').click();
    await page.locator('.ui-error').getByText('Unknown ACP server: Unknown',{exact:true}).waitFor();
    assert.equal(providerRequests.length,beforeUnknown);
    assert.deepEqual(delegations,[]);
    await send('@"Delegation ACP" Check evidence','DELEGATED_two');
    await send('@Third Verify independently','DELEGATED_three');
    const summaries=providerRequests.slice(beforeUnknown);
    assert.equal(summaries.length,2);
    for(const [index,request] of summaries.entries()){
      assert.equal(request.model,'fixture-model');
      const messages=JSON.stringify(request.messages);
      assert(messages.includes('Handoff task: '+(index?'Verify independently':'Check evidence')));
      assert(messages.includes(pinned), 'summary '+index+' pinned pairs '+(messages.split('保留').length-1)+' replacement chars '+messages.split('�').length);
      assert(!messages.includes('PRIVATE_FILE_BODY'));
    }
    assert.deepEqual(delegations.map(([server,id])=>[server,id]),[['two','delegate-id'],['three','delegate-id']]);
    for(const [index,[, , blocks]] of delegations.entries()){
      const [,json]=blocks[0].text.split('\n',2);
      const bytes=Buffer.byteLength(blocks[0].text);
      assert(bytes>8192&&bytes<=32768,'unexpected handoff length '+bytes);
      const handoff=JSON.parse(json);
      assert.equal(handoff.task,index?'Verify independently':'Check evidence');
      assert.match(handoff.summary,/Prepared project rules/);
      assert.deepEqual(handoff.verbatimRequests,['SAVE_MEMORY',pinned,index?'@"Delegation ACP" Check evidence':'CREATE_PLAN']);
      assert(handoff.checkpoint.recentToolResults.some(row=>row.artifact?.workspacePath==='handoff.txt'&&row.ok));
      const item=handoff.checkpoint.plan.items[0];
      assert.equal(item.accept,'Check handoff.txt exists');
      assert.equal(item.evidence,'Verified handoff.txt exists');
      assert.equal(item.status,'completed');
      assert(!json.includes('PRIVATE_FILE_BODY'));
    }
    assert(!providerRequests.some(request=>request.tools?.some(tool=>['delegate_acp','list_acp_servers'].includes(tool.function?.name))));
    assert.equal(await acp.inputValue(),'legacy-chat');
    assert.ok(rpcRoutes.some(([name,route])=>name==='one' && route==='direct'));
    assert.ok(rpcRoutes.some(([name,route])=>name==='two' && route==='userscript'));
    assert.ok(rpcRoutes.some(([name,route])=>name==='three' && route==='extension'));
    assert.ok(rpcRoutes.some(([name,route,method])=>name==='three' && route==='extension' && method==='GET'));
    if(native){
      await agentSettings();
      await settings.getByRole('button',{name:'新增伺服器',exact:true}).click();
      await settings.getByLabel('伺服器名稱',{exact:true}).fill('Stock');
      await settings.getByLabel('ACP 端點網址').fill(origin+'/acp/stock');
      await settings.getByRole('textbox',{name:/絕對路徑/}).fill(nativeDir);
      await settings.locator('input').and(settings.getByLabel(/憑證（Bearer/)).fill('synthetic-stock-acp');
      await settings.getByRole('button',{name:'儲存',exact:true}).click();
      await settings.getByText('已儲存',{exact:true}).waitFor();
      await page.keyboard.press('Escape');
      await send('@Stock Confirm the handoff artifact reference','STOCK_EVIDENCE');
      const request=providerRequests.findLast(row=>row.model==='stock-goose-fixture');
      assert(request,'stock Goose sent the handoff to its inference endpoint');
      const input=JSON.stringify(request.messages);
      assert(input.includes(pinned)&&input.includes('handoff.txt')&&input.includes('Confirm the handoff artifact reference'));
      assert(!input.includes('PRIVATE_FILE_BODY'));
      console.log('PASS native Goose ACP received verbatim context and artifact reference');
    }
    await mark('選取兩個 ACP，先測試名稱檢查與重複派工。',3600);
    await page.fill('#prompt','@"Delegation ACP" @Thi');
    await page.locator('.slash-options[aria-label="ACP"]').getByText('Third').click();
    assert.equal(await page.inputValue('#prompt'),'@"Delegation ACP" @"Third" ');
    await mark('從選單選取第二個代理。接著注入不存在的名稱，整批都應停止。',4300);
    const beforeInvalid = delegations.length;
    await page.fill('#prompt','@Third @Missing audit');
    await page.click('#send');
    await page.locator('.ui-error').getByText('Unknown ACP server: Missing',{exact:true}).first().waitFor();
    assert.equal(delegations.length,beforeInvalid);
    for(const task of ['Audit handoff.txt','Compare evidence']){
      const count=delegations.length, calls=providerRequests.length;
      await page.fill('#prompt','@"Delegation ACP" @Third @Third '+task);
      await page.click('#send');
      await page.waitForSelector('#send:enabled');
      assert.deepEqual(delegations.slice(count).map(row=>row[0]),['two','three']);
      assert.equal(providerRequests.length,calls+1);
      const contexts=delegations.slice(count).map(row=>row[2][0].text);
      assert.equal(contexts[0],contexts[1]);
      assert.equal(JSON.parse(contexts[0].split('\n')[1]).task,task);
    }
    await mark('兩輪任務都只送到兩個不同端點。重複標記同一代理只會送出一次。',4500);
    const beforePartial=delegations.length;
    await page.fill('#prompt','@"Delegation ACP" @Third PARTIAL_FAILURE');
    await page.click('#send');
    await page.waitForSelector('#send:enabled');
    assert.deepEqual(delegations.slice(beforePartial).map(row=>row[0]),['two','three']);
    assert.match(await page.innerText('#history'),/ACP · Delegation ACP · Error:[\s\S]*DELEGATED_three/);
    console.log('PASS repeated multi-ACP dispatch, validation, deduplication and partial failure');
    await mark('刻意讓其中一端失敗。另一端成功的結果仍然可用。',4900);
    const previous=delegations.length;
    const attempts=providerRequests.length;
    await page.fill('#prompt','@Third REJECT_SUMMARY');
    await page.click('#send');
    await page.locator('.ui-error:visible').first().waitFor();
    await page.waitForSelector('#send:enabled');
    assert.equal(providerRequests.length,attempts+1);
    assert.equal(delegations.length,previous);
    await page.click('#new-session');await page.click('.session-ordinary');
    await page.waitForFunction(()=>document.querySelector('#history') && !document.querySelector('#history').textContent.includes('DELEGATED_three'));
    await send('@Third Fresh task','DELEGATED_three');
    assert.equal(delegations.length,previous+1);
    assert.equal(providerRequests.length,attempts+1);
    const fresh=JSON.parse(delegations.at(-1)[2][0].text.split('\n',2)[1]);
    assert.equal(fresh.summary,'');
    assert.deepEqual(fresh.verbatimRequests,[]);
    assert.equal(fresh.task,'Fresh task');
    console.log('PASS failed summary stops ACP dispatch, fresh chat makes no model call');
    await page.evaluate(async()=>{
      let dir=await navigator.storage.getDirectory();
      for(const part of ['wasm-agent','workspace','apps','handoff'])
        dir=await dir.getDirectoryHandle(part,{create:true});
      const files={
        'APP.md':'# Review\n~~~actions\n{"inspect":{"acp":"Third"}}\n~~~\n{{include index.html}}',
        'index.html':`<html><body><button>Review</button><output></output><script>
          document.querySelector('button').onclick=async()=>{
            document.querySelector('output').textContent=await wasmAgentApp.run('inspect','Review the acceptance criteria');
          };
        </script></body></html>`,
      };
      for(const [file,text] of Object.entries(files)){
        const writer=await (await dir.getFileHandle(file,{create:true})).createWritable();
        await writer.write(text);
        await writer.close();
      }
    });
    await page.click('#new-session');await page.click('.session-ordinary');
    await page.locator('#empty-state .shelf-open').click();
    await page.click('[data-app="apps/handoff/APP.md"]');
    const handoff=page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    await handoff.locator('button').click();
    const beforeReview=delegations.length;
    await page.locator('.project-review button').last().click();
    await handoff.locator('output').filter({hasText:'DELEGATED_three'}).waitFor();
    assert.equal(delegations.length,beforeReview+1);
    assert.equal(delegations.at(-1)[0],'three');
    await page.click('.app-close');
    console.log('PASS workspace app delegates to named ACP and receives result');
    await mark('工作區應用也能指定 ACP，結果已回到原來的工作階段。',3400);
    if(process.env.CAMPAIGN_FULL)await require('./campaign-operations-e2e.cjs')({page,delegations,mark});
    await page.waitForSelector('#prompt');
    await mark('reload');
    await page.reload();
    await unlock();
    await mark('重開後連回指定的 ACP，連續兩次提交同一份文件片段。',3800);
    await connect();
    await page.getByRole('button',{name:'Session one',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session one');
    await page.fill('#prompt','keep this draft');
    const localCount=providerRequests.length;
    await page.getByRole('button',{name:/^(Files|檔案)$/}).click();
    await page.click('.composer-framework-popover .open-documents');
    await page.setInputFiles('#doc-files',{name:'guide.txt',mimeType:'text/plain',buffer:Buffer.from('ORCHID coolant is blue.')});
    await page.fill('#doc-question','ORCHID');
    await page.click('#doc-search');
    await page.check('#excerpt-0 input');
    for(let i=0;i<2;i++){
      const count=delegations.length;
      await page.click('#doc-send');
      await page.locator('.doc-answer').waitFor();
      assert.equal(delegations.length,count+1);
      assert.match(delegations.at(-1)[2][0].text,/numbered excerpts[\s\S]*ORCHID coolant/);
      assert.equal(providerRequests.length,localCount);
    }
    await page.keyboard.press('Escape');
    console.log('PASS repeated document skills on active ACP without local inference');

    const menu=page.getByRole('button',{name:/^(Files|檔案)$/});
    await mark('另開遠端工作階段，依序執行數據報告與行銷範本。',3000);
    const taskStart=delegations.length;
    await page.click('#new-server-session');
    await page.click('.session-choose');
    await page.click('[data-app="numeric-report"]');
    const reportFrame=page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    await reportFrame.locator('.report-form input[name=task]').fill('Compare loads');
    await reportFrame.locator('.report-form input[name=sample]').fill('Orchid 13 kg');
    await reportFrame.locator('.report-form button[type=submit]').click();
    await page.locator('.app-save').waitFor();
    await page.click('.app-close');
    await menu.click();
    await page.click('.composer-framework-popover .shelf-open');
    await mark('從我的應用啟動行銷範本。每個應用各有獨立的工作階段。',3800);
    await page.click('[data-app="campaign"]');
    const teamFrame=page.frameLocator('.app-window iframe').frameLocator('iframe[data-preview-guest]');
    for(const [key,value] of Object.entries({brief:'Invite IT managers to try document Q&A.',cta:'Request a pilot',budget:'321'}))
      await teamFrame.locator('.team-form [name='+key+']').fill(value);
    await teamFrame.locator('.team-form button[type=submit]').click();
    await teamFrame.locator('.team-open').waitFor({timeout:90000});
    const {stages}=await import('../app/projects/campaign/logic.mjs');
    assert.equal(delegations.length-taskStart,1+stages.length);
    for(const [server,session] of delegations.slice(taskStart)){
      assert.equal(server,'one');
      assert.notEqual(session,'same-id');
    }
    assert.notEqual(delegations[taskStart][1],delegations[taskStart+1][1]);
    assert.equal(new Set(delegations.slice(taskStart+1).map(row=>row[1])).size,1);
    assert.equal(providerRequests.length,localCount);
    await page.click('.app-close');
    assert.equal(await page.inputValue('#prompt'),'keep this draft');
    console.log('PASS ACP report and campaign use separate remote sessions, preserve draft and skip local inference');
    await agentSettings();
    const memory=settings.locator('details').filter({has:page.locator('summary').getByText('記憶',{exact:true})});
    await memory.locator('summary').click();
    await memory.getByRole('textbox',{name:'加密記憶項目',exact:true}).click();
    await memory.getByRole('option',{name:'from-agent',exact:true}).click();
    assert.equal(await memory.getByLabel('記憶內容').inputValue(),'remembered before opening settings');
    await tab('擴充功能').click();
    const mcp=settings.locator('details').filter({has:page.locator('summary').getByText('MCP',{exact:true})});
    await mcp.locator('summary').click();
    await mcp.getByRole('textbox',{name:'Streamable HTTP (JSON)'}).fill(JSON.stringify([{name:'fixture',type:'http',url:origin+'/mcp',connection:'userscript'}]));
    await mcp.getByRole('button',{name:'儲存',exact:true}).click();
    await mcp.getByRole('button',{name:'測試連線',exact:true}).click();
    await mcp.getByText('fixture_status',{exact:true}).waitFor();
    assert.ok(rpcRoutes.some(([name,route])=>name==='mcp' && route==='userscript'));
    const encrypted=await page.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1'));
    assert(!encrypted.includes('test-acp-three'));
    const vault=JSON.parse(encrypted);
    assert(vault.blobs.acp_servers && !vault.blobs.remote_goose && !vault.blobs.acp_delegate);
    assert.deepEqual(errors,[]);
    await mark('確認工作階段互相隔離，原本的對話草稿也保留下來。',4800);
    console.log('PASS ACP direct/extension/userscript routing, streamed delegation, MCP userscript request, session isolation and migration');
  } catch (error) {
    console.error('Remote:',await page?.locator('#remote-sessions').innerText(),rpcRoutes);
    console.error('Visible settings tabs:',await page?.getByRole('tab').allTextContents());
    console.error('Open dialogs:',await page?.locator('dialog[open]').evaluateAll(nodes=>nodes.map(node=>node.id)));
    console.error('App alerts:',await page?.locator('.ui-error').allTextContents());
    console.error('Unlock alerts:',await page?.locator('#auth [role=alert]').allTextContents());
    console.error('Pending approvals:',await page?.locator('#permissions:not([hidden])').allTextContents());
    console.error('Active view:',await page?.locator('main').innerText());
    throw error;
  } finally {
    if(process.env.E2E_VIDEO_DIR)await page?.context().close();
    await browser?.close();
    if(native){
      const exited=new Promise(resolve=>native.once('exit',resolve));
      if(native.exitCode===null&&native.signalCode===null){native.kill('SIGTERM');await exited;}
    }
    if(nativeDir)fs.rmSync(nativeDir,{recursive:true,force:true});
    server.closeAllConnections();
    server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
