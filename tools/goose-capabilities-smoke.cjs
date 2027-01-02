const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');
const assert = require('node:assert/strict');
const http = require('node:http');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

let sent;
const reviewEnabled = process.argv.includes('--probe-memory-review');
const compare=process.argv.includes('--compare-preferences');
const auto = compare || process.argv.includes("--probe-auto");
const probeMemory = auto || reviewEnabled || process.argv.includes('--probe-memory');
const memoryMarker = '低咖啡因_試驗_7142';
let firstRequest;
const delegated=process.argv.includes('--probe-reviewer');
const reviews=[];
let scenario=0, issued=false;
let mcpTools = 0;
let renamed = 'Existing Goose session';
let deleted = false;
let remotePrompt;
let remoteMcp;
let uploaded;
let skill;
let extension=false;
let events;
const cwd = '/home/goose/project';
const mock = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'acp-connection-id, acp-session-id, mcp-session-id');
  if (process.env.DIST && req.url.startsWith('/local/wasm-agent/')) {
    const base = path.resolve(process.env.DIST);
    const file = path.resolve(base,new URL(req.url,'http://localhost').pathname.slice('/local/wasm-agent/'.length) || 'index.html');
    if (!file.startsWith(base+path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    const types = {'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm'};
    res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream');
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'OPTIONS' || req.method === 'DELETE') { res.writeHead(204).end(); return; }
  if (req.method === 'GET' && req.url === '/acp') {
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.write(': connected\n\n');
    events=res;
    return;
  }
  const chunks=[];
  for await (const chunk of req) chunks.push(chunk);
  const raw=Buffer.concat(chunks);
  const json = (obj,status=200) => res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(obj));
  if (req.url.startsWith('/workspace-files?')) {
    const query=new URL(req.url,'http://localhost').searchParams;
    assert.equal(req.headers['x-secret-key'],'fixture-goose-secret');
    assert.equal(query.get('cwd'),cwd);
    uploaded=raw.toString();
    return json({path:cwd+'/'+query.get('path')},201);
  }
  if(req.url==='/mcp'){
    const frame=JSON.parse(raw);
    if(frame.id==null)return res.writeHead(202).end();
    let result;
    if(frame.method==='initialize'){
      res.setHeader('Mcp-Session-Id','mcp-demo');
      result={protocolVersion:'2025-11-25',capabilities:{tools:{},prompts:{}},serverInfo:{name:'fixture',version:'1'}};
    }
    if(frame.method==='tools/list'){
      assert.equal(req.headers['mcp-session-id'],'mcp-demo');
      mcpTools++;
      return res.writeHead(200,{'content-type':'text/event-stream'})
        .end('data: '+JSON.stringify({jsonrpc:'2.0',id:frame.id,result:{tools:[{name:'fixture-tool',inputSchema:{type:'object'}}]}})+'\n\n');
    }
    if(frame.method==='prompts/list')result={prompts:[{name:'fixture-prompt'}]};
    if(frame.method==='prompts/get')result={messages:[{role:'user',content:{type:'text',text:'MCP_CONTEXT '+frame.params.arguments.subject}}]};
    return json({jsonrpc:'2.0',id:frame.id,result});
  }
  if(req.url==='/acp'){
    const {id,method,params}=JSON.parse(raw);
    if(id==null)return res.writeHead(202).end();
    let result={};
    if(method==='initialize'){
      res.setHeader('acp-connection-id','conn');
      result={protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true},promptCapabilities:{image:true,embeddedContext:true},sessionCapabilities:{list:{},delete:{}}},authMethods:[],agentInfo:{name:'goose',version:'fixture'}};
    }
    if(method==='session/list')result={sessions:deleted?[]:[{sessionId:'s1',cwd,title:renamed}]};
    if(method==='session/load')remoteMcp=params.mcpServers;
    if(method==='session/prompt'){
      remotePrompt=params.prompt;
      events?.write('data: '+JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'tool_call',toolCallId:'tool1',title:'fixture tool',status:'completed'}}})+'\n\n');
      if(params.prompt.some(block=>block.text==='REMOTE_PENDING_TEST'))await new Promise(resolve=>setTimeout(resolve,1500));
      events?.write('data: '+JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Fixture remote reply'}}}})+'\n\n');
      result={stopReason:'end_turn'};
    }
    if(method==='_goose/unstable/session/rename')renamed=params.title;
    if(method==='session/delete')deleted=true;
    if(method==='_goose/unstable/sources/list')result={sources:params.type==='builtinSkill'?[{name:'builtin-test',path:'builtin://skills/builtin-test',description:'Built in',content:'Built-in skill',global:true,writable:false}]:skill?[skill]:[]};
    if(method==='_goose/unstable/slash-commands/list')result={availableCommands:[{name:'remote-test',description:'Remote command'}]};
    if(method==='_goose/unstable/sources/create'){
      assert.deepEqual(params.target,{scope:'projectDir',projectDir:cwd});
      skill={...params,path:cwd+'/.agents/skills/'+params.name,global:false,writable:true};
      result={source:skill};
    }
    if(method==='_goose/unstable/session/extensions/list')result={extensions:extension?[{extensionKey:'fixture-ext',extension:{type:'builtin',name:'fixture-ext'}}]:[]};
    if(method==='_goose/unstable/config/extensions/list')result={extensions:[{configKey:'fixture-ext',extension:{type:'builtin',name:'fixture-ext'}}]};
    if(method==='_goose/unstable/session/extensions/add')extension=true;
    if(method==='_goose/unstable/session/extensions/remove')extension=false;
    if(method==='_goose/unstable/recipes/list')result={recipes:[]};
    if(method==='_goose/unstable/recipes/parse')result={recipe:{title:'Remote example'}};
    if(method==='_goose/unstable/recipes/scan')result={has_security_warnings:false};
    if(method==='_goose/unstable/recipes/save')result={id:'recipe1'};
    return json({jsonrpc:'2.0',id,result});
  }
  sent=JSON.parse(raw);
  if(process.argv.includes('--probe-js') && sent.messages.at(-1).role==='user' && JSON.stringify(sent.messages.at(-1).content).includes('JS_ON')){
    const delta={role:'assistant',tool_calls:[{index:0,id:'js-add',type:'function',function:{
      name:'run_javascript',arguments:JSON.stringify({code:'return input.a+input.b',input:{a:19,b:23}})
    }}]};
    const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    return res.end(chunk(delta,null)+chunk({},'tool_calls')+'data: [DONE]\n\n');
  }
  if(delegated) {
    const respond=(delta,reason='stop')=>{
      const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n';
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end(chunk({role:'assistant',...delta},null)+chunk({},reason)+'data: [DONE]\n\n');
    };
    if(sent.messages.some(m=>m.role==='system' && JSON.stringify(m).includes('REVIEW_ACTION_V1'))){
      reviews.push(sent);
      return respond({content:['ALLOW_REQUESTED','DENY_UNRELATED','invalid',null,null,'DENY_RISK'][scenario]});
    }
    if(!issued){
      issued=true;
      const name=scenario===3?'remember':'write_file';
      const args=scenario===3 ? {key:'tea',content:'green'}
        : scenario===4 ? {path:'review0.txt',content:'replacement'}
        : {path:'review'+scenario+'.txt',content:'sample'};
      return respond({tool_calls:[{index:0,id:'call-review-'+scenario,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
    }
    return respond({content:'REVIEW_FINISHED_'+scenario});
  }
  if (probeMemory && !firstRequest) {
    firstRequest = sent;
    const name = sent.tools?.find(t => t.function?.name.endsWith('retrieve'))?.function.name;
    if (name && !compare) {
      const delta = {role:'assistant',tool_calls:[{index:0,id:'lookup',type:'function',
        function:{name,arguments:JSON.stringify({query:'咖啡'})}}]};
      const chunk = (delta,finish_reason) => 'data: '+JSON.stringify({
        id:'local',object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]
      })+'\n\n';
      res.writeHead(200,{'content-type':'text/event-stream'});
      return res.end(chunk(delta,null)+chunk({},'tool_calls')+'data: [DONE]\n\n');
    }
  }
  if(JSON.stringify(sent).includes('LOCAL_PENDING_TEST'))await new Promise(resolve=>setTimeout(resolve,1500));
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'LOCAL_OK'},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({id:'local',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
});

(async () => {
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+mock.address().port;
  const fixture=JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',origin+'/v1'],{cwd:path.resolve(__dirname,'..'),encoding:'utf8'}));
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
  try {
    const ctx=await browser.newContext({locale:'zh-TW',viewport:{width:1280,height:900}});
    await ctx.addInitScript(v=>{
      if (window !== window.top) return;
      const key='wasm-agent/vault/v1';
      if(!localStorage.getItem(key))localStorage.setItem(key,v);
    },fixture.vault);
    const page=await ctx.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto((process.env.REACT_UI_ORIGIN||(process.env.DIST ? origin+'/local/wasm-agent/' : null)||'http://127.0.0.1:18881/local/wasm-agent/')+'?ui=html');
    await page.waitForSelector('html[data-client-ready=true]');
    await page.locator('#language-auth').selectOption('en');
    await page.getByText('Unlock an existing vault or create an encrypted vault. Only one interface can use a vault at a time.').waitFor();
    await page.locator('#language-auth').selectOption('zh-Hant');
    await page.locator('#key').evaluate((input,key)=>{input.value=key;},fixture.recovery);
    await page.locator('#recovery').click();
    await page.locator('#prompt').waitFor({state:'visible'});
    assert.equal(await page.locator('header').getByText('文字介面 · ACP').count(),0);
    assert.equal(await page.locator('#status').count(),0);
    assert.equal(await page.locator('#session-sidebar #settings-toggle').count(),1);
    if(process.argv.includes('--probe-js')){
      for(const [i,enabled] of [false,true,false].entries()){
        if(i){
          await page.locator('#settings-toggle').click();
          await page.getByRole('tab',{name:'擴充功能',exact:true}).click();
          await page.locator('label[for="allow-run-javascript"]').filter({hasText:'run_javascript'}).click();
          await page.locator('#settings-close').click();
        }
        await page.locator('#prompt').fill(enabled?'JS_ON':'JS_OFF_'+i);
        await page.locator('#send').click();
        await page.locator('#history').getByText('LOCAL_OK',{exact:true}).nth(i).waitFor();
        assert.equal(sent.tools.some(t=>t.function.name==='run_javascript'),enabled);
        if(enabled){
          assert.equal(sent.messages.at(-1).role,'tool');
          assert.match(JSON.stringify(sent.messages.at(-1).content),/42/);
        }
      }
      assert.deepEqual(errors,[]);
      console.log('PASS same session tool catalogue off/on/off and model receives sandbox result 42');
      return;
    }
    if(delegated){
      await page.locator('#mode').selectOption('review');
      await page.waitForFunction(()=>document.querySelector('#mode').value==='review' && !document.querySelector('#mode').disabled);
      const messages=['Create review0.txt containing sample','What time is it?','Save a note','Remember tea',
        'Replace review0.txt','Create review5.txt containing sample'];
      for(scenario=0;scenario<messages.length;scenario++){
        issued=false;
        await page.locator('#prompt').fill(messages[scenario]);
        await page.locator('#send').click();
        if([2,3,4].includes(scenario))await page.locator('#permissions button[data-kind="reject_once"]').click({timeout:12000});
        await page.locator('#history').getByText('REVIEW_FINISHED_'+scenario,{exact:true}).waitFor({timeout:16000});
        console.log('review flow',scenario,'review count',reviews.length);
      }
      assert.equal(reviews.length,4);
      for(const [i,req] of reviews.entries()){
        assert(!req.tools?.length);
        assert.equal(req.messages.filter(m=>m.role==='user').length,1);
        assert(JSON.stringify(req).includes(messages[[0,1,2,5][i]]));
        assert(!JSON.stringify(req).includes('REVIEW_FINISHED_'));
      }
      const written=await page.evaluate(async()=>{
        let d=await navigator.storage.getDirectory();
        for(const part of ['wasm-agent','workspace'])d=await d.getDirectoryHandle(part);
        return Promise.all([0,1,2,5].map(async i=>{
          const f=await d.getFileHandle('review'+i+'.txt').catch(()=>null);
          return f?(await f.getFile()).text():null;
        }));
      });
      assert.deepEqual(written,['sample',null,null,null]);
      await page.locator('#settings-toggle').click();
      await page.getByRole('tab',{name:'對話',exact:true}).click();
      await page.getByText('查看最近代審紀錄',{exact:true}).click();
      await page.getByText(/write_file · 代為核准一次/).waitFor();
      await page.getByText(/write_file · 拒絕 · 與要求無關/).waitFor();
      await page.getByText(/write_file · 拒絕 · 操作有風險/).waitFor();
      assert.deepEqual(errors,[]);
      console.log('PASS isolated approval, refusal, malformed fallback, mandatory consent and OPFS verification');
      return;
    }
    await page.locator('#settings-toggle').click();
    const panel=page.locator('#settings');
    const tab=name=>panel.getByRole('tab',{name,exact:true});
    const button=name=>panel.getByRole('button',{name,exact:true});
    const textbox=name=>panel.getByRole('textbox',{name,exact:true});
    const block=name=>panel.locator('details').filter({has:page.locator('summary').getByText(name,{exact:true})});
    const open=async (section,name)=>{await tab(section).click();if(!await block(name).evaluate(el=>el.open))await block(name).locator('summary').click();};
    const save=async(scope)=>{
      await scope.getByRole('button',{name:'儲存',exact:true}).click();
      await scope.getByText('已儲存',{exact:true}).waitFor();
    };
    await open('提示詞','技能');
    await textbox('工作區相對路徑').fill('.agents/skills/reviewer/SKILL.md');
    await button('開啟').click();
    await textbox('設定內容').fill('---\nname: reviewer\ndescription: review\n---\nDYNAMIC_WORKSPACE_SKILL');
    await save(block('技能'));
    await open('代理','記憶');
    await textbox('記憶名稱').fill(probeMemory ? '咖啡偏好' : 'favorite');
    await textbox('記憶內容').fill(probeMemory ? memoryMarker : 'taipei');
    await save(block('記憶'));
    if (probeMemory) {
      if(auto){
        await block('記憶').getByText('自動使用此已確認偏好',{exact:true}).click();
        await block('記憶').locator('input[type=checkbox]:checked:not(:disabled)').waitFor({state:'attached'});
      }
      if(compare){
        await page.locator('#settings-close').click();
        const cases=[
          ['下午喝什麼咖啡？',true],['幫我選杯咖啡',true],['咖啡',true],['咖啡要怎麼點？',true],
          ['推薦我喜歡的咖啡豆',true],['照我的咖啡偏好推薦',true],
          ['請介紹台北捷運',false],['我有什麼音樂偏好？',false],['依旅遊偏好安排行程',false],
          ['請不要使用我的偏好，推薦咖啡',false],['這次不要參考記憶，咖啡怎麼點？',false],
          ['不用我的偏好，列出咖啡種類',false],['設定偏好語言',false],['咖啡偏好先忽略，改喝茶',false]
        ];
        const results=[];
        for(const [query,expected] of cases){
          const count=await page.locator('#local-session-items .session-row').count();
          await page.locator('#new-session').click();await page.click('.session-ordinary');
          await page.waitForFunction(n=>document.querySelectorAll('#local-session-items .session-row').length>n,count);
          firstRequest=null;
          await page.locator('#prompt').fill(query);
          await page.locator('#send').click();
          await page.locator('#history').getByText('LOCAL_OK',{exact:true}).waitFor();
          assert(firstRequest && JSON.stringify(firstRequest.messages).includes(query));
          results.push({query,expected,actual:JSON.stringify(firstRequest.messages).includes(memoryMarker)});
        }
        assert.deepEqual(errors,[]);
        console.log('AB '+JSON.stringify(results));
        return;
      }
      if (reviewEnabled) {
        await block('記憶').getByText('審核長期更新',{exact:true}).click();
        await block('記憶').locator('input[type=checkbox]:checked:not(:disabled)').waitFor({state:'attached'});
      }
      await page.locator('#settings-close').click();
      await page.locator('#new-session').click();await page.click('.session-ordinary');
      await page.waitForFunction(()=>document.querySelectorAll('#local-session-items .session-row').length>=2);
      await page.locator('#prompt').fill('下午想喝咖啡，依我的喜好推薦一杯。');
      await page.locator('#send').click();
      await page.locator('#history').getByText('LOCAL_OK',{exact:true}).waitFor();
      assert.deepEqual(errors,[]);
      const names = firstRequest.tools.map(t=>t.function.name);
      const result = {
        reviewEnabled,
        markerInInitialRequest: JSON.stringify(firstRequest).includes(memoryMarker),
        proposalAvailable: names.some(n=>n.endsWith('propose_memory')),
        directRememberAvailable: names.some(n=>n.endsWith('remember')),
        markerInToolResult: sent.messages.some(m=>m.role==='tool' && JSON.stringify(m).includes(memoryMarker))
      };
      console.log(JSON.stringify(result));
      assert.equal(result.markerInInitialRequest,auto);
      assert.equal(result.proposalAvailable,reviewEnabled);
      assert.ok(result.markerInToolResult,'Explicit retrieval must return the saved preference');
      if(auto){
        const ask=async(text,expected)=>{
          const count=await page.locator('#local-session-items .session-row').count();
          await page.locator('#new-session').click();await page.click('.session-ordinary');
          await page.waitForFunction(n=>document.querySelectorAll('#local-session-items .session-row').length>n,count);
          await page.locator('#prompt').fill(text);
          await page.locator('#send').click();
          await page.locator('#history').getByText('LOCAL_OK',{exact:true}).waitFor();
          assert.equal(JSON.stringify(sent).includes(memoryMarker),false);
          assert.equal(JSON.stringify(sent).includes('DECAF_2'),expected,'preference isolation for '+sent.model);
        };
        await ask('請介紹台北捷運',false);
        await ask('不要使用記憶，咖啡有哪些種類？',false);
        assert(!sent.tools?.some(t=>/retrieve$|chatrecall$/.test(t.function.name)));
        await page.locator('#settings-toggle').click();
        await open('代理','記憶');
        await textbox('記憶名稱').fill('咖啡偏好');
        await textbox('記憶內容').fill('DECAF_2');
        await save(block('記憶'));
        const toggle=block('記憶').getByText('自動使用此已確認偏好',{exact:true});
        await toggle.click();
        await block('記憶').locator('input[type=checkbox]:checked:not(:disabled)').waitFor({state:'attached'});
        await page.locator('#settings-close').click();
        await ask('下午喝什麼咖啡？',true);
        await page.locator('#settings-toggle').click();
        await open('代理','記憶');
        await block('記憶').getByText(/本次參考的偏好.*咖啡偏好/).waitFor();
        const switchAndUnlock=async button=>{
          // The old document briefly shows the locked UI while the client closes.
          await Promise.all([page.waitForEvent('domcontentloaded'),button.click()]);
          await page.waitForSelector('html[data-client-ready=true]');
          await page.locator('#key').fill(fixture.recovery);
          await page.locator('#recovery').click();
          await page.locator('#prompt').waitFor({state:'visible'});
        };
        await tab('模型').click();
        await page.locator('#add-provider').click();
        await page.locator('#provider-name').fill('Other provider');
        await page.locator('#provider-url').fill(origin+'/other/v1');
        await page.locator('#provider-model').fill('other-provider-model');
        await page.locator('#provider-secret').fill('test-token');
        await switchAndUnlock(page.locator('#provider-form button[type=submit]'));
        await ask('下午喝什麼咖啡？',false);
        assert.equal(sent.model,'other-provider-model');
        await page.locator('#settings-toggle').click();
        await tab('模型').click();
        await switchAndUnlock(page.locator('#settings-models').getByRole('button',{name:'使用',exact:true}).first());
        await ask('下午喝什麼咖啡？',true);
        await page.locator('#settings-toggle').click();
        await open('代理','記憶');
        await block('記憶').getByRole('textbox',{name:'加密記憶項目',exact:true}).click();
        await page.getByRole('option',{name:'咖啡偏好',exact:true}).click();
        await toggle.click();
        await block('記憶').locator('input[type=checkbox]:checked').waitFor({state:'detached'});
        await page.locator('#settings-close').click();
        await ask('下午喝什麼咖啡？',false);
        console.log('PASS unrelated query, corrected preference, provider isolation, return and revoked consent in fresh chats');
      }
      return;
    }
    await open('擴充功能','MCP');
    const enableJS=panel.locator('label[for="allow-run-javascript"]').filter({hasText:'run_javascript'});
    const execute=()=>page.evaluate(()=>wasmAgentRunJavaScript(JSON.stringify({
      code:'return input.a+input.b',input:{a:19,b:23}
    }),new AbortController().signal));
    await assert.rejects(execute(),/JS_DISABLED/);
    await enableJS.click();
    assert.equal(await execute(),'42');
    await enableJS.click();
    await assert.rejects(execute(),/JS_DISABLED/);
    await textbox('Streamable HTTP (JSON)').fill(JSON.stringify([{name:'fixture',url:origin+'/mcp'}]));
    await save(block('MCP'));
    assert.equal(await textbox('測試已儲存的 MCP 伺服器').inputValue(),'fixture');
    await button('測試連線').click();
    await panel.getByText('fixture-tool',{exact:true}).waitFor();
    assert.equal(mcpTools,1);
    await page.locator('#settings-close').click();
    const prompt=page.locator('#prompt');
    await prompt.fill('LOCAL_PENDING_TEST');
    await page.locator('#send').click();
    await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).waitFor({timeout:1000});
    assert.equal(await page.locator('#history').getByText('LOCAL_OK',{exact:true}).count(),0);
    await page.locator('#history').getByText('LOCAL_OK',{exact:true}).waitFor();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).count(),1);
    await prompt.fill('/ski');
    await page.getByRole('button',{name:'/skills',exact:true}).waitFor();
    await prompt.fill('/help');
    await page.locator('#send').click();
    await page.getByRole('button',{name:'/clear',exact:true}).waitFor();
    assert.equal(await prompt.inputValue(),'/');
    await prompt.fill('/skill reviewer');
    await page.locator('#send').click();
    await page.waitForFunction(()=>document.querySelector('#history').innerText.split('LOCAL_OK').length>=3);
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.match(JSON.stringify(sent),/DYNAMIC_WORKSPACE_SKILL/);
    await prompt.fill('/prompt fixture/fixture-prompt subject=taipei');
    await page.locator('#send').click();
    await page.waitForFunction(()=>document.querySelector('#history').innerText.split('LOCAL_OK').length>=4);
    assert.match(JSON.stringify(sent),/MCP_CONTEXT taipei/);
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    await page.locator('#new-session').click();await page.click('.session-ordinary');
    await page.waitForFunction(()=>document.querySelectorAll('#local-session-items .session-row').length>=2);
    await page.getByRole('button',{name:'搜尋本機對話',exact:true}).click();
    const searchDialog=page.getByRole('dialog',{name:'搜尋本機對話'});
    const searchInput=searchDialog.getByLabel('搜尋本機對話');
    await searchInput.pressSequentially('LOCAL_PENDING_TEST');
    assert.equal(await searchInput.inputValue(),'LOCAL_PENDING_TEST');
    await searchInput.press('Backspace');
    await searchInput.pressSequentially('T');
    await searchDialog.getByRole('button',{name:'搜尋',exact:true}).click();
    await searchDialog.getByRole('button',{name:/LOCAL_PENDING_TEST/}).first().click();
    await page.locator('#history').getByText('LOCAL_PENDING_TEST',{exact:true}).waitFor();
    await page.waitForFunction(()=>{const e=[...document.querySelectorAll('#history article')].find(e=>e.textContent.includes('LOCAL_PENDING_TEST'));const sc=document.querySelector('.conversation-scroll');return e&&e.getBoundingClientRect().top>=sc.getBoundingClientRect().top&&e.getBoundingClientRect().top<sc.getBoundingClientRect().bottom;});
    await page.locator('#settings-toggle').click();
    await tab('代理').click();
    await panel.getByLabel('伺服器名稱').fill('Goose fixture');
    await panel.getByLabel('ACP 端點網址').fill(origin+'/acp');
    await panel.getByLabel(/憑證（Bearer/).fill('fixture-goose-secret');
    await save(panel);
    await open('流程配方','Recipe');
    await tab('ACP · Goose fixture').click();
    await textbox('YAML / JSON').fill('title: Remote example\ndescription: test');
    await save(block('Recipe'));
    await open('擴充功能','MCP');
    await tab('ACP · Goose fixture').click();
    await textbox('HTTP MCP (JSON)').fill(JSON.stringify([{name:'remote',url:origin+'/mcp'}]));
    await save(block('MCP'));
    await open('代理','ACP 工作區檔案');
    await textbox('遠端檔案服務路徑').fill('/workspace-files');
    await save(block('ACP 工作區檔案'));
    await page.locator('#settings-close').click();
    await page.getByRole('button',{name:renamed,exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#backend-status').innerText.startsWith('Goose fixture · '));
    await prompt.fill('REMOTE_PENDING_TEST');
    await page.locator('#send').click();
    await page.locator('#history').getByText('REMOTE_PENDING_TEST',{exact:true}).waitFor({timeout:1000});
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await page.locator('#history').getByText('REMOTE_PENDING_TEST',{exact:true}).count(),1);
    await prompt.fill('/');
    await page.getByRole('button',{name:'/remote-test',exact:true}).waitFor();
    await prompt.fill('');
    assert.deepEqual(remoteMcp,[{type:'http',name:'remote',url:origin+'/mcp',headers:[]}]);
    await page.locator('#settings-toggle').click();
    await open('提示詞','技能');
    await tab('ACP · Goose fixture').click();
    await panel.getByRole('textbox',{name:'遠端技能'}).click();
    await page.getByRole('option',{name:'builtin-test · Global'}).click();
    await textbox('技能內容').waitFor();
    assert.equal(await textbox('技能內容').inputValue(),'Built-in skill');
    await button('新增技能').click();
    await textbox('技能名稱').fill('remote-review');
    await textbox('技能說明').fill('Remote review');
    await textbox('技能內容').fill('Review important claims.');
    await save(block('技能'));
    assert.equal(skill.name,'remote-review');
    await open('擴充功能','擴充套件');
    await tab('ACP · Goose fixture').click();
    await button('載入原生擴充清單').click();
    await textbox('伺服器已設定的擴充功能').click();
    await page.getByRole('option',{name:'fixture-ext',exact:true}).click();
    await button('加入此對話').click();
    await button('從對話移除').click();
    await button('從對話移除').waitFor({state:'hidden'});
    assert.equal(extension,false);
    await page.locator('#settings-close').click();
    const add=page.getByRole('button',{name:'檔案',exact:true});
    await add.click();
    await page.getByText('附加到遠端訊息',{exact:true}).locator('input').setInputFiles({name:'notes.md',mimeType:'text/markdown',buffer:Buffer.from('Embedded context')});
    await page.getByRole('button',{name:'notes.md · 移除'}).waitFor();
    await prompt.fill('Read notes');
    await page.locator('#send').click();
    await page.getByRole('button',{name:'notes.md · 移除'}).waitFor({state:'hidden'});
    const activity=page.locator('#history article[data-user=false] .turn-activity').filter({hasText:'fixture tool'}).last();
    await activity.waitFor();
    assert.equal(await activity.evaluate(el=>el.parentElement.matches('article[data-user=false]')),true);
    assert.equal(await activity.evaluate(el=>el.open),false);
    await activity.locator('summary').first().click();
    await activity.getByText(/fixture tool/).waitFor();
    assert.equal(await page.locator('#activity').count(),0);
    for (const viewport of [{width:1280,height:900},{width:390,height:700}]) {
      await page.setViewportSize(viewport);
      await page.evaluate(()=>{
        const filler=document.createElement('div');
        filler.style.height='1800px';
        filler.dataset.testFiller='true';
        document.querySelector('#history').prepend(filler);
      });
      const dock=page.locator('.composer-dock'), input=page.locator('#prompt');
      await page.waitForFunction(()=>parseFloat(getComputedStyle(document.querySelector('.conversation-scroll')).paddingBottom)>=document.querySelector('.composer-dock').offsetHeight);
      const geometry=await page.evaluate(()=>{
        const main=document.querySelector('main'), scroll=document.querySelector('.conversation-scroll'), dock=document.querySelector('.composer-dock');
        return {main:main.getBoundingClientRect().bottom, scroll:scroll.getBoundingClientRect().bottom,
          dockTop:dock.getBoundingClientRect().top, padding:parseFloat(getComputedStyle(scroll).paddingBottom),
          dockHeight:dock.offsetHeight, background:getComputedStyle(document.querySelector('.composer')).backgroundColor};
      });
      assert(Math.abs(geometry.main-geometry.scroll)<2 && geometry.dockTop<geometry.scroll,'composer overlays full-height conversation');
      assert(geometry.padding>=geometry.dockHeight,'scroll space clears the floating composer');
      assert.match(geometry.background,/rgba\(/,'composer background is translucent');
      const before=await input.boundingBox();
      await page.locator('.conversation-scroll').evaluate(el=>{el.scrollTop=0;});
      const atTop=await input.boundingBox();
      await page.locator('.conversation-scroll').evaluate(el=>{el.scrollTop=el.scrollHeight;});
      const atBottom=await input.boundingBox();
      assert(before && atTop && atBottom && Math.abs(atTop.y-atBottom.y)<2,'composer stays in place while transcript scrolls');
      assert(atTop.y>=0 && atTop.y+atTop.height<=viewport.height,'composer remains visible');
      assert((await dock.boundingBox()).y>=0,'expanded activity does not hide composer');
      await page.locator('[data-test-filler]').evaluate(el=>el.remove());
    }
    await page.setViewportSize({width:1280,height:900});
    assert.equal(remotePrompt[1].resource.text,'Embedded context');
    if(!await page.getByText('上傳檔案至遠端工作區',{exact:true}).isVisible())await add.click();
    await page.getByText('上傳檔案至遠端工作區',{exact:true}).locator('input').setInputFiles({name:'raw.bin',mimeType:'application/octet-stream',buffer:Buffer.from('binary upload')});
    await page.waitForFunction(p=>document.querySelector('#prompt').value.includes(p),cwd+'/uploads/raw.bin');
    assert.equal(uploaded,'binary upload');
    await page.locator('#remote-session-items summary').click();
    page.once('dialog',dialog=>dialog.accept('Renamed'));
    await page.locator('#remote-session-items').getByRole('button',{name:'重新命名'}).click();
    await page.getByRole('button',{name:'Renamed',exact:true}).waitFor();
    assert.equal(renamed,'Renamed');
    await page.locator('#remote-session-items summary').click();
    page.once('dialog',dialog=>dialog.accept());
    await page.locator('#remote-session-items').getByRole('button',{name:'刪除'}).click();
    await page.getByRole('button',{name:'Renamed',exact:true}).waitFor({state:'hidden'});
    assert.equal(deleted,true);
    assert.deepEqual(errors,[]);
    console.log('PASS workspace skills, memory, slash, HTTP MCP, remote recipes, attachments, uploads, and sessions');
  } finally {
    await browser.close();
    mock.closeAllConnections();
    mock.close();
  }
})().catch(error=>{console.error(error);process.exit(1);});
