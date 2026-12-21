// Build with (cd app && trunk build --public-url ./). Run again with ACP_MATRIX=1
// for the six named mock routes. Set ACP_SCHEMA=1 to validate both runs.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_PACKAGE || 'playwright');

const dist = path.resolve(process.env.DIST || 'app/dist');
const base = '/local/wasm-agent/';
const types = {'.html':'text/html','.js':'text/javascript','.json':'application/json','.css':'text/css','.wasm':'application/wasm'};
// ACP_SCHEMA=1 checks the wire format against @agentclientprotocol/sdk 2.15 + ajv 8.
const schemas = process.env.ACP_SCHEMA ? new (require('ajv/dist/2020'))({strict:false,validateFormats:false})
  .addSchema(require('@agentclientprotocol/sdk/schema/v1/schema.json'),'acp') : null;
function validate(name,value) {
  if (schemas) assert.ok(schemas.validate('acp#/$defs/'+name,value),name+' '+schemas.errorsText());
}
const webkit = !!process.env.WEBKIT_BROWSER;
const ipad = process.env.IPAD==='1';
const matrix = process.env.ACP_MATRIX==='1';
const agents = ['Codex','Claude Code','Gemini CLI','OpenCode','Copilot','Goose'];
const loads = [];
const delegations = [];
const rpcRoutes = [];
const server = http.createServer(async (req,res) => {
  if(res.headersSent)return;
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
  res.setHeader('Cross-Origin-Opener-Policy','same-origin');
  const pathname = new URL(req.url,'http://localhost').pathname;
  if (pathname.startsWith(base)) {
    const file = path.resolve(dist,pathname.slice(base.length) || 'index.html');
    if (!file.startsWith(dist+path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.setHeader('Content-Type',types[path.extname(file)] || 'application/octet-stream');
    if(webkit&&file===path.join(dist,'index.html'))return res.end(fs.readFileSync(file,'utf8').replace('</head>','<script src="/test.js"></script></head>'));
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
  for await (const chunk of req) body += chunk;
  if (pathname === '/v1/chat/completions') {
    const request = JSON.parse(body);
    const last = request.messages.at(-1);
    const input = String(last.content).split('\n').find(line=>/^(LIST_ACP$|SAVE_MEMORY$|DELEGATE )/.test(line));
    const call = (tool,args)=>({tool_calls:[{
      index:0,id:tool+'-smoke',type:'function',function:{name:tool,arguments:JSON.stringify(args)},
    }]});
    let delta;
    const mention=request.messages.findLast(m=>m.role==='user')?.content?.toString().split('\n').find(line=>line.startsWith('@"'));
    if (mention && last.role==='user') {
      assert.match(JSON.stringify(request.messages),/ACP mention rules/);
      delta=call('load_skill',{name:'delegation'});
    } else if (mention && last.role==='tool' && last.content.includes('ACP mentions')) {
      assert.match(last.content,/verbatim/);
      const [,server]=mention.match(/^@"([^"]+)" (.+)$/);
      delta=call('delegate_acp',{server,summary:'Relevant context from local chat',references:server==='Delegation ACP'?['LIST_ACP']:[]});
    } else if (last.role === 'tool') delta={content:'Tool result '+last.content};
    else if (input === 'SAVE_MEMORY') delta=call('remember',{key:'from-agent',content:'remembered before opening settings'});
    else if (input === 'LIST_ACP') delta=call('list_acp_servers',{});
    else if (input?.startsWith('DELEGATE ')) {
      assert.ok(!request.tools.some(tool=>tool.function.name==='delegate_acp'));
      delta={content:'No ACP route available'};
    }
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
  const schema = {initialize:'Initialize','session/new':'NewSession','session/prompt':'Prompt',
    'session/list':'ListSessions','session/load':'LoadSession'}[method];
  if(schema) validate(schema+'Request',params);
  const answer = result => {
    if(schema) validate(schema+'Response',result);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({jsonrpc:'2.0',id,result}));
  };
  if (method === 'initialize') {
    if (serverName==='three') res.setHeader('Acp-Connection-Id','fixture-connection');
    return answer({
      protocolVersion:1,agentInfo:{name:agents[serverName] || 'test-acp',version:'1'},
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
    return answer({sessionId:'delegate-id'});
  }
  if (method === 'session/prompt') {
    delegations.push([serverName,params.sessionId,params.prompt]);
    res.setHeader('Content-Type','text/event-stream');
    const sse = frame=>{
      if(frame.method)validate('SessionNotification',frame.params);
      else validate('PromptResponse',frame.result);
      res.write('data: '+JSON.stringify({jsonrpc:'2.0',...frame})+'\n\n');
    };
    sse({method:'session/update',params:{sessionId:params.sessionId,update:{
      sessionUpdate:'agent_message_chunk',content:{type:'text',text:'DELEGATED_'+serverName},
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
    const fixture=JSON.parse(execFileSync('cargo',['run','--quiet','--offline','-p','broker','--example','ui_fixture','--',
      origin+'/v1','fixture-model',...(webkit?['--mock-acp=Codex','--userscript']:[matrix?'--mock-acp='+agents.join(','):'--legacy-acp'])],{encoding:'utf8'}));
    const userscript=fs.readFileSync('userscript/wasm-agent.user.js','utf8');
    const mockManager = ipad => {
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
            status:response.status, [ipad?"responseURL":"finalUrl"]:response.url, responseText:'',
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
      if(ipad){
        const get=window.GM_getValue;
        window.GM={info:{scriptHandler:'Userscripts'},getValue:async name=>get(name),xmlHttpRequest:window.GM_xmlhttpRequest};
        delete window.GM_getValue;
        delete window.GM_xmlhttpRequest;
      }
    };
    if(webkit){
      await require('./tests/webkit-app.cjs')(server,origin+base,fixture,mockManager,userscript);
      assert.ok(rpcRoutes.some(([name,route])=>name==='0'&&route==='userscript'));
      console.log('PASS WebKit unlock, Userscripts ACP list/load and streamed reply');
      return;
    }
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE,args:['--no-sandbox']});
    page=await browser.newPage({viewport:ipad?{width:1024,height:768}:{width:1280,height:900},isMobile:ipad,hasTouch:ipad,serviceWorkers:'block'});
    page.setDefaultTimeout(10000);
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
    await page.addInitScript({content:`(${mockManager})(${ipad});\n${userscript}`});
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
    const activate=locator=>ipad?locator.tap():locator.click();
    async function submit(result, approve = false) {
      const replies = page.locator('#history article[data-user=false] > div p').filter({hasText:result});
      const previous = await replies.count();
      await activate(page.locator('#send'));
      if (approve) {
        await activate(page.locator('#permissions').getByRole('button',{name:'允許一次',exact:true}));
      }
      await replies.nth(previous).waitFor();
      await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    }
    async function send(prompt, result, approve) {
      await page.fill('#prompt',prompt);
      await submit(result,approve);
    }
    if (matrix) {
      await page.getByRole('button',{name:'Session 0',exact:true}).waitFor();
      assert.deepEqual(await acp.locator('option').allTextContents(),agents);
      for (const [i,name] of agents.entries()) {
        await page.fill('#prompt','@');
        await activate(page.getByRole('button',{name:'@'+name,exact:true}));
        const task='檢查 '+name+' 的範例\n    x = 42  ';
        await page.keyboard.insertText(task);
        await submit('DELEGATED_'+i,true);
        assert.deepEqual(delegations[i].slice(0,2),[String(i),'delegate-id']);
        const outbound=delegations[i][2][0].text;
        if (i===0) assert.equal(outbound,task);
        else {
          assert.ok(outbound.includes('Relevant context from local chat'));
          assert.ok(outbound.includes('DELEGATED_'+(i-1)));
          assert.ok(outbound.endsWith('Current request\n'+task));
        }
        assert.equal(await acp.inputValue(),'mock-0');
        assert.match(await page.textContent('#backend-status'),/^Local/);
      }
      assert.equal(delegations.length,agents.length);
      await page.click('#new-server-session');
      await page.waitForFunction(()=>document.querySelector('#backend-status').textContent.startsWith('Codex') && !document.querySelector('#send').disabled);
      await page.fill('#prompt','@');
      assert.equal(await page.locator('.slash-options button').count(),0);
      await page.fill('#prompt','');
      await page.click('#new-session');
      await page.waitForFunction(()=>document.querySelector('#backend-status').textContent.startsWith('Local') && !document.querySelector('#send').disabled);
      assert.deepEqual(errors,[]);
      console.log('PASS local @ selection and ACP delegation to six mock endpoints');
      return;
    }
    await page.getByRole('button',{name:'Session one',exact:true}).waitFor();
    assert.deepEqual(await acp.locator('option').allTextContents(),['Remote ACP','Delegation ACP']);
    await page.getByRole('button',{name:'Session one',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session one');
    await acp.selectOption({label:'Delegation ACP'});
    await page.getByRole('button',{name:'Session two',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Session one',exact:true}).count(),0);
    await page.getByRole('button',{name:'Session two',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session two');
    await page.fill('#prompt','@');
    assert.equal(await page.locator('.slash-options button').count(),0);
    await page.fill('#prompt','');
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
    await settings.getByRole('textbox',{name:'ACP 伺服器',exact:true}).click();
    await settings.getByRole('option',{name:'Delegation ACP',exact:true}).click();
    await selectConnection('Userscript');
    await settings.getByRole('button',{name:'儲存',exact:true}).click();
    await settings.getByText('已儲存',{exact:true}).waitFor();
    await settings.getByRole('button',{name:'新增伺服器',exact:true}).click();
    await selectConnection('Extension');
    await settings.getByLabel('伺服器名稱',{exact:true}).fill('Third');
    await settings.getByLabel('ACP 端點網址').fill(origin+'/acp/three');
    await settings.getByLabel(/絕對路徑/).fill('/test');
    await settings.getByLabel(/憑證（Bearer/).fill('test-acp-three');
    await settings.getByRole('button',{name:'儲存',exact:true}).click();
    await settings.getByText('已儲存',{exact:true}).waitFor();
    await page.locator('#settings-close').click();
    assert.deepEqual(await acp.locator('option').allTextContents(),['Remote ACP','Delegation ACP','Third']);
    await send('LIST_ACP','Delegation ACP');
    await send('SAVE_MEMORY','Tool result',true);
    await page.click('.model-menu-trigger');
    assert.equal(await page.locator('#executor').count(),0);
    await page.keyboard.press('Escape');
    await page.fill('#prompt','@');
    await activate(page.getByRole('button',{name:'@Delegation ACP',exact:true}));
    assert.equal(await page.inputValue('#prompt'),'@"Delegation ACP" ');
    await page.keyboard.insertText('Synthetic subtask');
    await submit('DELEGATED_two',true);
    await page.fill('#prompt','@thi');
    await page.press('#prompt','Tab');
    assert.equal(await page.inputValue('#prompt'),'@"Third" ');
    await page.keyboard.insertText('Synthetic subtask');
    await submit('DELEGATED_three',true);
    assert.deepEqual(delegations.map(row=>row[0]),['two','three']);
    for(const [,id,[block]] of delegations){
      assert.equal(id,'delegate-id');
      assert.ok(block.text.includes('Relevant context from local chat'));
      assert.ok(block.text.endsWith('Current request\nSynthetic subtask'));
    }
    assert.ok(delegations[0][2][0].text.includes('Prior user message\nLIST_ACP'));
    assert.ok(delegations[0][2][0].text.includes('SAVE_MEMORY'));
    assert.ok(delegations[1][2][0].text.includes('DELEGATED_two'));
    await send('DELEGATE Third','No ACP route available');
    assert.equal(delegations.length,2);
    assert.equal(await acp.inputValue(),'legacy-chat');
    assert.ok(rpcRoutes.some(([name,route])=>name==='one' && route==='direct'));
    assert.ok(rpcRoutes.some(([name,route])=>name==='two' && route==='userscript'));
    assert.ok(rpcRoutes.some(([name,route])=>name==='three' && route==='extension'));
    assert.ok(rpcRoutes.some(([name,route,method])=>name==='three' && route==='extension' && method==='GET'));
    await page.reload();
    await unlock();
    await page.getByRole('button',{name:'Session one',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#remote-session-items button[aria-current="true"]')?.textContent==='Session one');
    await agentSettings();
    const memory=settings.locator('details').filter({has:page.locator('summary').getByText('記憶',{exact:true})});
    await memory.locator('summary').click();
    await memory.getByRole('textbox',{name:'加密記憶項目',exact:true}).click();
    await memory.getByRole('option',{name:'from-agent',exact:true}).click();
    assert.equal(await memory.getByLabel('記憶內容').inputValue(),'remembered before opening settings');
    await tab('擴充功能').click();
    const mcp=settings.locator('details').filter({has:page.locator('summary').getByText('MCP',{exact:true})});
    await mcp.locator('summary').click();
    await mcp.getByLabel('Streamable HTTP (JSON)').fill(JSON.stringify([{name:'fixture',type:'http',url:origin+'/mcp',connection:'userscript'}]));
    await mcp.getByRole('button',{name:'儲存',exact:true}).click();
    await mcp.getByRole('button',{name:'測試連線',exact:true}).click();
    await mcp.getByText('fixture_status',{exact:true}).waitFor();
    assert.ok(rpcRoutes.some(([name,route])=>name==='mcp' && route==='userscript'));
    const encrypted=await page.evaluate(()=>localStorage.getItem('wasm-agent/vault/v1'));
    assert(!encrypted.includes('test-acp-three'));
    const vault=JSON.parse(encrypted);
    assert(vault.blobs.acp_servers && !vault.blobs.remote_goose && !vault.blobs.acp_delegate);
    assert.deepEqual(errors,[]);
    console.log('PASS ACP direct/extension/userscript routing, streamed delegation, MCP userscript request, session isolation and migration');
  } catch (error) {
    if(!page)throw error;
    console.error('Visible settings tabs:',await page?.getByRole('tab').allTextContents());
    console.error('Open dialogs:',await page?.locator('dialog[open]').evaluateAll(nodes=>nodes.map(node=>node.id)));
    console.error('App alerts:',await page?.locator('.ui-error').allTextContents());
    console.error('Unlock alerts:',await page?.locator('#auth [role=alert]').allTextContents());
    console.error('Pending approvals:',await page?.locator('#permissions:not([hidden])').allTextContents());
    console.error('Transcript:',await page?.locator('#history').innerText());
    throw error;
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
